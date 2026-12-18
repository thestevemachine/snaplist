import type { ItemGroup } from "./types";
import { withPublicationIdentity } from "./publication-identity";
export const canRegroup = (group:ItemGroup) => group.status!=="writing" && !["posted","posting"].includes(group.postStatus??"") && !group.publicationAttemptSku && !(group.cloudBatchId && !group.listing && group.status!=="error");
export function splitDraftGroup(groups:ItemGroup[],id:string,after:number,newId:string) {
 const group=groups.find(g=>g.id===id);
 if(!group || !canRegroup(group) || !Number.isInteger(after) || after<0 || after>=group.photoIds.length-1 || groups.some(g=>g.id===newId))return groups;
 const first=withPublicationIdentity({id:group.id,name:group.name,sku:group.sku,photoIds:group.photoIds.slice(0,after+1),status:"idle",shipping:group.shipping,usage:group.usage});
 const second=withPublicationIdentity({id:newId,name:`${group.name} · Teil 2`,sku:"",photoIds:group.photoIds.slice(after+1),status:"idle",shipping:group.shipping});
 return groups.flatMap(g=>g.id===id?[first,second]:[g]);
}

export function partitionUnassigned(ids:string[],cuts:ReadonlySet<string>):string[][] {
  const parts:string[][]=[];let current:string[]=[];
  for(const id of ids){current.push(id);if(cuts.has(id)){parts.push(current);current=[];}}
  if(current.length)parts.push(current);
  return parts;
}
// Confirm an exact partition, never duplicate already assigned photos or silently
// lose photos when the browser state changes while the seller is reviewing.
export function confirmUnassigned(groups:ItemGroup[],orphans:string[],parts:string[][],newId:()=>string) {
  const ids=parts.flat(),assigned=new Set(groups.flatMap(g=>g.photoIds));
  if(!orphans.length || !parts.length || parts.some(part=>!part.length) || ids.length!==orphans.length ||
    new Set(ids).size!==ids.length || ids.some((id,index)=>id!==orphans[index] || assigned.has(id)))
    throw Error("Die Fotozuordnung hat sich geändert. Bitte die offenen Fotos erneut prüfen.");
  const reserved=new Set(groups.map(g=>g.id));
  const created=parts.map((photoIds,index)=>{
    const id=newId();if(!id || reserved.has(id))throw Error("Neue Artikelkennung nicht verfügbar. Bitte erneut bestätigen.");reserved.add(id);
    return withPublicationIdentity({id,sku:"",name:`Brille ${groups.length+index+1}`,photoIds:[...photoIds],status:"idle"});
  });
  return {groups:[...groups,...created],orphanIds:[] as string[],created};
}
