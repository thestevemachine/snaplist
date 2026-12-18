import {test,expect,Page} from "@playwright/test";
const data="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=";
async function saved(page:Page){await expect(page.locator('.workspace-save-status')).toHaveText('Auf diesem Gerät gespeichert');}
async function seed(page:Page){
 await page.route('**/api/**',route=>{
  const path=new URL(route.request().url()).pathname;
  if(path==='/api/ebay/status')return route.fulfill({json:{connected:true}});
  if(path==='/api/ebay/options')return route.fulfill({json:{ok:true,options:{sellerKey:'fixture',sellerName:'Fixture',fulfillment:[{id:'s',name:'DHL'}],payment:[],returns:[],locations:[]}}});
  if(path==='/api/ebay/prepare')return route.fulfill({json:{ok:true,listing:route.request().postDataJSON().listing,preparation:{categoryId:'123',aspects:[],conditions:[],signature:'test',expiresAt:Date.now()+3600000}}});
  if(path==='/api/analyze')return route.fulfill({json:{ok:true,listing:{title:'Neu analysiert',description:'New',eyewear_kind:'not_eyewear',suggested_price:50,item_specifics:{}}}});
  return route.fulfill({json:{ok:true,enabled:false,sortModels:[],analysisModels:[]}});
 });
 await page.goto('/');await saved(page);
 await page.evaluate(async(data)=>{
  const picture='data:image/png;base64,'+data;
  const photos=['p1','p2','p3','p4','p5'].map(id=>({id,mediaType:'image/png',previewUrl:picture,data}));
  const groups=[{id:'g1',sku:'65-23629',name:'Mixed article',photoIds:['p1','p2','p3','p4'],status:'done',listing:{title:'Test article',description:'Manual description',eyewear_kind:'not_eyewear',suggested_price:50,item_specifics:{}}},{id:'g2',sku:'65-23630',name:'Unchanged',photoIds:['p5'],status:'done',listing:{title:'Untouched article',description:'Do not overwrite',eyewear_kind:'not_eyewear',suggested_price:60,item_specifics:{}}}];
  const db=await new Promise<IDBDatabase>(resolve=>{const r=indexedDB.open('listing-writer-drafts',3);r.onsuccess=()=>resolve(r.result)});
  const tx=db.transaction(['workspace','photos','assets'],'readwrite');
  for(const photo of photos){tx.objectStore('photos').put(photo,photo.id);tx.objectStore('assets').put({original:new Blob([Uint8Array.from(atob(data),c=>c.charCodeAt(0))],{type:'image/png'})},photo.id);}
  tx.objectStore('workspace').put({version:1,photos,groups,orphanIds:[],binPrefix:'',skuStart:0,step:'listings',updatedAt:Date.now()},'current');
  await new Promise<void>(resolve=>tx.oncomplete=()=>{db.close();resolve()});
 },data);
 await page.reload();await saved(page);await expect(page.locator('.listing-card')).toHaveCount(2);
}
test('downloads a ZIP of every photo rather than only JSON',async({page})=>{
 await seed(page);
 const waiting=page.waitForEvent('download');await page.getByRole('button',{name:/Nur Fotos speichern/}).click();
 const download=await waiting;expect(download.suggestedFilename()).toBe('snaplist-fotos.zip');
 await expect(page.getByRole('status').filter({hasText:'5 Fotos als ZIP'})).toBeVisible();
});
test('keeps focus and screen position stable while editing and saving',async({page})=>{
 await seed(page);await page.locator('.card-details-toggle').first().click();
 const field=page.getByLabel('Beschreibung',{exact:true}).first();await field.click();
  const top=(await field.boundingBox())!.y;
 await field.pressSequentially(' edited several times');await saved(page);
 await expect(field).toBeFocused();expect(Math.abs((await field.boundingBox())!.y-top)).toBeLessThan(3);
 if(test.info().project.name==='iphone-mobile')expect(await field.evaluate(e=>parseFloat(getComputedStyle(e).fontSize))).toBeGreaterThanOrEqual(16);
});
test('returns to photos, splits the mixed item and retains every other draft',async({page})=>{
 await seed(page);
 await page.getByRole('button',{name:/Fotos zuordnen \/ Brillen trennen/}).first().click();
 await expect(page.locator('.board-item')).toHaveCount(2);
 await page.getByRole('button',{name:'Danach trennen',exact:true}).nth(1).click();
 await expect(page.locator('.board-item')).toHaveCount(3);
 await expect(page.getByRole('button',{name:'2 fehlende Entwürfe erstellen'})).toBeVisible();
 await page.getByRole('button',{name:'Zurück zu den Entwürfen',exact:true}).click();await saved(page);
 await expect(page.locator('.listing-card')).toHaveCount(3);
 const result=await page.evaluate(async()=>{
  const db=await new Promise<IDBDatabase>(resolve=>{const r=indexedDB.open('listing-writer-drafts');r.onsuccess=()=>resolve(r.result)});
  const r=db.transaction('workspace').objectStore('workspace').get('current');
  return await new Promise<any>(resolve=>r.onsuccess=()=>{db.close();resolve({photos:r.result.photos.length,rows:r.result.groups.map((g:any)=>({id:g.id,status:g.status,ids:g.photoIds,description:g.listing?.description}))})});
 });
 expect(result.photos).toBe(5);expect(result.rows.slice(0,2).map((g:any)=>g.ids.length)).toEqual([2,2]);expect(result.rows[2].description).toBe('Do not overwrite');
});

