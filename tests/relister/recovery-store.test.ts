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
beforeEach(() => {vi.clearAllMocks();m.rpc.mockResolvedValue({error:null});m.recent=[];m.recovery=[];});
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
