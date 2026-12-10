import type { Job, Row } from "./domain";
export const unsafePhases = new Set<Row["phase"]>(["end_requested", "ended", "create_requested", "created"]);
export function requiresRecovery(row: Row): boolean {
  if (["completed", "skipped"].includes(row.phase)) return false;
  return row.recoveryRequired === true || (row.phase === "review" && !row.newId &&
    row.history.some(entry => unsafePhases.has(entry.phase)));
}
export function recoveryPhase(row: Row): Row["phase"] {
  if (row.newId) return "created";
  if (["ended", "create_requested"].includes(row.phase)) return "create_requested";
  return row.history.some(entry => ["ended", "create_requested"].includes(entry.phase))
    ? "create_requested" : "end_requested";
}
// Restart only the interrupted transition. Never reset UUID or createAttempted:
// reconcile first; only eBay's identical-UUID recovery can repeat an ambiguous Add.
export function requestRecovery(job: Job, ids: string[]) {
  const requested = new Set(ids);
  const rows = job.rows.filter(row => requested.has(row.id));
  if (job.mode !== "live" || !job.confirmed || !ids.length || ids.length !== requested.size ||
      rows.length !== ids.length || rows.some(row => (row.phase !== "review" && !unsafePhases.has(row.phase)) ||
        (!requiresRecovery(row) && !unsafePhases.has(row.phase)) || !row.backup || !row.backup.images.length ||
        !row.outgoing || !/^[A-F0-9]{32}$/.test(row.uuid)))
    throw Error("Keine gesicherte Wiederherstellung für diese Auswahl verfügbar.");
  for (const row of rows) {
    row.phase = recoveryPhase(row);
    row.recoveryRequired = true;
    row.recoveryPackage = undefined; // Re-read stored photos before restoring an older job.
    row.attempts = 0;
    row.nextAttemptAt = undefined;
    row.error = undefined;
    row.history.push({ at: new Date().toISOString(), phase: row.phase,
      note: "Wiederherstellung ausdrücklich angefordert; ursprüngliche Erstellungskennung und Sicherung bleiben erhalten." });
  }
  job.paused = true; // Other articles remain untouched, even during recovery.
  job.recoveryRequired = true;
  return rows;
}

export function workCandidates(rows: Row[]) {
  const interrupted = rows.filter(row => unsafePhases.has(row.phase));
  return interrupted.length ? interrupted : rows;
}
