import { beforeEach, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ rpc: vi.fn(), recent: [], recovery: [] }));
vi.mock("../../lib/accounts/server", () => ({accountDb: () => ({rpc:m.rpc,
  from: () => { let recovery = false; const q:any = {select: () => q, eq: () => q,
    contains: () => { recovery = true; return q; }, order: () => q,
    limit: async () => ({data:(recovery ? m.recovery : m.recent).map(document => ({document})),error:null})}; return q; }
})}));
import { jobs, repository } from "../../lib/relister/store";
import { sampleListing } from "../../lib/relister/simulation";
import { preview } from "../../lib/relister/jobs";
beforeEach(() => {vi.clearAllMocks();m.rpc.mockImplementation(async(name)=>name==="relister_job_summaries"?{data:m.recent.map(document=>({document})),error:null}:{error:null});m.recent=[];m.recovery=[];});
it("persists the crash-recovery marker before End can be sent, even without an error", async () => {
  const job = preview("account","SIMULATION",[sampleListing("100000000001")],0);
  job.mode = "live";
  job.rows[0].phase = "end_requested";
  await repository("account").save(job);
  expect(m.rpc).toHaveBeenCalledWith("relister_save",expect.objectContaining({p_document:expect.objectContaining({recoveryRequired:true})}));
  job.rows[0].phase = "completed";
  await repository("account").save(job);
  expect(job.recoveryRequired).toBe(false);
});
it("keeps recovery jobs outside the recent history window and deduplicates current jobs", async () => {
  const current = preview("account","SIMULATION",[sampleListing("100000000001")],0);
  const old = {...current,id:"old",createdAt:"2020-01-01T00:00:00Z",recoveryRequired:true};
  m.recent=[current] as any; m.recovery=[old,current] as any;
  expect((await jobs("account")).map(job=>job.id)).toEqual([current.id,"old"]);
});

it('retries aborted checkpoint transactions with the same job and UUID',async()=>{
 const job=preview('account','SIMULATION',[sampleListing('100000000001')],0);
 m.rpc.mockResolvedValueOnce({error:{code:'57014'}}).mockResolvedValueOnce({error:{code:'55P03'}}).mockResolvedValueOnce({error:null});
 await repository('account').save(job);expect(m.rpc).toHaveBeenCalledTimes(3);
 expect(m.rpc.mock.calls.every(([,args])=>args.p_document===job&&args.p_document.rows[0].uuid===job.rows[0].uuid)).toBe(true);
});
it('does not retry immutable snapshot violations',async()=>{
 const job=preview('account','SIMULATION',[sampleListing('100000000001')],0);
 m.rpc.mockResolvedValue({error:{code:'P0001',message:'immutable price snapshot'}});
 await expect(repository('account').save(job)).rejects.toThrow('immutable');expect(m.rpc).toHaveBeenCalledTimes(1);
});

it('classifies database timeouts as retryable instead of terminal listing failures',async()=>{
 const {TemporaryError}=await import('../../lib/relister/engine');
 m.rpc.mockResolvedValue({error:{code:'57014'}});
 await expect(repository('account').lock('SIMULATION','100000000001','job')).rejects.toBeInstanceOf(TemporaryError);
});

it('retries lost storage connections without changing the saved creation identity',async()=>{
 const job=preview('account','SIMULATION',[sampleListing('100000000001')],0);
 m.rpc.mockResolvedValueOnce({error:{code:'',message:'TypeError: fetch failed'}}).mockResolvedValueOnce({error:null});
 await repository('account').save(job);expect(m.rpc).toHaveBeenCalledTimes(2);
 expect(m.rpc.mock.calls.every(([,args])=>args.p_document===job)).toBe(true);
});
