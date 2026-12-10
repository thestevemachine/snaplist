import {it,expect} from "vitest";
import {lensReference,calculationLensReference} from "@/lib/lens-reference";
import {calculateFrontMeasurement,recalculateStoredMeasurement} from "@/lib/front-measurements";
import {manualLensWidth} from "@/lib/manual-lens-width";
import {cvKey} from "@/lib/cv-measurement";
import {measurementSafetyPatch} from "@/lib/measurement-safety";
import type {ListingResult} from "@/lib/types";
const listing=():ListingResult=>({title:"Brille",description:"",eyewear:{fields:{lensWidth:{value:"59",source:"label"},bridgeWidth:{value:"16",source:"manual"}},warnings:[]}});
const lens=(left:number,right:number)=>({left:{x:left/1200,y:.4},right:{x:right/1200,y:.4},top:{x:(left+right)/2400,y:.2},bottom:{x:(left+right)/2400,y:.6}});
const observation=()=>({photoIndex:1,leftLens:lens(100,500),rightLens:lens(608.4746,1008.4746),outerLeft:{x:80/1200,y:.4},outerRight:{x:1028.4746/1200,y:.4},frontal:true,groovesVisible:true,complete:true,samePlane:true,confidence:95,note:""});
it("uses the displayed 59 mm as an explicitly uncertain scale without claiming print evidence",()=>{
 const l=listing();expect(lensReference(l)).toBeUndefined();
 expect(calculationLensReference(l)).toMatchObject({mm:59,source:"estimate"});
 l.frontMeasurement=calculateFrontMeasurement(observation(),[{width:1200,height:600}],l);
 expect(l.frontMeasurement).toMatchObject({status:"uncertain",referenceMm:59,referenceSource:"estimate",lensHeightMm:35,totalWidthMm:140});
 expect(l.frontMeasurement.referencePhotos).toEqual([]);
 expect(l.frontMeasurement.reasons.join(" ")).toContain("unbestätigte Referenz");
 expect(recalculateStoredMeasurement(l)).toMatchObject({referenceSource:"estimate",lensHeightMm:35,totalWidthMm:140});
 expect(measurementSafetyPatch(l)).toBeUndefined();
 expect(l.eyewear?.fields.templeLength).toBeUndefined();
});
it("a manual edit replaces the old persisted value and immediately rescales saved contours",()=>{
 const l=listing();l.frontMeasurement=calculateFrontMeasurement(observation(),[{width:1200,height:600}],l);
 l.manual_measurement_values={"Lens Width":"51",Glasbreite:"51"};l.manual_measurement_fields=["Glasbreite"];
 const patch=manualLensWidth(l,"59",[]);const updated={...l,...patch};
 expect(patch.manual_measurement_values?.Glasbreite).toBe("59");
 expect(lensReference(updated)).toMatchObject({mm:59,source:"manual"});
 expect(patch.frontMeasurement).toMatchObject({referenceMm:59,referenceSource:"manual",lensHeightMm:35,totalWidthMm:140});
});
it("explicit manual clearing never revives a prior automatic width",()=>{
 const l=listing();l.manual_measurement_values={Glasbreite:""};l.manual_measurement_fields=["Glasbreite"];
 expect(calculationLensReference(l)).toBeUndefined();
});
it("does not invent contours, temple length or dimensions without a valid width",()=>{
 for(const value of ["","200","Modell 59","0"]){const l=listing();l.eyewear!.fields.lensWidth!.value=value;expect(calculationLensReference(l)).toBeUndefined();}
 expect(recalculateStoredMeasurement(listing())).toBeUndefined();
});
it("does not trust stale cached estimates after the reference changes",()=>{
 const l=listing();l.frontMeasurement=calculateFrontMeasurement(observation(),[{width:1200,height:600}],l);
 l.item_specifics={Glashöhe:"35 mm"};l.eyewear!.fields.lensWidth!.value="58";
 expect(measurementSafetyPatch(l)?.item_specifics).toEqual({});
});

it("queues local contour calculation for the present unconfirmed width and accepts width-only category fields",()=>{
 const l=listing();expect(cvKey({photoIds:["front"]},l)).toContain("estimate");
 delete l.eyewear!.fields.lensWidth;l.item_specifics={Glasbreite:"59 mm"};
 expect(calculationLensReference(l)).toMatchObject({mm:59,source:"estimate"});
 l.manual_measurement_fields=["Glasbreite"];expect(lensReference(l)).toMatchObject({mm:59,source:"manual"});
});
