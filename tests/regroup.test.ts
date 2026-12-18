import { expect,it } from "vitest";
import { splitDraftGroup } from "../lib/regroup";
import type { ItemGroup } from "../lib/types";
const first={id:"one",sku:"65-23629",name:"Brille",status:"done",photoIds:["a","b","c","d"],listing:{title:"Old",description:"Manual"},shipping:{fulfillmentPolicyId:"s"},imageUrls:["old-url"],preparation:{signature:"old"},cameraDraft:"done"} as unknown as ItemGroup;
const other={...first,id:"other",sku:"65-23630",photoIds:["e"]};
it("splits only the changed draft, preserves every photo and unrelated manual edits",()=>{
 const result=splitDraftGroup([first,other],first.id,1,"new");
 expect(result.map(g=>g.photoIds)).toEqual([["a","b"],["c","d"],["e"]]);
 expect(result[0]).toMatchObject({id:"one",sku:first.sku,status:"idle",shipping:first.shipping});
 expect(result[1]).toMatchObject({id:"new",sku:"",status:"idle",shipping:first.shipping});
 expect(result[2]).toBe(other);expect(result[2].listing?.description).toBe("Manual");
 for(const row of result.slice(0,2)){expect(row.listing).toBeUndefined();expect(row.imageUrls).toBeUndefined();expect(row.preparation).toBeUndefined();expect(row.cameraDraft).toBeUndefined();}
 expect(first.photoIds).toHaveLength(4);expect(first.listing?.title).toBe("Old");
});
it.each([{postStatus:"posted"},{postStatus:"posting"},{publicationAttemptSku:"65-23629"},{status:"writing"}])("never regroups published, ambiguous or running work: %j",patch=>{
 const rows=[{...first,...patch} as ItemGroup,other];expect(splitDraftGroup(rows,first.id,1,"new")).toBe(rows);
});
it.each([-1,3,4,0.5])("rejects invalid split positions: %s",after=>{const rows=[first];expect(splitDraftGroup(rows,first.id,after,"new")).toBe(rows);});
