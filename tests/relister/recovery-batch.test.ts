import { expect, it, vi } from "vitest";
import { recoveryGroups, queueRecoveryGroups, recoveryBatchItems, readRecoveryBatch, type RecoveryBatch } from "../../lib/relister/recovery-batch";
import { preview } from "../../lib/relister/jobs";
import { sampleListing } from "../../lib/relister/simulation";
function fixture(id:string) {
  const job=preview("account","SIMULATION",[sampleListing(id),sampleListing(id+"1")],0);
  job.mode="live";job.confirmed=true;job.recoveryRequired=true;
  for(const row of job.rows){row.phase="review";row.recoveryRequired=true;row.history=[{at:"2026-01-01T00:00:00Z",phase:"ended",note:"confirmed"}];}
  return job;
}
it("sends all open articles once per owning job and leaves completed articles alone",()=>{
  const a=fixture("100000000001"),b=fixture("100000000002");a.rows[1].phase="completed";
  const groups=recoveryGroups([a,b]);expect(groups).toHaveLength(2);
  expect(groups[0].itemIds).toEqual([a.rows[0].id]);expect(groups[1].itemIds).toHaveLength(2);
});
it("starts independent job requests together and records a partial failure without hiding successful starts",async()=>{
  const jobs=[fixture("100000000001"),fixture("100000000002")],groups=recoveryGroups(jobs);
  let accept!: (job:typeof jobs[0])=>void;
  const result=vi.fn();
  const submit=vi.fn((group)=> group.jobId===jobs[0].id ? new Promise<typeof jobs[0]>(resolve=>{accept=resolve;}) : Promise.reject(Error("Worker busy")));
  const running=queueRecoveryGroups(groups,submit,result);
  expect(submit).toHaveBeenCalledTimes(2);
  await Promise.resolve();
  expect(result).toHaveBeenCalledWith(expect.objectContaining({state:"error",error:"Worker busy"}));
  accept(jobs[0]);await running;
  expect(result).toHaveBeenCalledWith(expect.objectContaining({state:"accepted",jobId:jobs[0].id}),jobs[0]);
});
it("shows completed, still running and failed articles separately without reporting unresolved articles as success",()=>{
  const job=fixture("100000000001");const at=Date.now();
  job.rows[0].phase="completed";job.rows[0].newId="100000000099";
  job.rows[1].phase="create_requested";
  const batch:RecoveryBatch={createdAt:at,groups:[{jobId:job.id,itemIds:job.rows.map(row=>row.id),state:"accepted",acceptedAt:at}]};
  expect(recoveryBatchItems(batch,[job]).map(item=>item.state)).toEqual(["done","running"]);
  job.rows[1].phase="review";job.rows[1].error="Further check required";
  job.rows[1].history.push({phase:"review",at:new Date(at+100).toISOString(),note:"review"});
  const items=recoveryBatchItems(batch,[job]);expect(items[1].state).toBe("attention");expect(items[1].label).toBe("Further check required");
});
it("does not mistake an older review response for failure of the newly accepted recovery",()=>{
  const job=fixture("100000000001");const at=Date.now();
  const batch:RecoveryBatch={createdAt:at,groups:[{jobId:job.id,itemIds:[job.rows[0].id],state:"accepted",acceptedAt:at}]};
  expect(recoveryBatchItems(batch,[job])[0].state).toBe("waiting");
});
it("restores accepted tracking after reload but never silently resends a start without acknowledgment",()=>{
  const job=fixture("100000000001");const groups=recoveryGroups([job]);
  const saved=readRecoveryBatch(JSON.stringify({createdAt:Date.now(),groups}));
  expect(saved?.groups[0].state).toBe("error");
  groups[0].state="accepted";
  expect(readRecoveryBatch(JSON.stringify({createdAt:Date.now(),groups}))?.groups[0].state).toBe("accepted");
  expect(readRecoveryBatch('{broken')).toBeUndefined();
  expect(readRecoveryBatch(JSON.stringify({createdAt:0,groups}))).toBeUndefined();
});
