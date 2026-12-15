import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const m=vi.hoisted(()=>({latest100:vi.fn(),save:vi.fn(),upsert:vi.fn(),process:vi.fn(),wake:vi.fn(),getJob:vi.fn()}));
vi.mock("../../lib/accounts/context",()=>({accountsEnabled:()=>true,currentAccount:()=>({id:"owner-account",owner:true})}));
vi.mock("../../lib/accounts/server",()=>({withAccount:(fn:unknown)=>fn,sameOrigin:()=>true,accountDb:()=>({from:()=>({upsert:m.upsert})})}));
vi.mock("../../lib/api-guard",()=>({guardApiRequest:()=>null}));
vi.mock("../../lib/relister/store",()=>({enabled:()=>true,catalog:vi.fn(),saveCatalog:m.save,jobs:vi.fn(),insert:vi.fn(),getJob:m.getJob,command:vi.fn(),repository:vi.fn(),unreplacedListings:vi.fn((_a,_s,items)=>items),recoveryJobs:vi.fn(async()=>[])}));
vi.mock("../../lib/relister/jobs",()=>({preview:vi.fn(),processJob:m.process}));
vi.mock("../../lib/relister/ebay",()=>({reader:async()=>({seller:"ayeayeberlin",latest100:m.latest100})}));
vi.mock("../../lib/relister/worker",()=>({backgroundReady:()=>true,wakeRelister:m.wake}));
import { POST } from "../../app/api/relister/route";
const post=(body:unknown)=>POST(new NextRequest("https://snaplist.test/api/relister",{method:"POST",body:JSON.stringify(body)}));
beforeEach(()=>{vi.clearAllMocks();m.latest100.mockResolvedValue([{id:"item"}]);m.upsert.mockResolvedValue({error:null});});
it("loads and saves the selection list immediately without waking or advancing any old jobs",async()=>{
 const response=await post({action:"sync"});expect(await response.json()).toMatchObject({ok:true,count:1});
 expect(m.save).toHaveBeenCalledWith("owner-account","ayeayeberlin",[{id:"item"}]);
 expect(m.upsert).toHaveBeenCalledWith(expect.objectContaining({pending:false,account_id:"owner-account",document:expect.objectContaining({selectionVersion:"newest-germany-active-100-v2",cursor:1})}));
 expect(m.wake).not.toHaveBeenCalled();expect(m.process).not.toHaveBeenCalled();expect(m.getJob).not.toHaveBeenCalled();
});
it("does not wake jobs if loading fails",async()=>{
 m.latest100.mockRejectedValueOnce(Error("offline"));expect((await post({action:"sync"})).status).toBe(400);expect(m.wake).not.toHaveBeenCalled();expect(m.process).not.toHaveBeenCalled();
});
it("rejects unscoped browser advances instead of taking any pending job",async()=>{
 expect((await post({action:"advance"})).status).toBe(400);expect(m.getJob).not.toHaveBeenCalled();expect(m.process).not.toHaveBeenCalled();
});
it("advances only an explicitly requested job belonging to the current account",async()=>{
 m.getJob.mockResolvedValue({id:"chosen",confirmed:true,paused:false});
 expect((await post({action:"advance",id:"chosen"})).status).toBe(200);
 expect(m.getJob).toHaveBeenCalledWith("owner-account","chosen");expect(m.process).toHaveBeenCalledWith("chosen");expect(m.wake).not.toHaveBeenCalled();
});
it("does not advance paused or foreign jobs",async()=>{
 m.getJob.mockResolvedValueOnce({id:"paused",confirmed:true,paused:true}).mockRejectedValueOnce(Error("not found"));
 expect((await post({action:"advance",id:"paused"})).status).toBe(400);
 expect((await post({action:"advance",id:"foreign"})).status).toBe(400);expect(m.process).not.toHaveBeenCalled();
});
