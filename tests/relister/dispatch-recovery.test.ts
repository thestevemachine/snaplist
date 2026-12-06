import { beforeEach, expect, it, vi } from "vitest";
import { sampleListing, samplePayload } from "../../lib/relister/simulation";
const m = vi.hoisted(() => ({ job: null as any, claim: vi.fn(), adapter: { compare: vi.fn(), end: vi.fn(), create: vi.fn() },
  save: vi.fn(), completed: vi.fn(), authorized: vi.fn(), lock: vi.fn() }));
vi.mock("../../lib/accounts/server", () => ({ accountDb: () => ({
  rpc: m.claim,
  from: (table: string) => table === "relister_jobs" ? {
    select: () => ({ eq: () => ({ single: async () => ({ data: { document: m.job } }) }) }),
  } : { delete: () => ({ eq: () => ({ eq: async () => ({}) }) }) },
}) }));
vi.mock("../../lib/relister/runtime", () => ({ backgroundAccount: async () => ({}), realAdapter: async () => m.adapter }));
vi.mock("../../lib/relister/store", () => ({ bucket: "test", repository: () => ({ save: m.save, completed: m.completed,
  authorized: m.authorized, lock: m.lock }) }));
import { processJob } from "../../lib/relister/jobs";
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("RELISTER_LIVE_ENABLED", "true");
  const listing = sampleListing("100000000001"), payload = samplePayload(listing.id);
  m.job = { id: "job", account: "account", seller: listing.seller, mode: "live", confirmed: true, paused: false, rows: [{
    id: "row", listing, phase: "review", newId: "940129095045", createAttempted: true, uuid: "A".repeat(32),
    originalCents: 4999, targetCents: 4999, percent: "0", attempts: 1,
    backup: { listing, payload, images: [], version: 1 }, outgoing: payload,
    error: "Nachprüfung abweichend: Angebot.DispatchTimeMax.",
    history: [{ phase: "created", at: "2026-11-28T12:13:13.456Z", note: "Neue Artikelnummer bestätigt" }],
  }] };
  m.claim.mockResolvedValue({ data: true });
  m.lock.mockResolvedValue(true);
  m.authorized.mockResolvedValue(false);
  m.adapter.compare.mockResolvedValue(true);
});
it("recovers the current confirmed item through read-only postcheck and records completion without end/create", async () => {
  expect(await processJob("job")).toBe("advanced");
  expect(m.job.rows[0]).toMatchObject({ phase: "completed", newId: "940129095045" });
  expect(m.job.rows[0].error).toBeUndefined();
  expect(m.completed).toHaveBeenCalledOnce();
  expect(m.adapter.compare).toHaveBeenCalledOnce();
  expect(m.adapter.end).not.toHaveBeenCalled();
  expect(m.adapter.create).not.toHaveBeenCalled();
  expect(m.authorized).not.toHaveBeenCalled();
  expect(await processJob("job")).toBe("idle");
  expect(m.adapter.compare).toHaveBeenCalledOnce();
});
it("leaves genuine mismatches in review and does not repeat the repair indefinitely", async () => {
  m.adapter.compare.mockResolvedValue(false);
  expect(await processJob("job")).toBe("advanced");
  expect(m.job.rows[0].phase).toBe("review");
  expect(await processJob("job")).toBe("idle");
  expect(m.adapter.compare).toHaveBeenCalledOnce();
  expect(m.adapter.create).not.toHaveBeenCalled();
});
it("respects paused jobs", async () => {
  m.job.paused = true;
  expect(await processJob("job")).toBe("idle");
  expect(m.adapter.compare).not.toHaveBeenCalled();
});
it("waits for an active lease instead of processing the same listing twice", async () => {
  m.claim.mockResolvedValue({ data: false });
  expect(await processJob("job")).toBe("waiting");
  expect(m.adapter.compare).not.toHaveBeenCalled();
});

it("waits for the interrupted article's retry instead of ending the next article", async () => {
  const row = m.job.rows[0]; row.phase = "create_requested"; delete row.newId;
  row.nextAttemptAt = Date.now() + 300000;
  m.job.rows.push({...structuredClone(row), id:"second", phase:"selected", nextAttemptAt:undefined});
  expect(await processJob("job")).toBe("waiting");
  expect(m.adapter.end).not.toHaveBeenCalled(); expect(m.adapter.create).not.toHaveBeenCalled();
});
it("continues a chosen recovery even while other terminal recoveries remain paused", async () => {
  m.job.paused = true; m.job.recoveryRequired = true;
  const row = m.job.rows[0]; row.phase = "created"; row.recoveryRequired = true;
  m.job.rows.push({...structuredClone(row),id:"other",phase:"review",newId:undefined});
  expect(await processJob("job")).toBe("advanced");
  expect(row.phase).toBe("completed"); expect(m.job.rows[1].phase).toBe("review");
  expect(m.adapter.end).not.toHaveBeenCalled(); expect(m.adapter.create).not.toHaveBeenCalled();
});
