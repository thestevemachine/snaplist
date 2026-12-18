import { beforeEach, expect, it, vi } from "vitest";
const mock = vi.hoisted(() => ({ db: null as any }));
vi.mock("../../lib/accounts/server", () => ({ accountDb: () => mock.db }));
import { cleanupCompletedPage } from "../../lib/relister/cleanup";

function setup(phase = "completed", claim = true, removalError = false) {
  const row = { id: "row", phase, newId: "new", history: [{phase, at:"2026-01-01T00:00:00Z"}],
    backup: {images:[{path:"account/row/image-0"}]}, outgoing:{Title:"Title"} };
  const job = {account:"account", rows:[row,{id:"open",phase:"review",recoveryRequired:true,backup:{images:[{path:"account/open/image-0"}]}}]};
  const update = vi.fn();
  const query: any = {select:vi.fn(() => query),lt:vi.fn(() => query),contains:vi.fn(() => query),order:vi.fn(() => query),limit:vi.fn(async () => ({data:[{id:"job"}]}))};
  const mutation:any={eq:vi.fn(() => mutation),select:vi.fn(async () => ({data:[{id:"job"}]}))};
  const detail:any={eq:vi.fn(() => detail),single:vi.fn(async () => ({data:{document:job,revision:1,account_id:"account"}}))};
  let selects = 0;
  const remove=vi.fn(async () => ({error: removalError ? Error("offline") : null}));
  mock.db={rpc:vi.fn(async () => ({data:claim})),storage:{from:() => ({remove})},from:vi.fn((table:string) => table==="relister_claims" ? {delete:() => ({eq:() => ({eq:vi.fn()})})} : {
    select:() => ++selects === 1 ? query : detail,
    update:(value:any) => {update(value); return mutation;}
  })};
  return {job,remove,update,query};
}

it("cleans completed photos despite a stale pending flag, preserving open recoveries", async () => {
  const {job,remove,update,query}=setup();
  const result=await cleanupCompletedPage();
  expect(result).toMatchObject({removed:2,cleanedJobs:1});
  expect(remove).toHaveBeenCalledWith(["account/row/image-0","account/row/backup.json"]);
  expect(update.mock.calls[0][0]).toMatchObject({pending:false,revision:2});
  expect(update.mock.calls[0][0].document.rows[1]).toEqual(job.rows[1]);
  expect(query).not.toHaveProperty("pending");
});
it("never cleans a job with active processing or an occupied lease", async () => {
  let mocks=setup("create_requested"); await cleanupCompletedPage(); expect(mocks.remove).not.toHaveBeenCalled();
  mocks=setup("completed",false); await cleanupCompletedPage(); expect(mocks.remove).not.toHaveBeenCalled();
});
it("keeps the manifest available for retry if storage deletion fails", async () => {
  const {update}=setup("completed",true,true);
  await expect(cleanupCompletedPage()).rejects.toThrow("entfernt");
  expect(update).not.toHaveBeenCalled();
});
