import { afterEach, beforeEach, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ send: vi.fn(), process: vi.fn(), db: vi.fn() }));
vi.mock("../../lib/cloud/inngest", () => ({ inngest: { send: m.send, createFunction: (config: unknown, handler: unknown) => ({config,handler}) } }));
vi.mock("../../lib/relister/jobs", () => ({ processJob: m.process }));
vi.mock("../../lib/accounts/server", () => ({ accountDb: m.db }));
import { relisterTick, wakeRelister } from "../../lib/relister/worker";
const tick = relisterTick as unknown as { config: {triggers: unknown[]}; handler: (x: any) => Promise<unknown> };
const id="11111111-1111-4111-8111-111111111111";
const steps=()=>({run:vi.fn(async (_id:string,fn:()=>unknown)=>fn()),sleep:vi.fn(),sendEvent:vi.fn()});
beforeEach(()=>{ vi.clearAllMocks(); vi.stubEnv("INNGEST_EVENT_KEY","test");vi.stubEnv("INNGEST_SIGNING_KEY","test");m.process.mockResolvedValue("idle"); });
afterEach(()=>vi.unstubAllEnvs());
it.each([{}, {jobId:""}, {jobId:"bad"}])("ignores legacy and invalid events without reading any queue",async data=>{
 const step=steps();expect(await tick.handler({step,event:{data}})).toEqual({idle:true});expect(m.process).not.toHaveBeenCalled();expect(m.db).not.toHaveBeenCalled();
});
it("runs only the explicitly requested job and stops when finished",async()=>{
 m.process.mockResolvedValueOnce("advanced").mockResolvedValueOnce("idle");const step=steps();await tick.handler({step,event:{data:{jobId:id}}});
 expect(m.process.mock.calls).toEqual([[id]]);expect(step.sendEvent).toHaveBeenCalledWith("continue-work",{name:"relister/work.requested",data:{jobId:id}});
 const next=steps();await tick.handler({step:next,event:{data:{jobId:id}}});
 expect(m.process.mock.calls).toEqual([[id],[id]]);expect(m.db).not.toHaveBeenCalled();expect(next.sendEvent).not.toHaveBeenCalled();
});
it("retains the same target across bounded continuation events",async()=>{
 m.process.mockResolvedValue("advanced");const step=steps();expect(await tick.handler({step,event:{data:{jobId:id}}})).toEqual({continued:true});
 expect(m.process).toHaveBeenCalledTimes(1);expect(step.sendEvent).toHaveBeenCalledWith("continue-work",{name:"relister/work.requested",data:{jobId:id}});
});
it("stops paused or idle work without another sleep or event",async()=>{
 const step=steps();await tick.handler({step,event:{data:{jobId:id}}});expect(step.sleep).not.toHaveBeenCalled();expect(step.sendEvent).not.toHaveBeenCalled();
});
it("queues only a named job from an explicit action",async()=>{
 await expect(wakeRelister(id)).resolves.toBe(true);expect(m.send).toHaveBeenCalledWith({name:"relister/work.requested",data:{jobId:id}});
});
it("keeps database work recoverable if delivery fails",async()=>{
 m.send.mockRejectedValueOnce(Error("offline"));const warn=vi.spyOn(console,"warn").mockImplementation(()=>{});await expect(wakeRelister(id)).resolves.toBe(false);warn.mockRestore();
});
it("does not send invalid or unconfigured wakeups",async()=>{
 expect(await wakeRelister("")).toBe(false);vi.stubEnv("INNGEST_EVENT_KEY","");expect(await wakeRelister(id)).toBe(false);expect(m.send).not.toHaveBeenCalled();
});
it("has no periodic trigger",()=>expect(tick.config.triggers).toEqual([{event:"relister/work.requested"}]));
