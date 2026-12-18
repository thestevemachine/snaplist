import {boundedFetch} from '../network';
import {EBAY_ACC_BASE} from './config';

// Explicit seller instruction: use this existing profile from EUR 200 onward.
export const SUNGLASSES_SHIPPING_PROFILE='257833640025';
export const SUNGLASSES_SHIPPING_NAME='3 Sobri 200€ ohne Speed Pack';
export function sunglassesShippingProfile(seller:string,categories:(string|undefined)[],priceCents:number){
 return seller.trim().toLowerCase()==='ayeayeberlin' && Number.isSafeInteger(priceCents) && priceCents>=20000 &&
  categories.some(id=>id==='79720'||id==='45246') ? SUNGLASSES_SHIPPING_PROFILE : undefined;
}
export function sunglassesShippingPolicy(token:string,seller:string){
 let checked:Promise<{id:string;name:string;handlingDays:string}>|undefined;
 return async(categories:(string|undefined)[],priceCents:number)=>{
  const id=sunglassesShippingProfile(seller,categories,priceCents);if(!id)return undefined;
  return checked??=(async()=>{
   const response=await boundedFetch(`${EBAY_ACC_BASE}/fulfillment_policy/${id}`,{cache:'no-store',redirect:'error',headers:{Authorization:`Bearer ${token}`,Accept:'application/json'}});
   if(!response.ok)throw Error('Das Versandprofil für Sonnenbrillen ab 200 € konnte nicht geprüft werden.');
   const policy=await response.json();
   if(String(policy.fulfillmentPolicyId)!==id||policy.marketplaceId!=='EBAY_DE')throw Error('Versandprofil für Sonnenbrillen gehört nicht zum deutschen Verkäuferkonto.');
   const services=(policy.shippingOptions??[]).flatMap((option:any)=>option.shippingServices??[]);
   if(!services.length||services.some((s:any)=>/speed\s*pak/i.test(`${s.shippingServiceCode??''} ${s.shippingCarrierCode??''}`)))throw Error('Das freigegebene Versandprofil enthält SpeedPAK oder keine Versandoptionen. Original bleibt erhalten.');
   if(policy.handlingTime?.unit!=='DAY'||!/^\d+$/.test(String(policy.handlingTime.value)))throw Error('Bearbeitungszeit des Versandprofils ist nicht eindeutig.');
   return {id,name:String(policy.name??SUNGLASSES_SHIPPING_NAME),handlingDays:String(policy.handlingTime.value)};
  })();
 };
}
