import { requiresRecovery, workCandidates } from "./recovery";
import { randomUUID } from "node:crypto";
import { digest, advance, type Adapter } from "./engine";
import {
  reducedPrice,
  exclusions,
  percentUnits,
  type Job,
  type Listing,
} from "./domain";
import { accountDb } from "../accounts/server";
import { bucket, repository } from "./store";
import { backgroundAccount, realAdapter } from "./runtime";
import { Simulation } from "./simulation";
export function preview(
  account: string,
  seller: string,
  listings: Listing[],
  percent: unknown,
  deferEligibility = false,
): Job {
  percentUnits(percent);
  if (
    !listings.length ||
    listings.length > 100 ||
    new Set(listings.map((l) => l.id)).size !== listings.length
  )
    throw Error("1 bis 100 verschiedene Angebote auswählen.");
  const rows = listings.map((listing) => {
    let target = 0;
    try {
      target = reducedPrice(listing.priceCents, percent);
    } catch (error) {
      if (!deferEligibility) throw error;
    }
    if (!deferEligibility) {
      const reasons = exclusions(listing, seller, target);
      if (reasons.length) throw Error(`${listing.id}: ${reasons.join("; ")}`);
    }
    return {
      id: randomUUID(),
      listing,
      originalCents: listing.priceCents,
      percent: String(percent),
      targetCents: target,
      phase: "selected" as const,
      uuid: randomUUID().replaceAll("-", "").toUpperCase(),
      attempts: 0,
      history: [],
    };
  });
  return {
    id: randomUUID(),
    account,
    seller,
    rows,
    confirmed: false,
    paused: false,
    mode: "simulation",
    createdAt: new Date().toISOString(),
    previewDigest: digest(rows),
  };
}
export async function processJob(id: string) {
  const db = accountDb(),
    owner = randomUUID();
  const claim = await db.rpc("relister_claim", { p_job: id, p_owner: owner });
  if (claim.error) throw Error("Hintergrundsperre nicht verfügbar.");
  if (!claim.data) return "waiting" as const;
  try {
    const { data, error } = await db
      .from("relister_jobs")
      .select("document")
      .eq("id", id)
      .single();
    if (error || !data) throw Error("Auftrag nicht verfügbar.");
    const job = data.document as Job;
    if (job.paused && !job.rows.some(row =>
      ["end_requested", "ended", "create_requested", "created"].includes(row.phase)))
      return "idle" as const;
    // Background workers never borrow the owner's eBay identity.
    if (job.mode === "live" && process.env.RELISTER_LIVE_ENABLED !== "true")
      throw Error("Live-Pilot nicht freigegeben.");
    const repo = repository(job.account, owner);
    if (job.recoveryRequired && job.rows.some(row => row.phase === "review" && requiresRecovery(row)) &&
        !job.rows.some(row => ["end_requested", "ended", "create_requested", "created"].includes(row.phase))) {
      job.paused = true;
      await repo.pause?.(job);
      await repo.save(job);
      return "idle" as const;
    }
    let adapter: Adapter;
    try {
      adapter =
        job.mode !== "simulation"
          ? await realAdapter(await backgroundAccount(job.account), job.seller)
          : new Simulation(job.rows, async (path, bytes) => {
              const r = await db.storage.from(bucket).upload(path, bytes, {
                contentType: "image/png",
                upsert: true,
              });
              if (r.error) throw Error("Bildsicherung fehlgeschlagen.");
              const downloaded = await db.storage.from(bucket).download(path);
              if (
                downloaded.error ||
                !downloaded.data ||
                downloaded.data.size !== bytes.length
              )
                throw Error("Bildsicherung nicht bestätigt.");
            });
    } catch {
      await repo.pause?.(job);
      job.paused = true;
      const row = job.rows.find(
        (r) => !["completed", "review", "skipped"].includes(r.phase),
      );
      if (row)
        row.error =
          "Kontozugang nicht verfügbar. Auftrag pausiert; bereits beendete Artikel bleiben sichtbar.";
      await repo.save(job);
      return "idle" as const;
    }
    for (const row of job.rows) {
      if (
        row.error ===
        "Aktueller Gesamtbestand konnte nicht auf gleiche SKUs geprüft werden. Auftrag pausiert; es wird kein neues Angebot erstellt."
      )
        row.error = undefined;
    }
    // One article per invocation bounds runtime; scoped events continue this same job.
    // Recheck an already-created item after the policy-comparison repair.
    // Keep its UUID/new ID and never send it through end/create again.
    const recoveryNote = "Nachprüfung der Bearbeitungszeit erneut angefordert; vorhandene neue Artikelnummer bleibt erhalten.";
    const recovery = !job.paused && job.mode === "live" ? job.rows.find(r =>
      r.phase === "review" && r.newId && r.backup && r.outgoing && r.createAttempted === true &&
      r.error === "Nachprüfung abweichend: Angebot.DispatchTimeMax." &&
      !r.history.some(entry => entry.note === recoveryNote),
    ) : undefined;
    if (recovery) {
      recovery.phase = "created";
      recovery.error = undefined;
      recovery.nextAttemptAt = undefined;
      recovery.history.push({ at: new Date().toISOString(), phase: "created", note: recoveryNote });
      await repo.save(job);
    }
    const eligible = job.rows.filter(
      (r) =>
        !["completed", "review", "skipped"].includes(r.phase) &&
        !(job.mode === "dry-run" && r.phase === "ready") &&
        (!job.paused ||
          ["end_requested", "ended", "create_requested", "created"].includes(
            r.phase,
          )),
    );
    // Finish or reconcile the already-interrupted article before ending another.
    const candidates = workCandidates(eligible);
    const row = recovery ?? candidates.find(r => !r.nextAttemptAt || r.nextAttemptAt <= Date.now());
    if (row) {
      await advance(job, row, adapter, repo);
      return "advanced" as const;
    }
    // Repair old pending flags once all rows are terminal; retention must not
    // keep finished photo backups just because an earlier worker left this stale.
    if (!eligible.length) await repo.save(job);
    return eligible.length ? "waiting" as const : "idle" as const;
  } finally {
    await db
      .from("relister_claims")
      .delete()
      .eq("job_id", id)
      .eq("lease_owner", owner);
  }
}
