import type { ItemGroup, Photo } from "./types";
import { loadPhoto } from "./draft-store";
import { listingsToCsv, listingsToJson } from "./export";
import { zipFiles, type ZipFile } from "./zip-download";
const clean = (value:string) => value.replace(/[^\p{L}\p{N}._ -]/gu,"_").replace(/^\.+/,"").trim().slice(0,70) || "Artikel";
function imageBlob(photo:Photo):Blob|undefined {
  if(photo.original?.size)return photo.original;
  const data=photo.uploadData || photo.data || (photo.previewUrl.startsWith("data:image/") ? photo.previewUrl.split(",")[1] : "");
  if(!data)return;
  const type=photo.uploadData ? "image/jpeg" : photo.mediaType;
  const raw=atob(data),bytes=new Uint8Array(raw.length);
  for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
  return new Blob([bytes],{type});
}
function extension(blob:Blob,photo:Photo) {
  const file=blob as File;
  const named=typeof file.name==="string" ? file.name.match(/\.(jpe?g|png|heic|heif|webp|avif|gif|tiff?)$/i)?.[1]?.toLowerCase() : undefined;
  if(named)return named;
  return ({"image/jpeg":"jpg","image/png":"png","image/heic":"heic","image/heif":"heif","image/webp":"webp","image/avif":"avif","image/gif":"gif","image/tiff":"tiff"} as Record<string,string>)[blob.type || photo.mediaType] || "jpg";
}
export async function batchDownload(groups:ItemGroup[],photos:Photo[],read=loadPhoto,progress?:(done:number,total:number)=>void) {
  const all=new Map(photos.map(photo=>[photo.id,photo]));
  for(const group of groups)for(const id of group.photoIds)if(!all.has(id))all.set(id,undefined as unknown as Photo);
  const folders=new Map<string,string>();
  groups.forEach((group,index)=>group.photoIds.forEach((id,photoIndex)=>{
    if(!folders.has(id))folders.set(id,`${String(index+1).padStart(3,"0")}-${clean(group.sku || group.name)}/${String(photoIndex+1).padStart(3,"0")}`);
  }));
  const files:ZipFile[]=[],missing:string[]=[];let count=0,processed=0;
  for(const [id,light] of all){
    try {
      let stored:Photo|undefined;try{stored=await read(id);}catch{/* keep every locally available fallback */}
      const photo=stored ? {...light,...stored} : light;
      if(!photo)throw Error("Foto fehlt");
      const blob=imageBlob(photo);if(!blob?.size)throw Error("Foto fehlt");
      const name=folders.get(id) || `Weitere-Fotos/${String(processed+1).padStart(3,"0")}`;
      files.push({name:`${name}.${extension(blob,photo)}`,blob});count++;
    } catch { missing.push(id); }
    processed++; progress?.(processed,all.size);
  }
  if(!count)throw Error("Keine Bilddateien verfügbar. Bitte den Tab offen lassen und die Fotos prüfen.");
  files.push({name:"ebay-listings.json",blob:new Blob([listingsToJson(groups)],{type:"application/json"})},
    {name:"ebay-listings.csv",blob:new Blob(["\ufeff"+listingsToCsv(groups)],{type:"text/csv;charset=utf-8"})});
  if(missing.length)files.push({name:"Fehlende-Fotos.txt",blob:new Blob(["Diese Fotos waren auf diesem Gerät nicht mehr lesbar:\n"+missing.join("\n")])});
  return {blob:await zipFiles(files),count,missing};
}
