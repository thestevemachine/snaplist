import { beforeEach, expect, it, vi } from "vitest";
const mocks=vi.hoisted(()=>({account:{id:"account-a"} as {id:string}|undefined,db:null as any}));
vi.mock("../lib/accounts/server",()=>({accountDb:()=>mocks.db}));
vi.mock("../lib/accounts/context",()=>({currentAccount:()=>mocks.account}));
import {storedShopPreferences,storeShopPreferences} from "../lib/shop-preferences-server";
import {emptyPreferences} from "../lib/shop-preferences";
const key="a".repeat(64),settings={...emptyPreferences(),shipping:{fulfillmentPolicyId:"s"},descriptionTemplate:"Saved"};
const options={sellerKey:key,fulfillment:[{id:"s",name:"Shipping"}],payment:[],returns:[],locations:[]};
beforeEach(()=>{
 mocks.account={id:"account-a"};
 const query:any={select:vi.fn(()=>query),eq:vi.fn(()=>query),maybeSingle:vi.fn(async()=>({data:{document:settings}})),upsert:vi.fn(async()=>({error:null}))};
 mocks.db={from:vi.fn(()=>query)};
});
it("scopes every read to both the authenticated user and verified seller",async()=>{
 await expect(storedShopPreferences(key)).resolves.toEqual(settings);
 const q=mocks.db.from();expect(q.eq).toHaveBeenCalledWith("account_id","account-a");expect(q.eq).toHaveBeenCalledWith("seller_key",key);
 mocks.account={id:"account-b"};await storedShopPreferences(key);expect(q.eq).toHaveBeenCalledWith("account_id","account-b");
});
it("migrates without overwriting an existing account copy and verifies the readback",async()=>{
 await expect(storeShopPreferences(options,settings,true)).resolves.toEqual(settings);
 const q=mocks.db.from();expect(q.upsert).toHaveBeenCalledWith(expect.objectContaining({account_id:"account-a",seller_key:key,document:settings}),{onConflict:"account_id,seller_key",ignoreDuplicates:true});
});
it("rejects foreign policies and missing identities before writing",async()=>{
 await expect(storeShopPreferences(options,{...settings,shipping:{fulfillmentPolicyId:"foreign"}})).rejects.toThrow("nicht zum");
 expect(mocks.db.from().upsert).not.toHaveBeenCalled();
 mocks.account=undefined;await expect(storedShopPreferences(key)).rejects.toThrow("Konto fehlt");
});
it("fails closed on database errors instead of claiming empty preferences",async()=>{
 mocks.db.from().maybeSingle.mockResolvedValue({error:{code:"offline"}});
 await expect(storedShopPreferences(key)).rejects.toThrow("nicht verfügbar");
});
