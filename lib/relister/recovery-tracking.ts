import type { Job } from "./domain";
// Keep explicitly tracked older jobs in the response after their recovery flag
// clears and they fall outside the recent-history window. Lookup stays scoped
// to the authenticated account; the client cannot broaden that scope.
export async function includeTrackedRecoveries(account: string, recent: Job[], raw: string | null,
  lookup: (account: string, id: string) => Promise<Job>,
) {
  if (!raw) return recent;
  const ids = [...new Set(raw.split(","))];
  if (ids.length > 100 || ids.some(id => !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)))
    throw Error("Ungültige Wiederherstellungsverfolgung.");
  const known = new Set(recent.map(job => job.id));
  const tracked = await Promise.all(ids.filter(id => !known.has(id)).map(id => lookup(account, id)));
  return [...recent, ...tracked].sort((a,b) => b.createdAt.localeCompare(a.createdAt));
}
