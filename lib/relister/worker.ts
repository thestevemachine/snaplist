import { accountScope } from "../accounts/context";
import { sellerAccessToken } from "../ebay/session";
import { assertTradingSuccess, list } from "../ebay/trading";
import { backgroundAccount, imageStore } from "./runtime";
import { restoreImages } from "./backup";
import { productionTransport } from "./trading-adapter";
import { availableQuantity } from "./ebay";
import { inngest } from "../cloud/inngest";
import { accountDb } from "../accounts/server";
import { processJob } from "./jobs";
import { bucket } from "./store";
import { expiredCompletedBackups } from "./retention";
import type { Job } from "./domain";
export function backgroundReady() {
  return Boolean(
    process.env.INNGEST_EVENT_KEY && process.env.INNGEST_SIGNING_KEY,
  );
}
// Only explicit user actions queue work; idle catalogs are never refreshed here.
export async function wakeRelister(jobId: string) {
  if (!/^[a-f0-9-]{36}$/i.test(jobId)) return false;
  if (!backgroundReady()) return false;
  try {
    await inngest.send({ name: "relister/work.requested", data: { jobId } });
    return true;
  } catch {
    console.warn("relister-wakeup-deferred");
    return false;
  }
}
export const relisterRetention = inngest.createFunction(
  {
    id: "relister-retention",
    concurrency: 1,
    retries: 2,
    triggers: [{ cron: "22 * * * *" }],
  },
  async ({ step }) => {
    let cursor: string | undefined;
    for (let page = 0; ; page++) {
      const result = await step.run(`prune-completed-${page}`, async () => {
        const db = accountDb();
        const cutoff = Date.now() - 24 * 60 * 60 * 1000;
        const query = db.from("relister_jobs")
          .select("id,document,revision")
          .eq("pending", false)
          .lt("updated_at", new Date(cutoff).toISOString())
          .order("id").limit(10);
        const { data: records, error } = await (cursor ? query.gt("id", cursor) : query);
        if (error) throw Error("Abgelaufene Sicherungen nicht verfügbar.");
        for (const record of records ?? []) {
          const job = record.document as Job;
          const expired = expiredCompletedBackups(job, cutoff);
          if (!expired) continue;
          for (let i = 0; i < expired.paths.length; i += 100) {
            const removed = await db.storage.from(bucket).remove(expired.paths.slice(i, i + 100));
            if (removed.error) throw Error("Abgelaufene Bildsicherungen konnten nicht entfernt werden.");
          }
          const saved = await db.from("relister_jobs")
            .update({ document: expired.document, revision: Number(record.revision) + 1 })
            .eq("id", record.id).eq("pending", false).eq("revision", record.revision);
          if (saved.error) throw Error("Bereinigter Auftrag konnte nicht gespeichert werden.");
        }
        return { cursor: records?.at(-1)?.id, more: records?.length === 10 };
      });
      if (!result.more || !result.cursor) return;
      cursor = result.cursor;
    }
  },
);
export const relisterTick = inngest.createFunction(
  {
    id: "relister-durable-tick",
    concurrency: 1,
    retries: 3,
    triggers: [{ event: "relister/work.requested" }],
  },
  async ({ step, event }) => {
    const jobId = event.data?.jobId;
    // Legacy, unscoped wakeups must never revive another persisted job.
    if (typeof jobId !== "string" || !/^[a-f0-9-]{36}$/i.test(jobId)) return { idle: true };
    if (event.data?.recoveryRequest === missingListingRecovery)
      await prepareMissingListingRecovery(jobId, step);
    // One bounded article per durable run avoids accumulating several slow
    // eBay/image operations inside Vercel's five-minute request limit.
    for (let round = 0; round < 1; round++) {
      const result = await step.run(`job-${round}-${jobId}`, () => processJob(jobId));
      if (result === "idle") return { idle: true };
      await step.sleep(`pace-${round}`, result === "advanced" ? "1s" : "5s");
    }
    if (!backgroundReady()) return { continued: false };
    await step.sendEvent("continue-work", {
      name: "relister/work.requested", data: { jobId },
    });
    return { continued: true };
  },
);

