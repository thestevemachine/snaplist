import {categoryAspects} from "@/lib/ebay/taxonomy";
import {auditSkus} from "@/lib/relister/sku-audit";
import {sellerAccessToken} from "@/lib/ebay/session";
import {tradingCall,assertTradingSuccess} from "@/lib/ebay/trading";
import { includeTrackedRecoveries } from "@/lib/relister/recovery-tracking";
import { requestRecovery, unsafePhases } from "@/lib/relister/recovery";
import { withDeadline } from "@/lib/network";
import { randomUUID } from "node:crypto";
import { after, NextRequest, NextResponse } from "next/server";
import { withAccount, sameOrigin, accountDb } from "@/lib/accounts/server";
import { currentAccount, accountsEnabled } from "@/lib/accounts/context";
import { guardApiRequest } from "@/lib/api-guard";
import {
  enabled,
  catalog,
  saveCatalog,
  unreplacedListings,
  jobs,
  insert,
  getJob,
  command,
  repository,
  recoveryJobs,
} from "@/lib/relister/store";
import { preview, processJob } from "@/lib/relister/jobs";
import { reader } from "@/lib/relister/ebay";
import { exclusions, reducedPrice, type Job } from "@/lib/relister/domain";
import { sampleListing } from "@/lib/relister/simulation";
import { backgroundReady, wakeRelister } from "@/lib/relister/worker";
export const maxDuration = 300;
async function saveApprovals(job: Job, rows: Job["rows"]) {
  const { error } = await accountDb().from("relister_approvals").upsert(
    rows.map((row) => ({
      job_id: job.id,
      item_id: row.listing.id,
      account_id: job.account,
      seller: job.seller,
      snapshot_digest: job.previewDigest,
      target_cents: row.targetCents,
      expires_at: "9999-12-31T23:59:59.999Z",
    })),
    { onConflict: "job_id,item_id" },
  );
  if (error) throw Error("Auftragsfreigabe konnte nicht gespeichert werden.");
}
async function handle(req: NextRequest) {
  const denied = guardApiRequest(req);
  if (denied) return denied;
  if (!enabled() || !accountsEnabled())
    return NextResponse.json(
      {
        ok: false,
        error:
          "Re-Lister benötigt freigeschaltete Konten und die geprüfte Datenbankmigration.",
      },
      { status: 503 },
    );
  const account = currentAccount()!;
  if (!account.owner)
    return NextResponse.json(
      {
        ok: false,
        error: "Der Re-Lister ist nur für das Eigentümerkonto verfügbar.",
      },
      { status: 403 },
    );
  try {
    if (req.method === "GET") {
      const params = req.nextUrl.searchParams;
      if (params.get("view") === "category-audit") {
        const ids=[...new Set((params.get("categories")??"").split(","))];
        if(ids.length<1||ids.length>2||ids.some(id=>!/^\d{1,12}$/.test(id)))return NextResponse.json({ok:false,error:"Eine oder zwei gültige Kategorien angeben."},{status:400});
        const categories=await Promise.all(ids.map(async id=>({id,aspects:(await categoryAspects(id)).filter(a=>a.required||/^(Marke|Brand)$/i.test(a.name))})));
        return NextResponse.json({ok:true,categories},{headers:{"Cache-Control":"private, no-store"}});
      }
      if (params.get("view") === "sku-audit") {
        const skus=(params.get("skus")??"").split(",").map(s=>s.trim()).filter(Boolean);
        if(skus.length<1||skus.length>5||skus.some(s=>!/^\d{1,5}-\d{1,8}$/.test(s)))return NextResponse.json({ok:false,error:"Eine bis fünf gültige SKUs angeben."},{status:400});
        const expectedSeller=params.get("seller")??"";
        if(!/^[a-zA-Z0-9_.-]{1,80}$/.test(expectedSeller))return NextResponse.json({ok:false,error:"Verkäuferkonto angeben."},{status:400});
        // Send headers immediately: a read-only audit can outlast browser navigation timeouts.
        const encoder=new TextEncoder();
        const stream=new ReadableStream({async start(controller){
          controller.enqueue(encoder.encode('{"result":'));
          try {
            const token=await sellerAccessToken(undefined);if(!token)throw Error("eBay-Anmeldung erforderlich.");
            const audit=await auditSkus(skus,expectedSeller,async(name,body)=>{const response=await tradingCall(token,name,body);assertTradingSuccess(response);return response;});
            controller.enqueue(encoder.encode(JSON.stringify({ok:true,...audit})));
          } catch {
            controller.enqueue(encoder.encode(JSON.stringify({ok:false,error:"eBay-Prüfung derzeit nicht vollständig möglich."})));
          } finally {controller.enqueue(encoder.encode('}'));controller.close();}
        }});
        return new NextResponse(stream,{headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"private, no-store","X-Accel-Buffering":"no"}});
      }
      if (params.get("view") === "recovery-status") {
        const job = await getJob(account.id, params.get("job") ?? "");
        const row = job.rows.find(item => item.id === params.get("row"));
        if (!row) throw Error("Artikel nicht gefunden.");
        const source = await reader();
        if (source.seller.toLowerCase() !== job.seller.toLowerCase()) throw Error("Verkäuferkonto stimmt nicht überein.");
        const ids = [...new Set([row.listing.id, row.newId, ...(row.reconciliation?.matches ?? [])].filter(Boolean))].slice(0, 20) as string[];
        const listings = await Promise.all(ids.map(async id => {
          try {
            const item = await source.item(id);
            return { id, seller: item.Seller?.UserID, site: item.Site, sku: item.SKU,
              title: item.Title, status: item.SellingStatus?.ListingStatus,
              applicationData: item.ApplicationData, profiles: item.SellerProfiles,
              price: item.SellingStatus?.CurrentPrice, quantity: item.Quantity, sold: item.SellingStatus?.QuantitySold, currency: item.Currency };
          } catch { return { id, error: "eBay-Status derzeit nicht abrufbar" }; }
        }));
        return NextResponse.json({ ok: true, sku: row.listing.sku, phase: row.phase,
          expectedUuid: row.uuid, expectedPriceCents: row.targetCents, expectedQuantity: row.outgoing?.Quantity, newId: row.newId, error: row.error, listings },
          { headers: { "Cache-Control": "private, no-store" } });
      }
      if (params.get("view") === "status") {
        const db = accountDb();
        const [jobState, syncState] = await Promise.all([
          db.from("relister_jobs").select("id,revision,pending").eq("account_id", account.id)
            .order("created_at", { ascending: false }).limit(20),
          db.from("relister_sync").select("updated_at,pending").eq("account_id", account.id).maybeSingle(),
        ]);
        if (jobState.error || syncState.error) throw Error("Status nicht verfügbar.");
        return NextResponse.json({
          ok: true,
          version: JSON.stringify([jobState.data, syncState.data]),
        }, { headers: { "Cache-Control": "private, no-store" } });
      }
      if (params.get("view") === "details") {
        const job = await getJob(account.id, params.get("job") ?? "");
        const row = job.rows.find((item) => item.id === params.get("row"));
        if (!row) throw Error("Artikel nicht gefunden.");
        return NextResponse.json({
          ok: true,
          history: row.history,
          backup: row.backup && {
            version: row.backup.version,
            imageCount: row.backup.images.length,
            digest: row.backup.digest,
          },
        }, { headers: { "Cache-Control": "private, no-store" } });
      }
      const historyJobs = await includeTrackedRecoveries(account.id, await jobs(account.id), params.get("recoveryJobs"), getJob);
      return NextResponse.json(
        {
          ok: true,
          catalog: await catalog(account.id),
          jobs: historyJobs.map((job) => ({
            ...job,
            rows: job.rows.map(({ backup: _backup, outgoing: _outgoing, ...row }) => ({
              ...row,
              history: row.history.map(({ phase, at }) => ({ phase, at })),
            })),
          })),
          sync: (
            await accountDb()
              .from("relister_sync")
              .select("document,pending")
              .eq("account_id", account.id)
              .maybeSingle()
          ).data,
          mode: "dry-run",
          runner: backgroundReady() ? "background" : "browser",
          viewsNotice:
            "Aufrufe nicht verfügbar. Analytics-Berechtigung wurde nicht erweitert.",
        },
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }
    if (!sameOrigin(req))
      return NextResponse.json({ ok: false }, { status: 403 });
    const body = await req.json();
    if (body.action === "advance") {
      if (typeof body.id !== "string") throw Error("Auftrag fehlt.");
      const job = await getJob(account.id, body.id);
      if (!job.confirmed || (job.paused && !job.rows.some(row => row.recoveryRequired && unsafePhases.has(row.phase))))
        throw Error("Auftrag nicht freigegeben.");
      await processJob(job.id);
      return NextResponse.json({ ok: true });
    }
    if (body.action === "sync") {
      const count = await withDeadline(45_000, async () => {
      const ebay = await reader();
      const listings = await ebay.first25(items => unreplacedListings(account.id, ebay.seller, items));
      await saveCatalog(account.id, ebay.seller, listings);
      const saved = await accountDb().from("relister_sync").upsert({
        account_id: account.id, seller: ebay.seller, pending: false,
        document: { stage: "done", page: 1, items: [], cursor: listings.length },
        updated_at: new Date().toISOString(),
      });
      if (saved.error) throw Error("Abrufstatus nicht gespeichert.");
      return listings.length;
      });
      return NextResponse.json({ ok: true, count });
    }
    if (body.action === "demo") {
      await saveCatalog(
        account.id,
        "SIMULATION",
        Array.from({ length: 205 }, (_, i) =>
          sampleListing(String(100000000000 + i)),
        ),
      );
      return NextResponse.json({ ok: true });
    }
    if (body.action === "preview" || body.action === "start") {
      if ((await recoveryJobs(account.id)).length)
        return NextResponse.json({ ok: false, error: "Sicherheitsstopp: Zuerst die offenen Wiederherstellungen klären. Es werden keine weiteren Originalangebote beendet." }, { status: 409 });
      const direct = body.action === "start";
      if (direct && process.env.RELISTER_LIVE_ENABLED !== "true")
        return NextResponse.json(
          { ok: false, error: "Das Neueinstellen von eBay-Angeboten ist derzeit deaktiviert." },
          { status: 503 },
        );
      const c = await catalog(account.id);
      if (!c) throw Error("Zuerst synchronisieren.");
      if (!Array.isArray(body.ids) || body.ids.length > 100)
        throw Error("Ungültige Auswahl.");
      const selected = body.ids.map((id: string) =>
        c.listings.find((l) => l.id === id),
      );
      if (selected.some((l: unknown) => !l))
        throw Error("Auswahl nicht im Verkäuferbestand.");
      const conflicts = direct ? [] : selected.flatMap((listing: any) =>
        exclusions(
          listing,
          c.seller,
          reducedPrice(listing.priceCents, body.percent),
        ).map((reason) => `${listing.id}: ${reason}`),
      );
      if (conflicts.length)
        return NextResponse.json(
          { ok: false, error: conflicts.join("; ") },
          { status: 400 },
        );
      const job = preview(account.id, c.seller, selected, body.percent, direct);
      if (direct) {
        if (c.seller === "SIMULATION") throw Error("Für Testdaten bitte den Probelauf verwenden.");
        job.mode = "live";
        // Persist approval before the job becomes eligible for processing.
        await insert(job);
        await saveApprovals(job, job.rows);
        await command(account.id, job.id, "confirm");
        after(async () => {
          try {
            await processJob(job.id);
          } catch {
            console.warn("relister-initial-processing-deferred");
          }
          await wakeRelister(job.id);
        });
        return NextResponse.json({ ok: true, job: { ...job, confirmed: true } });
      }
      if (c.seller !== "SIMULATION") {
        job.mode = "dry-run";
        job.confirmed = true;
      }
      await insert(job);
      await wakeRelister(job.id);
      return NextResponse.json({ ok: true, job });
    }
    if (body.action === "recover") {
      if (typeof body.id !== "string" || !Array.isArray(body.itemIds) || body.itemIds.length > 100)
        throw Error("Wiederherstellungsauftrag fehlt.");
      await getJob(account.id, body.id); // Check ownership before acquiring any lease.
      const db = accountDb(), owner = randomUUID();
      const claim = await db.rpc("relister_claim", { p_job: body.id, p_owner: owner });
      if (claim.error || !claim.data)
        return NextResponse.json({ ok: false, error: "Dieser Auftrag wird gerade verarbeitet. Bitte den Status abwarten." }, { status: 409 });
      try {
        const job = await getJob(account.id, body.id); // Re-read under the worker lease.
        const rows = requestRecovery(job, body.itemIds);
        await saveApprovals(job, rows);
        await command(account.id, job.id, "pause");
        await repository(account.id, owner).save(job);
      } finally {
        await db.from("relister_claims").delete().eq("job_id", body.id).eq("lease_owner", owner);
      }
      await wakeRelister(body.id);
      return NextResponse.json({ ok: true, job: await getJob(account.id, body.id) });
    }
    if (body.action === "retry-review") {
      if (typeof body.id !== "string" || !Array.isArray(body.itemIds))
        throw Error("Auftrag oder Angebote fehlen.");
      if (body.itemIds.length < 1 || body.itemIds.length > 100)
        throw Error("1 bis 100 Angebote erneut prüfen.");
      const job = await getJob(account.id, body.id);
      const requested = new Set(body.itemIds);
      if (
        requested.size !== body.itemIds.length ||
        !["dry-run", "live"].includes(job.mode) ||
        !job.confirmed ||
        job.paused ||
        job.seller === "SIMULATION"
      )
        throw Error("Nur bestätigte Prüfungen eines echten Angebotsbatches können wiederholt werden.");
      const rows = job.rows.filter((row) => requested.has(row.id));
      if (rows.length !== requested.size)
        throw Error("Ein Angebot gehört nicht zu diesem Auftrag.");
      const unsafePhases = new Set(["end_requested", "ended", "create_requested", "created", "completed"]);
      for (const row of rows) {
        if (
          row.phase !== "review" ||
          row.newId ||
          row.createAttempted ||
          row.history.some((entry) => unsafePhases.has(entry.phase))
        )
          throw Error("Mindestens ein Angebot kann nicht gefahrlos erneut geprüft werden.");
      }
      if (job.mode === "live") {
        const retry = preview(account.id, job.seller, rows.map(row => row.listing), rows[0].percent);
        retry.mode = "dry-run";
        retry.confirmed = true;
        await insert(retry);
        await wakeRelister(retry.id);
        return NextResponse.json({ ok: true, job: retry });
      }
      for (const row of rows) {
        // Backups are immutable. Use a new storage namespace and fetch the
        // source listing's current, highest-resolution images on every retry.
        Object.assign(row, { backupNamespace: randomUUID() });
        row.backup = undefined;
        row.phase = "selected";
        row.outgoing = undefined;
        row.feeCents = undefined;
        row.verifiedAt = undefined;
        row.error = undefined;
        row.nextAttemptAt = undefined;
        row.attempts = 0;
        row.history.push({
          at: new Date().toISOString(),
          phase: "selected",
          note: "Frische Sicherung direkt vom aktiven eBay-Angebot angefordert; Bilder werden neu und in größter verfügbarer Auflösung geladen. Kein Angebot wird beendet oder eingestellt.",
        });
      }
      await repository(account.id).save(job);
      await wakeRelister(job.id);
      return NextResponse.json({ ok: true, job });
    }
    if (["confirm", "pause", "resume"].includes(body.action)) {
      if (typeof body.id !== "string") throw Error("Auftrag fehlt.");
      const { data: record, error: readError } = await accountDb().from("relister_jobs")
        .select("document,revision,pending").eq("account_id", account.id).eq("id", body.id).single();
      if (readError || !record) throw Error("Auftrag nicht gefunden.");
      const job = record.document as Awaited<ReturnType<typeof getJob>>;
      if (body.action !== "pause" && (await recoveryJobs(account.id)).length)
        return NextResponse.json({ ok: false, error: "Sicherheitsstopp: Bitte zuerst die Wiederherstellung prüfen. Andere Artikel bleiben aktiv." }, { status: 409 });
      if (body.action === "confirm") {
        if (body.digest !== job.previewDigest)
          throw Error("Vorschau stimmt nicht überein.");
        if (job.mode === "dry-run") {
          if (process.env.RELISTER_LIVE_ENABLED !== "true")
            throw Error("Live-Erstellung ist derzeit nicht freigegeben.");
          const ready = job.rows.filter(row => row.phase === "ready");
          const requested = new Set(Array.isArray(body.itemIds) ? body.itemIds : job.rows.map(row => row.id));
          if (
            job.paused || !job.confirmed || record.pending ||
            requested.size !== ready.length || ready.some(row => !requested.has(row.id)) ||
            job.rows.some(row => !["ready", "review", "skipped"].includes(row.phase)) ||
            ready.length < 1 ||
            job.rows.length > 100 ||
            ready.some(
              (row) =>
                !row.backup ||
                !row.outgoing ||
                row.feeCents !== 0,
            )
          )
            throw Error(
              "Nicht alle ausgewählten Angebote sind fertig geprüft.",
            );
          await saveApprovals(job, ready);
          // Review and skipped rows stay terminal and receive no authorization.
          const activated = await accountDb().from("relister_jobs")
            .update({ document: { ...job, mode: "live" }, pending: true,
              updated_at: new Date().toISOString(), revision: Number(record.revision) + 1 })
            .eq("id", job.id).eq("account_id", account.id).eq("revision", record.revision)
            .eq("pending", false).select("id").maybeSingle();
          if (activated.error || !activated.data)
            throw Error(
              "Auftragsfreigabe fehlgeschlagen. Bitte Vorschau erneut laden.",
            );
          await wakeRelister(job.id);
          return NextResponse.json({ ok: true });
        }
        if (job.mode !== "simulation")
          throw Error("Auftrag bereits bestätigt.");
        job.confirmed = true;
      } else job.paused = body.action === "pause";
      await command(account.id, job.id, body.action);
      if (body.action !== "pause") await wakeRelister(job.id);
      return NextResponse.json({ ok: true, job });
    }
    return NextResponse.json(
      { ok: false, error: "Unbekannte Aktion." },
      { status: 400 },
    );
  } catch {
    return NextResponse.json(
      {
        ok: false,
        error:
          "Re-Lister-Anfrage fehlgeschlagen. Auswahl, Konto und Konfiguration prüfen.",
      },
      { status: 400 },
    );
  }
}
export const GET = withAccount(handle);
export const POST = withAccount(handle);
