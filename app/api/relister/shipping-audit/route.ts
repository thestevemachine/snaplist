import {sunglassesShippingPolicy} from "@/lib/ebay/sunglasses-shipping";
import {NextRequest,NextResponse} from 'next/server';
import {withAccount} from '@/lib/accounts/server';
import {currentAccount} from '@/lib/accounts/context';
import {getJob} from '@/lib/relister/store';
import {sellerAccessToken} from '@/lib/ebay/session';
import {tradingCall,assertTradingSuccess,list} from '@/lib/ebay/trading';
import {payloadXml} from '@/lib/relister/trading-adapter';
import {boundedFetch,withDeadline} from '@/lib/network';
import {EBAY_ACC_BASE} from '@/lib/ebay/config';
export const maxDuration=240;
// Owner-only diagnosis: VerifyAdd never publishes, ends or edits an offer.
export const GET=withAccount(async(req:NextRequest)=>{
 const account=currentAccount()!;
 if(!account.owner)return NextResponse.json({ok:false},{status:403});
 const job=await getJob(account.id,req.nextUrl.searchParams.get('job')??'');
 const row=job.rows.find(r=>r.id===req.nextUrl.searchParams.get('row'));
 if(!row?.outgoing||!row.backup||job.seller==='SIMULATION')return NextResponse.json({ok:false},{status:400});
 const encoder=new TextEncoder();
 const stream=new ReadableStream({async start(controller){
  controller.enqueue(encoder.encode('{"result":'));
  try {const result=await withDeadline(200000,async()=>{
   const token=await sellerAccessToken(undefined);if(!token)throw Error('eBay-Zugang fehlt.');
   const user=await tradingCall(token,'GetUser','');assertTradingSuccess(user);
   if(String(user.User?.UserID).trim().toLowerCase()!==job.seller.toLowerCase())throw Error('Kontokonflikt.');
   const profileId=row.outgoing!.SellerProfiles.SellerShippingProfile.ShippingProfileID;
   const response=await boundedFetch(`${EBAY_ACC_BASE}/fulfillment_policy/${encodeURIComponent(profileId)}`,{cache:'no-store',headers:{Authorization:`Bearer ${token}`,Accept:'application/json'}});
   const policy=response.ok?await response.json():{status:response.status};
   const checks=[];
   const payloads:[string,any][]=[...new Set([row.targetCents,19999,20000,20001])].map(cents=>['price-'+cents,{...structuredClone(row.outgoing!),StartPrice:(cents/100).toFixed(2)}]);
   const explicit:any=structuredClone(row.outgoing!);delete explicit.SellerProfiles.SellerShippingProfile;
   const snapshot:any=row.backup!.settingsSnapshot?.ShippingDetails;
   const service=(s:any)=>Object.fromEntries(['ShippingService','ShippingServiceCost','ShippingServiceAdditionalCost','ShippingServicePriority','ShipToLocation','FreeShipping'].filter(k=>s[k]!==undefined).map(k=>[k,s[k]]));
   explicit.ShippingDetails={ShippingType:snapshot?.ShippingType??'Flat',ShippingServiceOptions:list(snapshot?.ShippingServiceOptions).map(service),InternationalShippingServiceOption:list(snapshot?.InternationalShippingServiceOption).map(service),ExcludeShipToLocation:snapshot?.ExcludeShipToLocation??[]};
   payloads.push(['same-price-explicit-shipping',explicit]);
   const automaticProfile=await sunglassesShippingPolicy(token,job.seller)([row.outgoing!.PrimaryCategory.CategoryID,row.outgoing!.SecondaryCategory?.CategoryID],row.targetCents);
   if(automaticProfile){const automatic=structuredClone(row.outgoing!);automatic.SellerProfiles.SellerShippingProfile={ShippingProfileID:automaticProfile.id};automatic.DispatchTimeMax=automaticProfile.handlingDays;payloads.push(['automatic-shipping-rule',automatic]);}
   for(const [name,payload]of payloads){const result:any=await tradingCall(token,'VerifyAddFixedPriceItem',payloadXml(payload));checks.push({name,price:payload.StartPrice,ack:result.Ack,errors:result.Errors??[]});}
   return {ok:true,sku:row.listing.sku,profileId,automaticProfile,policy:{id:policy.fulfillmentPolicyId,name:policy.name,marketplace:policy.marketplaceId,handlingTime:policy.handlingTime,shippingOptions:policy.shippingOptions,status:policy.status},checks};
  });controller.enqueue(encoder.encode(JSON.stringify(result)));}
  catch{controller.enqueue(encoder.encode(JSON.stringify({ok:false,error:'Versanddiagnose derzeit nicht vollständig möglich.'})));}
  finally{controller.enqueue(encoder.encode('}'));controller.close();}
 }});
 return new NextResponse(stream,{headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'private, no-store','X-Accel-Buffering':'no'}});
});
