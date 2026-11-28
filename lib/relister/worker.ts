import { syncStep } from "./sync";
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
export async function wakeRelister() {
  if (!backgroundReady()) return false;
  try {
    await inngest.send({ name: "relister/work.requested", data: {} });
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
  async ({ step }) => {
    for (let round = 0; round < 20; round++) {
      const syncIds = await step.run(`pending-syncs-${round}`, async () => {
        const { data, error } = await accountDb()
          .from("relister_sync")
          .select("account_id")
          .eq("pending", true)
          .order("updated_at")
          .limit(10);
        if (error) throw Error("Sync-Warteschlange nicht verfügbar.");
        return (data ?? []).map((r) => r.account_id);
      });
      const ids = await step.run(`pending-jobs-${round}`, async () => {
        const { data, error } = await accountDb()
          .from("relister_jobs")
          .select("id")
          .eq("pending", true)
          .order("updated_at", { ascending: true })
          .limit(50);
        if (error) throw Error("Auftragsliste nicht verfügbar.");
        return (data ?? []).map((r) => r.id);
      });
      if (!syncIds.length && !ids.length) return { idle: true };
      let progressed = false, waiting = false;
      for (const id of ids)
      {
        const result = await step.run(`job-${round}-${id}`, () => processJob(id));
        progressed ||= result === "advanced";
        waiting ||= result === "waiting";
      }
      // Live work takes precedence over the ten-item catalog detail scan.
      if (!progressed)
        for (const id of syncIds)
          await step.run(`sync-${round}-${id}`, () => syncStep(id));
      if (!progressed && !waiting && !syncIds.length) return { idle: true };
      await step.sleep(`pace-${round}`, progressed ? "1s" : "5s");
    }
    if (!backgroundReady()) return { continued: false };
    await step.sendEvent("continue-work", {
      name: "relister/work.requested",
      data: {},
    });
    return { continued: true };
  },
);