test('creates only the two replacement drafts after splitting',async({page})=>{
 await seed(page);
 const analyses:number[]=[];
 page.on('request',request=>{if(new URL(request.url()).pathname==='/api/analyze')analyses.push(request.postDataJSON().images.length)});
 page.on('dialog',dialog=>dialog.accept());
 await page.getByRole('button',{name:/Fotos zuordnen \/ Brillen trennen/}).first().click();
 await page.getByRole('button',{name:'Danach trennen',exact:true}).nth(1).click();
 await page.getByRole('button',{name:'2 fehlende Entwürfe erstellen'}).click();
 await expect(page.locator('.listing-card.status-done')).toHaveCount(3);
 expect(analyses).toEqual([2,2]);
 await page.locator('.card-details-toggle').last().click();
 await expect(page.getByLabel('Beschreibung',{exact:true}).last()).toHaveValue('Do not overwrite');
});

async function seedUnassigned(page:Page){
 await seed(page);
 await page.evaluate(async()=>{
  const db=await new Promise<IDBDatabase>(resolve=>{const r=indexedDB.open('listing-writer-drafts');r.onsuccess=()=>resolve(r.result)});
  const tx=db.transaction('workspace','readwrite'),store=tx.objectStore('workspace'),r=store.get('current');
  r.onsuccess=()=>{const draft=r.result;draft.groups=draft.groups.filter((g:any)=>g.id==='g2');draft.orphanIds=['p1','p2','p3','p4'];draft.step='review';store.put(draft,'current')};
  await new Promise<void>(resolve=>tx.oncomplete=()=>{db.close();resolve()});
 });
 await page.reload();await saved(page);
}
test('confirms all unclear photos as one unit and persists the assignment',async({page})=>{
 await seedUnassigned(page);
 await expect(page.getByRole('button',{name:'Erst offene Fotozuordnung bestätigen'})).toBeDisabled();
 await page.getByRole('button',{name:'Diese Fotos gehören zu einer Brille – bestätigen'}).click();await saved(page);
 await expect(page.locator('.needs-review')).toHaveCount(0);
 await expect(page.getByRole('button',{name:'1 fehlende Entwürfe erstellen'})).toBeEnabled();
 await page.reload();await saved(page);await expect(page.locator('.board-item')).toHaveCount(2);await expect(page.locator('.needs-review')).toHaveCount(0);
});
test('splits unclear photos, confirms each unit, and creates exactly one draft per unit',async({page})=>{
 await seedUnassigned(page);const requests:number[]=[];
 page.on('request',request=>{if(new URL(request.url()).pathname==='/api/analyze')requests.push(request.postDataJSON().images.length)});
 await page.locator('.needs-review').getByRole('button',{name:'Danach trennen',exact:true}).nth(1).click();
 await expect(page.locator('.unassigned-unit')).toHaveCount(2);
 await page.getByRole('button',{name:'Zuordnung bestätigen (2 Brillen)'}).click();await saved(page);
 await page.getByRole('button',{name:'2 fehlende Entwürfe erstellen'}).click();await expect(page.locator('.listing-card.status-done')).toHaveCount(3);await saved(page);
 expect(requests).toEqual([2,2]);
 await page.locator('.card-details-toggle').first().click();await expect(page.getByLabel('Beschreibung',{exact:true}).first()).toHaveValue('Do not overwrite');
 const count=await page.evaluate(async()=>{
  const db=await new Promise<IDBDatabase>(resolve=>{const r=indexedDB.open('listing-writer-drafts');r.onsuccess=()=>resolve(r.result)});
  const r=db.transaction('workspace').objectStore('workspace').get('current');return await new Promise<any>(resolve=>r.onsuccess=()=>{db.close();resolve({photos:r.result.photos.length,orphans:r.result.orphanIds.length,ids:r.result.groups.flatMap((g:any)=>g.photoIds)})});
 });expect(count.photos).toBe(5);expect(count.orphans).toBe(0);expect(new Set(count.ids).size).toBe(5);
});

test('shares only actual image files from a fresh click for saving to Photos',async({page})=>{
 await page.addInitScript(()=>{
  Object.defineProperty(navigator,'canShare',{value:(data:ShareData)=>!!data.files?.every(file=>file.type.startsWith('image/'))});
  Object.defineProperty(navigator,'share',{value:async(data:ShareData)=>{
   (window as any).__sharedPhotos={active:navigator.userActivation.isActive,files:data.files?.map(file=>({name:file.name,type:file.type,size:file.size}))};
  }});
 });
 await seed(page);
 await page.getByRole('button',{name:/Nur Fotos speichern/}).click();
 const ready=page.getByRole('button',{name:'Fotos in Fotos speichern (5)',exact:true});
 await expect(ready).toBeVisible();
 expect(await page.evaluate(()=>(window as any).__sharedPhotos)).toBeUndefined();
 await ready.click();
 const shared=await page.evaluate(()=>(window as any).__sharedPhotos);
 expect(shared.active).toBe(true);expect(shared.files).toHaveLength(5);
 expect(shared.files.every((file:any)=>file.type==='image/png'&&file.size>0&&file.name.endsWith('.png'))).toBe(true);
 await expect(page.getByRole('status').filter({hasText:'Bilder sichern'})).toBeVisible();
});
