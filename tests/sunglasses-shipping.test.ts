import {beforeEach,expect,it,vi} from 'vitest';
const fetch=vi.hoisted(()=>vi.fn());
vi.mock('../lib/network',()=>({boundedFetch:fetch}));
import {sunglassesShippingProfile,sunglassesShippingPolicy,SUNGLASSES_SHIPPING_PROFILE as id} from '../lib/ebay/sunglasses-shipping';
beforeEach(()=>vi.resetAllMocks());
it.each([19900,19999])('keeps the existing profile below EUR 200 (%i cents)',price=>expect(sunglassesShippingProfile('ayeayeberlin',['79720'],price)).toBeUndefined());
it.each([20000,20001,23970])('uses the approved profile from EUR 200 (%i cents)',price=>expect(sunglassesShippingProfile('ayeayeberlin',['79720'],price)).toBe(id));
it('covers both sunglasses categories but no optical frames, cases or other sellers',()=>{
 expect(sunglassesShippingProfile('ayeayeberlin',['45246'],20000)).toBe(id);
 expect(sunglassesShippingProfile('ayeayeberlin',['other','79720'],20000)).toBe(id);
 expect(sunglassesShippingProfile('ayeayeberlin',['180957'],25000)).toBeUndefined();
 expect(sunglassesShippingProfile('ayeayeberlin',['other'],25000)).toBeUndefined();
 expect(sunglassesShippingProfile('another-seller',['79720'],25000)).toBeUndefined();
});
const policy=()=>({fulfillmentPolicyId:id,marketplaceId:'EBAY_DE',name:'3 Sobri 200€ ohne Speed Pack',handlingTime:{unit:'DAY',value:1},shippingOptions:[{shippingServices:[{shippingServiceCode:'DE_DHLPaket'}]}]});
it('validates the existing German policy and caches it only within the operation',async()=>{
 fetch.mockResolvedValue({ok:true,json:async()=>policy()});const resolve=sunglassesShippingPolicy('token','ayeayeberlin');
 expect(await resolve(['79720'],20000)).toMatchObject({id,handlingDays:'1'});
 await resolve(['45246'],25000);expect(fetch).toHaveBeenCalledOnce();
});
it.each(['speedpak','wrong-id','wrong-market'])('rejects an unsafe profile (%s)',async(reason)=>{
 const p=policy();if(reason==='speedpak')p.shippingOptions[0].shippingServices[0].shippingServiceCode='DE_speedpakInternationalStandardExport';
 if(reason==='wrong-id')p.fulfillmentPolicyId='999';if(reason==='wrong-market')p.marketplaceId='EBAY_US';
 fetch.mockResolvedValue({ok:true,json:async()=>p});await expect(sunglassesShippingPolicy('token','ayeayeberlin')(['79720'],25000)).rejects.toThrow();
});
it('does not contact eBay when the discounted listing price is below the threshold',async()=>{
 expect(await sunglassesShippingPolicy('token','ayeayeberlin')(['79720'],19270)).toBeUndefined();expect(fetch).not.toHaveBeenCalled();
});
