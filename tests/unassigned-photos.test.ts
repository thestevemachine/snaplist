import {expect,it} from "vitest";
import {confirmUnassigned,partitionUnassigned} from "../lib/regroup";
import type {ItemGroup} from "../lib/types";
const existing={id:"existing",sku:"65-23629",name:"Unchanged",photoIds:["kept"],status:"done",listing:{title:"Manual title",description:"Manual description"}} as ItemGroup;
it('confirms all unclear photos as one article without changing existing drafts',()=>{
 const ids=['a','b','c'];const result=confirmUnassigned([existing],ids,partitionUnassigned(ids,new Set()),()=>"new");
 expect(result.orphanIds).toEqual([]);expect(result.created).toHaveLength(1);expect(result.created[0].photoIds).toEqual(ids);
 expect(result.created[0].status).toBe('idle');expect(result.groups[0]).toBe(existing);expect(ids).toEqual(['a','b','c']);
});
it('splits an unclear sequence at each chosen boundary, preserving order and every photo',()=>{
 const ids=['a','b','c','d','e'];const parts=partitionUnassigned(ids,new Set(['b','d']));
 expect(parts).toEqual([['a','b'],['c','d'],['e']]);let n=0;
 const result=confirmUnassigned([existing],ids,parts,()=>`new-${++n}`);
 expect(result.created.flatMap(g=>g.photoIds)).toEqual(ids);expect(result.created.map(g=>g.publicationId)).toEqual(['draft:new-1','draft:new-2','draft:new-3']);
});
it.each([[['a']],[['a','a','b']],[['b','a']],[[],['a','b']]])('rejects incomplete, repeated, changed or empty partitions: %j',parts=>{
 expect(()=>confirmUnassigned([existing],['a','b'],parts as string[][],()=>"new")).toThrow('Fotozuordnung');
});
it('rejects photos already assigned to an article and duplicate new identifiers',()=>{
 expect(()=>confirmUnassigned([existing],['kept'],[['kept']],()=>"new")).toThrow();
 expect(()=>confirmUnassigned([existing],['a','b'],[['a'],['b']],()=>"existing")).toThrow('Artikelkennung');
});
