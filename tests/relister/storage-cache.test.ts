import { expect, it, vi } from "vitest";
import { cacheBackupReads } from "../../lib/relister/storage-cache";
import { secureBackup, secureRecoveryPackage, restoreImages } from "../../lib/relister/backup";
import { preview } from "../../lib/relister/jobs";
import { fixtureImage, sampleListing, samplePayload } from "../../lib/relister/simulation";
import { createHash } from "node:crypto";

it("reuses actual readbacks, but not uploads, and isolates instances", async () => {
  const get = vi.fn(async () => Buffer.from("remote"));
  const raw = { get, put: vi.fn(async () => {}) };
  const cached = cacheBackupReads(raw);
  await cached.put("image", Buffer.from("local"), "image/png");
  expect((await cached.get("image")).toString()).toBe("remote");
  const bytes = await cached.get("image"); bytes.fill(0);
  expect((await cached.get("image")).toString()).toBe("remote");
  expect(get).toHaveBeenCalledTimes(1);
  await cached.get("image", { fresh: true });
  await cacheBackupReads(raw).get("image");
  expect(get).toHaveBeenCalledTimes(3);
});

it("bounds memory and does not cache failed reads", async () => {
  const get = vi.fn(async (path: string) => { if (path === "broken") throw Error("offline"); return Buffer.from(path); });
  const cached = cacheBackupReads({get, put: async () => {}}, 4);
  await cached.get("aaaa"); await cached.get("bbbb"); await cached.get("aaaa");
  expect(get).toHaveBeenCalledTimes(3);
  await expect(cached.get("broken")).rejects.toThrow();
  await expect(cached.get("broken")).rejects.toThrow();
  expect(get).toHaveBeenCalledTimes(5);
});

it("freshly checks remote photos before ending even when preparation reads were cached", async () => {
  const job = preview("account", "SIMULATION", [sampleListing("100000000001")], 0);
  const row = job.rows[0], files = new Map<string, Buffer>();
  const get = vi.fn(async (path: string) => files.get(path)!);
  const cached = cacheBackupReads({get, put: async (path, bytes) => { files.set(path, bytes); }});
  row.backup = await secureBackup({account:job.account,rowId:row.id,seller:job.seller,
    listing:row.listing,payload:samplePayload(row.listing.id),targetCents:row.targetCents}, cached,
    async () => ({data:fixtureImage,mime:"image/png",sha256:createHash("sha256").update(fixtureImage).digest("hex")}));
  row.outgoing = samplePayload(row.listing.id);
  const reads = get.mock.calls.length;
  await restoreImages(row.backup, cached);
  await restoreImages(row.backup, cached);
  expect(get).toHaveBeenCalledTimes(reads);
  files.set(row.backup.images[0].path, Buffer.from("corrupt"));
  await expect(secureRecoveryPackage(row, job, cached)).rejects.toThrow("beschädigt");
});
