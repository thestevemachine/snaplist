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
