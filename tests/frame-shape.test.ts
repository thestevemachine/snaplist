import {expect,it} from "vitest";
import {basicFrameShape,frameShapeEvidence} from "../lib/frame-shape";
import {germanAspects,germanGlassesTitle} from "../lib/glasses-rules";
import type {AspectMeta} from "../lib/ebay/taxonomy";
import type {ListingResult} from "../lib/types";
const meta=(values:string[]=[])=>[{name:"Form",values,mode:values.length?"SELECTION_ONLY":"FREE_TEXT",cardinality:"SINGLE",required:false,usage:"OPTIONAL"}] as AspectMeta[];
const listing=(specifics:Record<string,string>)=>({title:"Brille",description:"",item_type:"Brille",item_specifics:specifics}) as ListingResult;
it.each([['Rechteckig','Eckig'],['Rechteckig mit abgerundeten Ecken','Eckig'],['Square','Eckig'],['Hexagonal','Eckig'],['rund','Rund'],['Round','Rund'],['Oval','Oval']])('uses a coarse shape for %s', (value,expected)=>expect(basicFrameShape(value)).toBe(expected));
it.each(['Geometrisch','geometric','unbekannt','Cat-Eye','Pilot'])('does not invent a coarse outline from %s',value=>expect(basicFrameShape(value)).toBeUndefined());
it('prioritizes the actual lens outline and transfers its photo evidence',()=>{
 const l=listing({Form:'Rechteckig',Glasform:'Rund'});l.evidence={Glasform:[2],Form:[1]};
 expect(frameShapeEvidence(l)?.basic).toBe('Rund');
 const aspects={Form:['Rechteckig']};germanAspects(l,aspects,meta(['Eckig','Rund','Oval','Geometrisch']));
 expect(aspects.Form).toEqual(['Rund']);expect(l.evidence.Form).toEqual([2]);
});
it('prefers Eckig when the category supports it and otherwise retains the correct allowed rectangle',()=>{
 for(const values of [['Eckig','Rechteckig','Geometrisch'],['Rechteckig','Geometrisch']]){
  const aspects={Form:['Rechteckig']};germanAspects(listing({Form:'Rechteckig'}),aspects,meta(values));
  expect(aspects.Form).toEqual([values[0]]);
 }
 const aspects={Form:[] as string[]};germanAspects(listing({Form:''}),aspects,meta());expect(aspects.Form).toEqual([]);
});
it('uses the coarse shape in the title without geometric filler or invented corners',()=>{
 const title=germanGlassesTitle(listing({Form:'Geometrisch',Glasform:'Rechteckig'}),meta());expect(title).toContain('Eckig');expect(title).not.toMatch(/geometr/i);
 const unknown=germanGlassesTitle({...listing({Form:'Geometrisch'}),seo_keywords:['Geometrisch']},meta());expect(unknown).not.toMatch(/geometr|eckig/i);
 expect(germanGlassesTitle(listing({Form:'Oval'}),meta())).not.toContain('Pilot');
});
