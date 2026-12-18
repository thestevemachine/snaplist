import { it, expect, vi } from "vitest";
import { sampleListing } from "../../lib/relister/simulation";
const m=vi.hoisted(()=>({calls:[] as unknown[], data:[] as {old_id:string;new_id:string}[], error:null as unknown}));
vi.mock("../../lib/accounts/server",()=>({accountDb:()=>({from:(table:string)=>{
 m.calls.push(['from',table]); const q={select:(...x:unknown[])=>{m.calls.push(['select',...x]);return q;},
 eq:(...x:unknown[])=>{m.calls.push(['eq',...x]);return q;},in:(...x:unknown[])=>{m.calls.push(['in',...x]);return Promise.resolve({data:m.data,error:m.error});}};return q;
}})}));
import { unreplacedListings } from "../../lib/relister/store";
it("filters by original item ID and account/seller while keeping the new listing with the same SKU",async()=>{
 m.calls=[];m.error=null;m.data=[{old_id:'100000000001',new_id:'100000000002'}];
 const old=sampleListing('100000000001'),fresh={...old,id:'100000000002'};
 expect(await unreplacedListings('owner','seller',[old,fresh])).toEqual([fresh]);
 expect(m.calls).toContainEqual(['eq','account_id','owner']);expect(m.calls).toContainEqual(['eq','seller','seller']);
 m.error={code:'offline'};
 await expect(unreplacedListings('owner','seller',[old])).rejects.toThrow();
});
