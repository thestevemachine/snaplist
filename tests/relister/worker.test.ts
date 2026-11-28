import { afterEach, beforeEach, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({
  send: vi.fn(),
  sync: vi.fn(),
  process: vi.fn(),
  queue: vi.fn(),
}));
vi.mock("../../lib/cloud/inngest", () => ({
  inngest: {
    send: m.send,
    createFunction: (config: unknown, handler: unknown) => ({
      config,
      handler,
    }),
  },
}));
vi.mock("../../lib/relister/sync", () => ({ syncStep: m.sync }));
vi.mock("../../lib/relister/jobs", () => ({ processJob: m.process }));
vi.mock("../../lib/accounts/server", () => ({
  accountDb: () => ({
    from: (table: string) => ({
      select: () => ({
        lt: () => ({ order: () => ({ limit: async () => ({ data: [], error: null }) }) }),
        eq: () => ({ order: () => ({ limit: () => m.queue(table) }) }),
      }),
    }),
  }),
}));
import { relisterTick, wakeRelister } from "../../lib/relister/worker";
const tick = relisterTick as unknown as {
  config: { triggers: unknown[] };
  handler: (x: any) => Promise<unknown>;
};
const steps = () => ({
  run: vi.fn(async (_id: string, fn: () => unknown) => fn()),
  sleep: vi.fn(),
  sendEvent: vi.fn(),
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("INNGEST_EVENT_KEY", "test");
  vi.stubEnv("INNGEST_SIGNING_KEY", "test");
  m.process.mockResolvedValue("advanced");
  m.queue.mockResolvedValue({ data: [], error: null });
});
afterEach(() => vi.unstubAllEnvs());
it("stops idle recovery without scheduling another event", async () => {
  const step = steps();
  expect(await tick.handler({ step })).toEqual({ idle: true });
  expect(step.sleep).not.toHaveBeenCalled();
  expect(step.sendEvent).not.toHaveBeenCalled();
});
it("drains persisted work then stops when the database queue is empty", async () => {
  m.queue.mockImplementation(async (table: string) => ({ data:
    table === "relister_sync" ? (m.sync.mock.calls.length ? [] : [{ account_id: "a" }]) :
      (m.process.mock.calls.length ? [] : [{ id: "j" }]), error: null,
  }));
  const step = steps();
  await tick.handler({ step });
  expect(m.sync).toHaveBeenCalledWith("a");
  expect(m.process).toHaveBeenCalledWith("j");
  expect(step.sleep).toHaveBeenCalledTimes(2);
  expect(m.process.mock.invocationCallOrder[0]).toBeLessThan(m.sync.mock.invocationCallOrder[0]);
  expect(step.sleep).toHaveBeenNthCalledWith(1, "pace-0", "1s");
  expect(step.sendEvent).not.toHaveBeenCalled();
});
it("continues through a durable event after a bounded batch", async () => {
  m.queue.mockImplementation(async (table: string) => ({
    data: table === "relister_jobs" ? [{ id: "j" }] : [],
  }));
  const step = steps();
  expect(await tick.handler({ step })).toEqual({ continued: true });
  expect(m.process).toHaveBeenCalledTimes(20);
  expect(step.sendEvent).toHaveBeenCalledWith("continue-work", {
    name: "relister/work.requested",
    data: {},
  });
});
it("keeps database work recoverable when event delivery fails", async () => {
  vi.stubEnv("INNGEST_EVENT_KEY", "test");
  vi.stubEnv("INNGEST_SIGNING_KEY", "test");
  m.send.mockRejectedValueOnce(Error("offline"));
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  await expect(wakeRelister()).resolves.toBe(false);
  expect(m.send).toHaveBeenCalled();
  warning.mockRestore();
});
it("stops rather than endlessly rescheduling a paused-only queue", async () => {
  m.queue.mockImplementation(async (table: string) => ({ data: table === "relister_jobs" ? [{ id: "paused" }] : [] }));
  m.process.mockResolvedValue("idle");
  const step = steps();
  expect(await tick.handler({ step })).toEqual({ idle: true });
  expect(m.process).toHaveBeenCalledOnce();
  expect(step.sleep).not.toHaveBeenCalled();
  expect(step.sendEvent).not.toHaveBeenCalled();
});
it("keeps temporary/leased work queued with bounded waiting", async () => {
  m.queue.mockImplementation(async (table: string) => ({ data: table === "relister_jobs" ? [{ id: "retry" }] : [] }));
  m.process.mockResolvedValue("waiting");
  const step = steps();
  expect(await tick.handler({ step })).toEqual({ continued: true });
  expect(step.sleep).toHaveBeenCalledWith("pace-0", "5s");
});
it("does not report a background runner ready without a production event key", async () => {
  vi.stubEnv("INNGEST_EVENT_KEY", "");
  await expect(wakeRelister()).resolves.toBe(false);
  expect(m.send).not.toHaveBeenCalled();
});

it("starts only from requested work, with no periodic trigger", () => {
  expect(tick.config.triggers).toEqual([{ event: "relister/work.requested" }]);
});
it("never schedules a stale catalog refresh when idle", async () => {
  const step = steps();
  await tick.handler({ step });
  expect(step.run.mock.calls.map(([id]) => id)).toEqual(["pending-syncs-0", "pending-jobs-0"]);
  expect(m.sync).not.toHaveBeenCalled();
});
