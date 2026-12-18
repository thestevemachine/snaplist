import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { sampleListing, samplePayload } from "../../lib/relister/simulation";
const m = vi.hoisted(() => ({ recovery: vi.fn(), get: vi.fn(), claim: vi.fn(), save: vi.fn(),
  approve: vi.fn(), command: vi.fn(), wake: vi.fn(), catalog: vi.fn(), process: vi.fn() }));
vi.mock("../../lib/accounts/context", () => ({accountsEnabled: () => true, currentAccount: () => ({id:"owner",owner:true})}));
vi.mock("../../lib/accounts/server", () => ({withAccount: (fn:unknown) => fn, sameOrigin: () => true,
  accountDb: () => ({rpc: m.claim, from: (table:string) => table === "relister_approvals" ? {upsert:m.approve} :
    {delete: () => { const query = {eq: () => query}; return query; }} })}));
vi.mock("../../lib/api-guard", () => ({guardApiRequest: () => null}));
vi.mock("../../lib/relister/store", () => ({enabled: () => true, recoveryJobs: m.recovery, getJob: m.get,
  catalog: m.catalog, repository: () => ({save:m.save}), command:m.command}));
vi.mock("../../lib/relister/jobs", () => ({processJob:m.process, preview:vi.fn()}));
vi.mock("../../lib/relister/worker", () => ({wakeRelister:m.wake, backgroundReady: () => true}));
import { POST } from "../../app/api/relister/route";
const post = (body:unknown) => POST(new NextRequest("https://snaplist.test/api/relister", {method:"POST",body:JSON.stringify(body)}));
function job() { return {id:"job",account:"owner",seller:"SIMULATION",mode:"live",confirmed:true,paused:true,
  recoveryRequired:true,previewDigest:"snapshot",rows:[{id:"row",listing:sampleListing("100000000001"),
    uuid:"A".repeat(32),phase:"review",targetCents:4999,originalCents:4999,percent:"0",attempts:6,
    createAttempted:true,backup:{images:[{path:"owner/row/image-0"}]},outgoing:samplePayload("100000000001"),
    history:[{phase:"create_requested",at:new Date().toISOString(),note:"uncertain"}]}]}; }
beforeEach(() => {
  vi.clearAllMocks(); m.recovery.mockResolvedValue([]); m.claim.mockResolvedValue({data:true,error:null});
  m.approve.mockResolvedValue({error:null}); m.get.mockResolvedValue(job());
});
it("rejects new batches before any eBay work if an older recovery remains unresolved", async () => {
  m.recovery.mockResolvedValueOnce([job()]);
  const response = await post({action:"start",ids:["anything"],percent:0});
  expect(response.status).toBe(409);
  expect(m.catalog).not.toHaveBeenCalled(); expect(m.process).not.toHaveBeenCalled(); expect(m.wake).not.toHaveBeenCalled();
});
it("checks account ownership before acquiring a recovery lease", async () => {
  m.get.mockRejectedValueOnce(Error("foreign"));
  expect((await post({action:"recover",id:"foreign",itemIds:["row"]})).status).toBe(400);
  expect(m.claim).not.toHaveBeenCalled(); expect(m.save).not.toHaveBeenCalled();
});
it("does not overwrite a job currently claimed by another worker", async () => {
  m.claim.mockResolvedValueOnce({data:false,error:null});
  expect((await post({action:"recover",id:"job",itemIds:["row"]})).status).toBe(409);
  expect(m.approve).not.toHaveBeenCalled(); expect(m.save).not.toHaveBeenCalled();
});
it("keeps the original UUID and ambiguous creation flag under the worker lease", async () => {
  expect((await post({action:"recover",id:"job",itemIds:["row"]})).status).toBe(200);
  expect(m.save).toHaveBeenCalledWith(expect.objectContaining({paused:true,recoveryRequired:true,rows:[expect.objectContaining({
    phase:"create_requested",createAttempted:true,uuid:"A".repeat(32),recoveryRequired:true})]}));
  expect(m.command).toHaveBeenCalledWith("owner","job","pause");
  expect(m.wake).toHaveBeenCalledWith("job");
});
it("rejects an unrelated or repeated selection before changing authorization or data", async () => {
  expect((await post({action:"recover",id:"job",itemIds:["other"]})).status).toBe(400);
  expect(m.approve).not.toHaveBeenCalled(); expect(m.save).not.toHaveBeenCalled(); expect(m.wake).not.toHaveBeenCalled();
});
