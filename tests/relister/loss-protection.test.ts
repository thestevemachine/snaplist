import { expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { advance, TemporaryError, type Repository } from "../../lib/relister/engine";
import { secureBackup, secureRecoveryPackage, type BackupStorage } from "../../lib/relister/backup";
import { requiresRecovery, requestRecovery, workCandidates } from "../../lib/relister/recovery";
import { preview } from "../../lib/relister/jobs";
import { fixtureImage, sampleListing, samplePayload, Simulation } from "../../lib/relister/simulation";
import { expiredCompletedBackups } from "../../lib/relister/retention";
function fixture() {
  const job = preview("account", "SIMULATION", [sampleListing("100000000001"), sampleListing("100000000002")], 0);
  job.confirmed = true;
  const repo: Repository = { save: async () => {}, lock: async () => true,
    authorized: async () => true, safeToEnd: async () => true, pause: vi.fn() };
  return { job, repo, adapter: new Simulation(job.rows) };
}
it.each(["readback", "photos"])("keeps the original live when recovery %s cannot be verified", async failure => {
  const { job, repo, adapter } = fixture();
  job.mode = "live";
  const end = vi.spyOn(adapter, "end");
  const protectedAdapter = Object.assign(adapter, { secureRecovery: vi.fn(async () => { throw Error(failure); }) });
  await advance(job, job.rows[0], protectedAdapter, repo);
  expect(end).not.toHaveBeenCalled();
  expect(job.rows[0].phase).toBe("skipped");
  expect(job.rows[0].history.some(entry => entry.phase === "end_requested")).toBe(false);
});
it("does not end any next article while an earlier creation is deferred", async () => {
  const { job, repo, adapter } = fixture();
  job.rows[0].phase = "create_requested";
  job.rows[0].nextAttemptAt = Date.now() + 300000;
  expect(workCandidates(job.rows)).toEqual([job.rows[0]]);
  const end = vi.spyOn(adapter, "end");
  await advance(job, job.rows[1], adapter, repo);
  expect(end).not.toHaveBeenCalled();
  expect(job.rows[1].error).toContain("offene Wiederherstellung");
});
it("pauses the batch after an exhausted post-end error and retains the complete backup", async () => {
  const { job, repo, adapter } = fixture();
  job.mode = "live";
  const row = job.rows[0];
  row.backup = await adapter.backup(row, job.account);
  row.outgoing = samplePayload(row.listing.id);
  row.phase = "create_requested"; row.attempts = 5; row.createAttempted = true;
  row.history.push({ phase: "ended", at: new Date().toISOString(), note: "confirmed" });
  Object.assign(adapter, { secureRecovery: async () => ({ path: "test", sha256: "test", verifiedAt: "test" }) });
  adapter.reconcile = async () => { throw new TemporaryError("offline"); };
  await advance(job, row, adapter, repo);
  expect(job.paused).toBe(true);
  expect(repo.pause).toHaveBeenCalled();
  expect(requiresRecovery(row)).toBe(true);
  expect(row.backup?.images.length).toBeGreaterThan(0);
  expect(job.rows[1].phase).toBe("selected");
  expect(expiredCompletedBackups(job, Date.now() + 365 * 86400000)).toBeUndefined();
});
it("blocks a different job before End if recovery state cannot be cleared", async () => {
  const { job, repo, adapter } = fixture(); job.mode = "live";
  repo.safeToEnd = async () => false;
  const end = vi.spyOn(adapter, "end");
  await advance(job, job.rows[0], adapter, repo);
  expect(end).not.toHaveBeenCalled();
  expect(job.rows[0].error).toContain("Offene Wiederherstellung");
});
it("resumes the interrupted stage without changing UUID, price or uncertain creation marker", async () => {
  const { job, adapter } = fixture(); job.mode = "live";
  const row = job.rows[0]; row.backup = await adapter.backup(row, job.account);
  row.outgoing = samplePayload(row.listing.id); row.phase = "review"; row.createAttempted = true;
  row.history.push({phase:"create_requested",at:new Date().toISOString(),note:"uncertain"});
  const identity = { uuid: row.uuid, target: row.targetCents, old: row.listing.id };
  requestRecovery(job, [row.id]);
  expect(row).toMatchObject({ uuid: identity.uuid, targetCents: identity.target,
    createAttempted: true, phase: "create_requested", recoveryRequired: true });
  expect(job.paused).toBe(true);
  expect(row.listing.id).toBe(identity.old);
  row.phase = "completed";
  expect(() => requestRecovery(job, [row.id])).toThrow();
});
it("accepts an unchanged active original as a safe result without ending or creating it again", async () => {
  const { job, adapter, repo } = fixture(); job.mode = "live";
  const row = job.rows[0]; row.phase = "end_requested"; row.recoveryRequired = true; row.originalActiveObservedAt = Date.now() - 61000;
  adapter.read = async () => row.listing;
  const end = vi.spyOn(adapter, "end"), create = vi.spyOn(adapter, "create");
  await advance(job, row, adapter, repo);
  expect(row.phase).toBe("skipped"); expect(requiresRecovery(row)).toBe(false);
  expect(end).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled();
});
it("stores a read-back-verified exact recovery request alongside the immutable photo backup", async () => {
  const { job } = fixture(), row = job.rows[0];
  const files = new Map<string, Buffer>();
  const store: BackupStorage = { put: async (path, bytes) => { files.set(path, bytes); },
    get: async path => files.get(path)! };
  row.backup = await secureBackup({ account: job.account, rowId: row.id, seller: job.seller,
    listing: row.listing, payload: samplePayload(row.listing.id), targetCents: row.targetCents }, store,
    async () => ({data:fixtureImage,mime:"image/png",sha256:createHash("sha256").update(fixtureImage).digest("hex")}));
  row.outgoing = samplePayload(row.listing.id);
  const recovery = await secureRecoveryPackage(row, job, store);
  expect(JSON.parse(files.get(recovery.path)!.toString())).toMatchObject({ uuid: row.uuid,
    oldId: row.listing.id, outgoing: row.outgoing, backup: { digest: row.backup.digest } });
  const original = files.get(recovery.path)!;
  expect(recovery.sha256).toBe(createHash("sha256").update(original).digest("hex"));
  expect((await secureRecoveryPackage(row, job, store)).sha256).toBe(recovery.sha256);
  files.set(row.backup.images[0].path, Buffer.from("corrupt"));
  await expect(secureRecoveryPackage(row, job, store)).rejects.toThrow("beschädigt");
});
it("does not discard a completed row's backup while its recovery marker or new ID is unresolved", () => {
  const { job } = fixture(); const row = job.rows[0];
  row.phase = "completed"; row.recoveryRequired = true;
  row.backup = { images: [] } as any;
  row.history.push({phase:"completed",at:"2020-01-01T00:00:00Z",note:"old"});
  expect(expiredCompletedBackups(job, Date.now())).toBeUndefined();
  row.recoveryRequired = false;
  expect(expiredCompletedBackups(job, Date.now())).toBeUndefined();
});

it("does not clear an uncertain End after just one potentially stale active response", async () => {
  const { job, adapter, repo } = fixture();
  const row = job.rows[0]; row.phase = "end_requested"; row.recoveryRequired = true;
  adapter.read = async () => row.listing;
  await advance(job, row, adapter, repo);
  expect(row.phase).toBe("end_requested");
  expect(row.recoveryRequired).toBe(true);
  expect(row.originalActiveObservedAt).toBeGreaterThan(0);
});
it("keeps an unverified new ID in recovery instead of claiming publication succeeded", async () => {
  const { job, adapter, repo } = fixture(); job.mode = "live";
  const row = job.rows[0]; row.phase = "created"; row.createAttempted = true; row.newId = "100000000099";
  adapter.compare = async () => false;
  await advance(job, row, adapter, repo);
  expect(row.phase).toBe("review"); expect(requiresRecovery(row)).toBe(true); expect(job.paused).toBe(true);
});

it("can safely resume a crash persisted between End and its response without resetting creation identity", async () => {
  const { job, adapter } = fixture(); job.mode = "live";
  const row = job.rows[0]; row.backup = await adapter.backup(row, job.account);
  row.outgoing = samplePayload(row.listing.id); row.phase = "create_requested"; row.createAttempted = true;
  const uuid = row.uuid;
  requestRecovery(job, [row.id]);
  expect(row.uuid).toBe(uuid); expect(row.createAttempted).toBe(true);
  expect(row.phase).toBe("create_requested"); // Engine must still confirm the inactive original before Add.
});