const missingListingRecovery = "owner-confirmed-missing-2026-12-06";
async function prepareMissingListingRecovery(jobId: string, step: { run: (id: string, fn: () => Promise<any>) => Promise<any> }) {
  // This recovery is restricted to the four offers explicitly checked and
  // authorized by the owner; ordinary relisting never resets failed creation.
  if (jobId !== "4727ab99-3486-4d04-81a7-cb63ec81ea6e") throw Error("Falscher Wiederherstellungsauftrag.");
  const ids = ["278093988105", "278093988136", "278098549991", "278098549996"];
  const db = accountDb();
  const record = await db.from("relister_jobs").select("document,revision,pending").eq("id", jobId).single();
  if (record.error || !record.data) throw Error("Gesicherter Auftrag fehlt.");
  const job = record.data.document as Job;
  const rows = job.rows.filter(row => ids.includes(row.listing.id));
  if (rows.length !== 4 || job.account !== "db865aaa-9674-417e-87e3-c8392f4a9ffd" ||
      job.seller !== "ayeayeberlin" || job.mode !== "live" || !job.confirmed)
    throw Error("Wiederherstellung nicht freigegeben.");
  if (rows.every(row => row.history.some(h => h.note === missingListingRecovery))) return;
  if (record.data.pending || rows.some(row => row.phase !== "review" || row.newId ||
      !row.backup || !row.outgoing || !row.backup.images.length))
    throw Error("Auftrag hat sich geändert; keine Wiederherstellung.");
  const existing = new Map<string, { id: string; sku: string; title: string }>();
  const activeMatches: { id: string; sku: string; title: string }[] = [];
  const account = await backgroundAccount(job.account);
  await accountScope.run(account, async () => {
    const token = await sellerAccessToken(undefined);
    if (!token) throw Error("eBay-Zugang fehlt.");
    const call = productionTransport(token);
    const user = await step.run("recovery-seller", () => call("GetUser", ""));
    assertTradingSuccess(user);
    if (String(user.User?.UserID).toLowerCase() !== job.seller) throw Error("Falsches eBay-Konto.");
    let page = 1, pages = 1;
    const skus = new Set(rows.map(row => row.listing.sku));
    const matches: { id: string; sku: string; title: string }[] = [];
    do {
      const result = await step.run(`recovery-inventory-${page}`, () => call("GetMyeBaySelling",
        `<ActiveList><Include>true</Include><Pagination><EntriesPerPage>200</EntriesPerPage><PageNumber>${page}</PageNumber></Pagination></ActiveList>`));
      assertTradingSuccess(result);
      pages = Number(result.ActiveList?.PaginationResult?.TotalNumberOfPages);
      if (!Number.isSafeInteger(pages) || pages < 0 || pages > 1000)
        throw Error("Vollständiger Bestandsabgleich nicht bestätigt.");
      for (const item of list<any>(result.ActiveList?.ItemArray?.Item)) {
        if (skus.has(String(item.SKU ?? "")) || ids.includes(String(item.ItemID)))
          matches.push({ id: String(item.ItemID), sku: String(item.SKU ?? ""), title: String(item.Title ?? "") });
      }
      page++;
    } while (page <= pages);
    for (const match of matches) {
      const current = await step.run(`recovery-active-${match.id}`, () => call("GetItem", `<ItemID>${match.id}</ItemID><DetailLevel>ReturnAll</DetailLevel>`));
      assertTradingSuccess(current);
      const raw = current.Item;
      if (raw?.SellingStatus?.ListingStatus !== "Active") continue;
      if (String(raw.Seller?.UserID).toLowerCase() !== job.seller) throw Error("Fremdes Ersatzangebot.");
      activeMatches.push(match);
      const source = rows.find(row => row.listing.id === match.id || row.listing.sku === match.sku);
      if (source && (!existing.has(source.id) || raw.Title === source.backup!.payload.Title))
        existing.set(source.id, match);
    }
    const images = imageStore(job.account);
    for (const row of rows.filter(row => !existing.has(row.id))) {
      await step.run(`recovery-images-${row.id}`, () => restoreImages(row.backup!, images).then(() => true));
      const result = await step.run(`recovery-source-${row.id}`, () => call("GetItem", `<ItemID>${row.listing.id}</ItemID><DetailLevel>ReturnAll</DetailLevel>`));
      assertTradingSuccess(result);
      const raw = result.Item;
      if (!raw || !["Ended", "Completed"].includes(raw.SellingStatus?.ListingStatus) ||
          String(raw.Seller?.UserID).toLowerCase() !== job.seller ||
          Number(raw.SellingStatus?.QuantitySold) !== row.backup!.listing.sold ||
          availableQuantity(raw) !== row.backup!.listing.quantity)
        throw Error("Altes Angebot, Verkauf oder Restbestand nicht sicher bestätigt.");
    }
  });
  const approvals = await db.from("relister_approvals").select("item_id")
    .eq("job_id", jobId).gt("expires_at", new Date().toISOString());
  if (approvals.error || rows.some(row => !approvals.data?.some(a => a.item_id === row.listing.id)))
    throw Error("Gesicherte Auftragsfreigabe fehlt.");
  for (const row of rows) {
    row.outgoing!.Title = row.backup!.payload.Title;
    const match = existing.get(row.id);
    row.phase = match ? (match.id === row.listing.id ? "skipped" : "created") : "create_requested";
    row.createAttempted = Boolean(match && match.id !== row.listing.id);
    if (match && match.id !== row.listing.id) row.newId = match.id;
    row.error = undefined;
    row.nextAttemptAt = undefined;
    row.attempts = 0;
    row.history.push({ phase: row.phase, at: new Date().toISOString(), note: missingListingRecovery });
    if (match) row.history.push({ phase: row.phase, at: new Date().toISOString(),
      note: `Vorhandenes aktives Angebot bei eBay bestätigt: https://www.ebay.de/itm/${match.id}. Keine doppelte Erstellung.` });
  }
  job.paused = false;
  const saved = await db.from("relister_jobs").update({
    document: { ...job, recoveryInventoryAudit: { at: new Date().toISOString(), matches: activeMatches } }, pending: true, revision: Number(record.data.revision) + 1,
    updated_at: new Date().toISOString(),
  }).eq("id", jobId).eq("revision", record.data.revision).eq("pending", false).select("id").maybeSingle();
  if (saved.error || !saved.data) throw Error("Auftrag inzwischen geändert; Wiederherstellung nicht gestartet.");
}
