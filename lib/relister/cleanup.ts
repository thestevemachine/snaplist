import { randomUUID } from "node:crypto";
import { accountDb } from "../accounts/server";
import { bucket } from "./store";
import { expiredCompletedBackups } from "./retention";
import type { Job } from "./domain";

export const terminalJob = (job: Job) => job.rows.every(row => ["completed", "review", "skipped"].includes(row.phase));

export async function cleanupCompletedPage(cursor?: string, account?: string) {
  const db = accountDb();
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  let query = db.from("relister_jobs").select("id")
    .lt("updated_at", new Date(cutoff).toISOString())
    .contains("document", { rows: [{ phase: "completed", backup: {} }] }).order("id").limit(10);
  if (cursor) query = query.gt("id", cursor);
  if (account) query = query.eq("account_id", account);
  const { data: records, error } = await query;
  if (error) throw Error("Abgelaufene Sicherungen nicht verfügbar.");
  let removed = 0, cleanedJobs = 0;
  for (const record of records ?? []) {
    const owner = randomUUID();
    const claim = await db.rpc("relister_claim", { p_job: record.id, p_owner: owner });
    if (claim.error) throw Error("Bereinigungssperre nicht verfügbar.");
    if (!claim.data) continue;
    try {
      const current = await db.from("relister_jobs").select("document,revision,account_id")
        .eq("id", record.id).single();
      if (current.error || !current.data) throw Error("Sicherung nicht verfügbar.");
      const job = current.data.document as Job;
      if ((account && job.account !== account) || !terminalJob(job)) continue;
      const expired = expiredCompletedBackups(job, cutoff);
      if (!expired) continue;
      // Delete via Storage API, never SQL. No image downloads are needed.
      for (let i = 0; i < expired.paths.length; i += 100) {
        const result = await db.storage.from(bucket).remove(expired.paths.slice(i, i + 100));
        if (result.error) throw Error("Abgelaufene Bildsicherungen konnten nicht entfernt werden.");
        removed += expired.paths.slice(i, i + 100).length;
      }
      const saved = await db.from("relister_jobs")
        .update({ document: expired.document, pending: false, revision: Number(current.data.revision) + 1 })
        .eq("id", record.id).eq("revision", current.data.revision).select("id");
      if (saved.error || saved.data?.length !== 1) throw Error("Bereinigter Auftrag konnte nicht gespeichert werden.");
      cleanedJobs++;
    } finally {
      await db.from("relister_claims").delete().eq("job_id", record.id).eq("lease_owner", owner);
    }
  }
  return { cursor: records?.at(-1)?.id, more: records?.length === 10, removed, cleanedJobs };
}
