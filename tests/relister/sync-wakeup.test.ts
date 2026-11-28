import { beforeEach, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ put: vi.fn(), after: vi.fn(), wake: vi.fn(), enabled: vi.fn() }));
vi.mock("inngest/next", () => ({ serve: () => ({ GET: vi.fn(), POST: vi.fn(), PUT: m.put }) }));
vi.mock("next/server", () => ({ after: m.after }));
vi.mock("../../lib/cloud/inngest", () => ({ inngest: {} }));
vi.mock("../../lib/cloud/store", () => ({ cloudEnabled: () => false }));
vi.mock("../../lib/cloud/worker", () => ({ generateDraft: {}, expireBatches: {}, dispatchQueued: {} }));
vi.mock("../../lib/relister/store", () => ({ enabled: m.enabled }));
vi.mock("../../lib/relister/worker", () => ({ relisterRetention: {}, relisterTick: {}, wakeRelister: m.wake }));
import { PUT } from "../../app/api/inngest/route";
beforeEach(() => { vi.clearAllMocks(); m.enabled.mockReturnValue(true); m.put.mockResolvedValue(new Response("registered", { status: 200 })); });
it("wakes only previously queued database work after successful function registration", async () => {
  expect((await PUT(new Request("https://snaplist.test/api/inngest") as Parameters<typeof PUT>[0], {} as Parameters<typeof PUT>[1]) as Response).status).toBe(200);
  expect(m.after).toHaveBeenCalledOnce();
  await m.after.mock.calls[0][0]();
  expect(m.wake).toHaveBeenCalledOnce();
});
it("does not enqueue work when registration was rejected", async () => {
  m.put.mockResolvedValue(new Response("rejected", { status: 401 }));
  await PUT(new Request("https://snaplist.test/api/inngest") as Parameters<typeof PUT>[0], {} as Parameters<typeof PUT>[1]);
  expect(m.after).not.toHaveBeenCalled();
});
it("does not enqueue relister work when disabled", async () => {
  m.enabled.mockReturnValue(false);
  await PUT(new Request("https://snaplist.test/api/inngest") as Parameters<typeof PUT>[0], {} as Parameters<typeof PUT>[1]);
  expect(m.after).not.toHaveBeenCalled();
});
