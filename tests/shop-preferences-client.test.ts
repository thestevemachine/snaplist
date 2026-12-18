import { beforeEach, afterEach, expect, it, vi } from "vitest";
vi.mock("../lib/api-client", () => ({apiPost:vi.fn()}));
import {apiPost} from "../lib/api-client";
import {restoreShopPreferences,persistShopPreferences} from "../lib/shop-preferences-client";
import {readShopPreferences,emptyPreferences,saveShopPreferences} from "../lib/shop-preferences";
const settings={...emptyPreferences(),shipping:{fulfillmentPolicyId:"s",paymentPolicyId:"p",returnPolicyId:"r",locationKey:"l"},descriptionTemplate:"My description"};
const options=(seller:string)=>({sellerKey:seller,fulfillment:[],payment:[],returns:[],locations:[],shopPreferences:null as any});
beforeEach(()=>{
 const store=new Map<string,string>();vi.stubGlobal("localStorage",{getItem:(k:string)=>store.get(k)??null,setItem:(k:string,v:string)=>store.set(k,v)});
 vi.mocked(apiPost).mockReset();
});
afterEach(()=>vi.unstubAllGlobals());
it("loads account settings on a different device without modifying photo or draft storage",async()=>{
 const opts={...options("cloud-seller"),shopPreferences:settings};
 await restoreShopPreferences(opts,()=>true);
 expect(readShopPreferences("cloud-seller")).toEqual(settings);
 expect(apiPost).not.toHaveBeenCalled();
});
it("migrates existing local settings once and keeps the account winner of a migration race",async()=>{
 const seller="migration-seller";saveShopPreferences(seller,settings);
 const winner={...settings,descriptionTemplate:"More recent account copy"};
 vi.mocked(apiPost).mockResolvedValue(Response.json({ok:true,settings:winner}));
 const opts=options(seller);await restoreShopPreferences(opts,()=>true);
 expect(apiPost).toHaveBeenCalledWith("/api/shop-preferences",{sellerKey:seller,settings,action:"migrate"});
 expect(readShopPreferences(seller)).toEqual(winner);
});
it("never migrates an empty device over account settings and respects explicitly empty templates",async()=>{
 const seller="empty-account";saveShopPreferences(seller,settings);
 await restoreShopPreferences({...options(seller),shopPreferences:emptyPreferences()},()=>true);
 expect(readShopPreferences(seller)).toEqual(emptyPreferences());expect(apiPost).not.toHaveBeenCalled();
 await restoreShopPreferences(options("brand-new-device"),()=>true);expect(apiPost).not.toHaveBeenCalled();
});
it("does not replace settings when account reads or saves fail, or identity changes",async()=>{
 const seller="protected-seller";saveShopPreferences(seller,settings);
 await expect(restoreShopPreferences({...options(seller),shopPreferencesUnavailable:true},()=>true)).rejects.toThrow("nicht geladen");
 await expect(restoreShopPreferences({...options(seller),shopPreferences:emptyPreferences()},()=>false)).rejects.toThrow("changed");
 vi.mocked(apiPost).mockResolvedValue(Response.json({ok:false},{status:503}));
 await expect(persistShopPreferences(seller,emptyPreferences())).rejects.toThrow();
 expect(readShopPreferences(seller)).toEqual(settings);
});
