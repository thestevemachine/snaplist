import {list,xml} from '../ebay/trading';
type Data=Record<string,any>;
export type AuditCall=(name:'GetUser'|'GetSellerList'|'GetItem'|'GetMyMessages',body:string)=>Promise<Data>;
export function removalOrigin(text:string):'rights-holder'|'ebay-automated'|'unknown' {
 if(/(?:auf (?:verlangen|antrag|hinweis|grund (?:einer )?(?:meldung|beschwerde))|(?:meldung|beschwerde).{0,70}(?:von|durch)).{0,100}(?:rechteinhaber|rights owner)|rechteinhaber.{0,100}(?:gemeldet|beschwerde eingereicht|entfernung verlangt)|rights (?:owner|holder).{0,100}(?:reported|requested)|at the request of.{0,60}rights/i.test(text))return 'rights-holder';
 if(/(?:automatisiert|automatisch|automated).{0,100}(?:erkannt|festgestellt|entscheidung|detected|decision)|(?:entscheidung|decision).{0,100}(?:automatisiert|automated)/i.test(text))return 'ebay-automated';
 return 'unknown';
}
export async function auditSkus(skus:string[],expectedSeller:string,call:AuditCall,now=new Date()) {
 if(skus.length<1||skus.length>5||skus.some(s=>!/^\d{1,5}-\d{1,8}$/.test(s)))throw Error('Eine bis fünf gültige SKUs angeben.');
 const user=await call('GetUser','');const seller=String(user.User?.UserID??'');
 if(seller.toLowerCase()!==expectedSeller.toLowerCase())throw Error('Verkäuferkonto stimmt nicht überein.');
 const found=new Map<string,Data>();const warnings:string[]=[];
 const start=new Date(+now-89*86400000).toISOString(),end=new Date(+now+30*86400000).toISOString();
 for(const admin of [false,true])for(let page=1;page<=3;page++){
  const r=await call('GetSellerList',`<EndTimeFrom>${start}</EndTimeFrom><EndTimeTo>${end}</EndTimeTo><SKUArray>${skus.map(s=>`<SKU>${xml(s)}</SKU>`).join('')}</SKUArray><AdminEndedItemsOnly>${admin}</AdminEndedItemsOnly><GranularityLevel>Coarse</GranularityLevel><Pagination><EntriesPerPage>100</EntriesPerPage><PageNumber>${page}</PageNumber></Pagination>`);
  for(const item of list<Data>(r.ItemArray?.Item))if(skus.includes(String(item.SKU??''))){const old=found.get(String(item.ItemID));found.set(String(item.ItemID),{...item,adminEnded:admin||old?.adminEnded===true});}
  const pages=Number(r.PaginationResult?.TotalNumberOfPages??1);if(!Number.isSafeInteger(pages)||pages<0)throw Error('Unvollständige eBay-Angebotsliste.');
  if(page>=pages)break;if(page===3)warnings.push('Angebotsliste nicht vollständig: weitere Seiten vorhanden.');
 }
 const items:Data[]=[];
 for(const [id,summary]of found){let item:Data=summary;try{item=(await call('GetItem',`<ItemID>${xml(id)}</ItemID><DetailLevel>ReturnAll</DetailLevel><IncludeItemSpecifics>true</IncludeItemSpecifics>`)).Item??summary;}catch{warnings.push(`Details für ${id} nicht abrufbar.`);}
  if(item.Seller?.UserID&&String(item.Seller.UserID).toLowerCase()!==seller.toLowerCase())throw Error('Verkäuferkonto stimmt nicht überein.');
  if(!skus.includes(String(item.SKU??summary.SKU)))throw Error('SKU stimmt nicht überein.');
  items.push({id,sku:item.SKU??summary.SKU,title:item.Title,status:item.SellingStatus?.ListingStatus,site:item.Site,adminEnded:summary.adminEnded,ended:item.ListingDetails?.EndTime,price:item.SellingStatus?.CurrentPrice,currency:item.Currency,pictures:list(item.PictureDetails?.PictureURL),description:item.Description,aspects:item.ItemSpecifics});
 }
 const notices:Data[]=[];let relevantCount=0;
 try{
  const r=await call('GetMyMessages',`<DetailLevel>ReturnHeaders</DetailLevel><StartTime>${new Date(+now-60*86400000).toISOString()}</StartTime><EndTime>${now.toISOString()}</EndTime>`);
  const headers=list<Data>(r.Messages?.Message).filter(m=>items.some(i=>i.id===String(m.ItemID))||/marken|rechte|vero|entfern|verstoß|verletzt|MC0|MC1|intellectual|removed|restriction|eingeschränkt/i.test(String(m.Subject??'')));
  relevantCount=headers.length;if(headers.length>150)warnings.push('Nur die 150 neuesten passenden Nachrichten wurden geprüft.');
  const selected=headers.sort((a,b)=>String(b.ReceiveDate??'').localeCompare(String(a.ReceiveDate??''))).slice(0,150);
  for(let offset=0;offset<selected.length;offset+=10){const r=await call('GetMyMessages','<DetailLevel>ReturnMessages</DetailLevel><MessageIDs>'+selected.slice(offset,offset+10).map(m=>`<MessageID>${xml(m.MessageID)}</MessageID>`).join('')+'</MessageIDs>');
   for(const m of list<Data>(r.Messages?.Message)){
    const text=String(m.Text??m.Content??'').replace(/<[^>]+>/g,' ').replace(/\s+/g,' ');
    const matched=items.filter(i=>i.id===String(m.ItemID)||new RegExp(`(^|[^0-9])${i.id}([^0-9]|$)`).test(text));
    const matchedSkus=skus.filter(s=>new RegExp(`(^|[^0-9])${s}([^0-9]|$)`).test(text));
    const modelMatches=items.filter(i=>{
      const models=list<Data>(i.aspects?.NameValueList).filter(a=>/^(Model|Modell)$/.test(String(a.Name))).flatMap(a=>list<string>(a.Value));
      const codes=String(i.title??'').match(/\b\d{4,5}\b/g)??[];
      return [...models,...codes].some(term=>String(term).length>=4&&text.toLowerCase().includes(String(term).toLowerCase()));
    });
    if(matched.length||matchedSkus.length||modelMatches.length)notices.push({id:m.MessageID,subject:m.Subject,sender:m.Sender,date:m.ReceiveDate,itemId:m.ItemID,match:matched.length||matchedSkus.length?'item-id-or-sku':'model-text-candidate',skus:[...new Set([...matched.map(i=>i.sku),...matchedSkus,...modelMatches.map(i=>i.sku)])],origin:removalOrigin(text),text:text.slice(0,24000)});
   }
  }
 }catch{warnings.push('eBay-Nachrichten konnten nicht vollständig abgerufen werden. Der Meldeursprung ist ohne passende Nachricht nicht bestätigt.');}
 return {seller,checkedAt:now.toISOString(),searchPeriod:{endFrom:start,endTo:end,messageDays:60},items,notices,relevantMessageCount:relevantCount,missing:skus.filter(s=>!items.some(i=>i.sku===s)),warnings};
}
