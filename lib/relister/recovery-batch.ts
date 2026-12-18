import type { Job } from "./domain";
import { requiresRecovery, unsafePhases } from "./recovery";
export type RecoveryGroup = { jobId: string; itemIds: string[]; state: "starting" | "accepted" | "error"; error?: string; acceptedAt?: number };
export type RecoveryBatch = { createdAt: number; groups: RecoveryGroup[] };
export const RECOVERY_BATCH_KEY = "snaplist-recovery-batch-v1";
export function recoveryGroups(jobs: Job[]): RecoveryGroup[] {
  return jobs.filter(job => job.mode === "live" && job.recoveryRequired).map(job => ({
    jobId: job.id, state: "starting" as const,
    itemIds: job.rows.filter(row => requiresRecovery(row) || unsafePhases.has(row.phase)).map(row => row.id),
  })).filter(group => group.itemIds.length > 0);
}
export function readRecoveryBatch(raw: string | null): RecoveryBatch | undefined {
  try {
    const value = JSON.parse(raw ?? "null");
    if (!value || !Number.isFinite(value.createdAt) || value.createdAt < Date.now() - 86400000 ||
      !Array.isArray(value.groups) || value.groups.length > 100 || value.groups.some((group: any) =>
        typeof group.jobId !== "string" || !Array.isArray(group.itemIds) || group.itemIds.length > 100 ||
        group.itemIds.some((id: unknown) => typeof id !== "string") || !["starting","accepted","error"].includes(group.state))) return;
    // A tab may have closed before a response arrived. Do not silently resubmit.
    return { ...value, groups: value.groups.map((group: RecoveryGroup) => group.state === "starting"
      ? {...group, state: "error", error: "Startbestätigung fehlt. Status prüfen oder erneut anstoßen."} : group) };
  } catch { return; }
}
export async function queueRecoveryGroups(groups: RecoveryGroup[],
  submit: (group: RecoveryGroup) => Promise<Job>,
  result: (group: RecoveryGroup, job?: Job) => void,
) {
  await Promise.all(groups.map(async group => {
    try {
      const job = await submit(group);
      const stamps = job.rows.filter(row => group.itemIds.includes(row.id)).flatMap(row =>
        row.history.filter(entry => entry.note.startsWith("Wiederherstellung ausdrücklich angefordert"))
          .map(entry => Date.parse(entry.at)).filter(Number.isFinite));
      result({...group, state: "accepted", error: undefined, acceptedAt: stamps.length ? Math.min(...stamps) : Date.now()}, job);
    } catch (error) {
      result({...group, state: "error", error: error instanceof Error ? error.message : "Start nicht bestätigt."});
    }
  }));
}
export function recoveryBatchItems(batch: RecoveryBatch, jobs: Job[]) {
  return batch.groups.flatMap(group => group.itemIds.map(id => {
    const row = jobs.find(job => job.id === group.jobId)?.rows.find(row => row.id === id);
    const latest = row ? Math.max(0, ...row.history.map(entry => Date.parse(entry.at) || 0)) : 0;
    let state: "waiting" | "running" | "done" | "attention" = "waiting";
    let label = "Wird gestartet …";
    if (row && ["completed", "skipped"].includes(row.phase)) { state = "done"; label = row.phase === "completed" ? "Abgeschlossen" : "Geklärt · Original bleibt erhalten / bereits erledigt"; }
    else if (row && unsafePhases.has(row.phase)) {
      state = row.nextAttemptAt && row.nextAttemptAt > Date.now() ? "waiting" : "running";
      label = state === "waiting" ? "Erneute Prüfung vorgemerkt" : row.phase === "created" ? "Neues Angebot wird geprüft" : row.phase === "end_requested" ? "Originalstatus wird geprüft" : "Sicherung und bestehende Angebote werden geprüft";
    }
    else if (group.state === "error") { state = "attention"; label = group.error || "Start nicht bestätigt"; }
    else if (group.state === "accepted") {
      if (row?.phase === "review" && latest >= (group.acceptedAt ?? 0)) { state = "attention"; label = row.error || "Weitere Prüfung nötig"; }
      else { label = "Auftrag angenommen · wartet auf Bearbeitung"; }
    }
    return { id, jobId: group.jobId, row, state, label };
  }));
}
