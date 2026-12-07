import { expect, it, vi } from "vitest";
import { includeTrackedRecoveries } from "../../lib/relister/recovery-tracking";
import { preview } from "../../lib/relister/jobs";
import { sampleListing } from "../../lib/relister/simulation";
it("keeps an older completed recovery visible after it leaves the normal history window", async () => {
  const recent = preview("owner","SIMULATION",[sampleListing("100000000001")],0);
  const old = preview("owner","SIMULATION",[sampleListing("100000000002")],0);
  old.createdAt="2020-01-01T00:00:00Z";old.rows[0].phase="completed";old.recoveryRequired=false;
  const lookup=vi.fn(async()=>old);
  expect(await includeTrackedRecoveries("owner",[recent],old.id,lookup)).toEqual([recent,old]);
  expect(lookup).toHaveBeenCalledWith("owner",old.id);
});
it("does not fetch an already returned job twice and rejects malformed or excessive IDs",async()=>{
  const job=preview("owner","SIMULATION",[sampleListing("100000000001")],0);
  const lookup=vi.fn();
  await includeTrackedRecoveries("owner",[job],`${job.id},${job.id}`,lookup);
  expect(lookup).not.toHaveBeenCalled();
  await expect(includeTrackedRecoveries("owner",[],"foreign/invalid",lookup)).rejects.toThrow();
  const ids=Array.from({length:101},(_,i)=>`00000000-0000-4000-8000-${String(i).padStart(12,"0")}`).join(",");
  await expect(includeTrackedRecoveries("owner",[],ids,lookup)).rejects.toThrow();
  expect(lookup).not.toHaveBeenCalled();
});
it("propagates account-scoped rejection rather than exposing another account's job",async()=>{
  const lookup=vi.fn(async()=>{throw Error("not found for this account");});
  await expect(includeTrackedRecoveries("current-account",[],"00000000-0000-4000-8000-000000000001",lookup)).rejects.toThrow("not found");
  expect(lookup).toHaveBeenCalledWith("current-account","00000000-0000-4000-8000-000000000001");
});
