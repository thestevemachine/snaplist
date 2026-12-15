import {test,expect} from '@playwright/test';
test('Re-Lister tab, global selection and decimal-discount preview',async({page})=>{
 const items=Array.from({length:205},(_,i)=>({id:String(100000000000+i),seller:'SIMULATION',site:'Germany',title:`Brille ${i}`,sku:`SKU-${i}`,started:new Date(2020,0,i+1).toISOString(),priceCents:4999,currency:'EUR',quantity:1,sold:0,type:'FixedPriceItem',active:true,variations:false,management:'trading',offers:'clear',promotion:'clear',views:null,firstSeen:'2026-11-03',predecessors:[]}));
 let posted:any;
 await page.route('**/api/relister',async route=>{if(route.request().method()==='GET')return route.fulfill({json:{ok:true,catalog:{seller:'SIMULATION',listings:items,synced_at:'2026-11-03T12:00:00Z'},jobs:[],sync:{document:{selectionVersion:'newest-germany-active-100-v2'}}}});posted=route.request().postDataJSON();return route.fulfill({json:{ok:true,job:{id:'fixture',mode:'simulation',previewDigest:'fixture',rows:posted.ids.map((id:string)=>({id,listing:items.find(i=>i.id===id),originalCents:4999,percent:posted.percent,targetCents:4824}))}}})});
 await page.goto('/relister');await expect(page.getByRole('heading',{name:'Re-Lister',exact:true})).toBeVisible();
 for(const count of [25,50,75,100]){await page.getByRole('button',{name:`${count} auswählen`,exact:true}).click();await expect(page.getByText(`${count} Angebote ausgewählt.`,{exact:true})).toBeVisible();}
 await expect(page.getByRole('row').filter({hasText:'Brille 204'})).toBeVisible();
 await page.getByRole('button',{name:'100 auswählen',exact:true}).click();await expect(page.getByText('100 Angebote ausgewählt.')).toBeVisible();
 await page.getByLabel('Eigener Prozentwert').fill('3,5');await page.getByRole('button',{name:'Simulation vorbereiten'}).click();
 await expect(page.getByRole('heading',{name:'Unveränderliche Rabattvorschau – Simulation'})).toBeVisible();expect(posted.ids).toHaveLength(100);expect(posted.ids[0]).toBe(items[204].id);expect(posted.ids[99]).toBe(items[105].id);expect(posted.percent).toBe('3,5');
 await expect(page.getByRole('button',{name:'Geprüften Probelauf ausdrücklich bestätigen'})).toBeVisible();
});
