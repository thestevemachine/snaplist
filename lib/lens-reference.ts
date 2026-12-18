import {photoMeasurement} from "./measurement-photos";
import type {ListingResult} from "./types";
import {parseBoxDimensions,parseLindbergDemoLens} from "./eyewear-inscriptions";
// A photo ID and a model-assigned source label do not establish a metric scale.
const widthName=/^(Glasbreite|Gläserbreite|Glasdurchmesser|Scheibenbreite|Scheibengröße|Lens Width|Lens Size)(?:\s*\(mm\))?$/i;
const millimetres=(value: string | undefined) => {
 if(value===undefined || !/^\d{2}(?:[.,]\d+)?(?:\s*mm)?$/i.test(value.trim())) return;
 const mm=Number(value.trim().replace(/\s*mm$/i, "").replace(",", "."));
 return mm>=20 && mm<=90 ? mm : undefined;
};
function hasManualWidth(listing:ListingResult) {
 return listing.eyewear?.fields.lensWidth?.source==="manual" ||
  Object.keys(listing.manual_measurement_values ?? {}).some(name=>widthName.test(name)) ||
  listing.manual_measurement_fields?.some(name=>widthName.test(name));
}
export function lensReference(listing:ListingResult) {
 const ref=listing.eyewear?.fields.lensWidth;
 if(hasManualWidth(listing)) {
  const stored=Object.entries(listing.manual_measurement_values ?? {}).find(([name])=>widthName.test(name));
  const specific=Object.entries(listing.item_specifics ?? {}).find(([name])=>widthName.test(name));
  const value=stored?.[1] ?? (ref?.source==="manual" ? ref.value : specific?.[1] ?? ref?.value);
  const mm=millimetres(value);
  return mm===undefined ? undefined : {value:String(mm),mm,source:"manual" as const,quote:"Manuell bestätigte Glasbreite",photos:[] as number[]};
 }
 const measured=photoMeasurement(listing,"lensWidth");
 if(ref?.source!=="manual" && !listing.manual_measurement_fields?.includes("Glasbreite") && measured && (!ref?.value || Number(ref.value.replace(/\s*mm$/i,""))===measured.mm)) return {value:String(measured.mm),mm:measured.mm,source:"measurement" as const,quote:`Messfoto: ${measured.evidence.method==="caliper" ? "Messschieber "+measured.evidence.reading : "Millimeterpapier"}`,photos:[measured.evidence.photoIndex]};
 if(!ref || !/^\d{2}(?:[.,]\d+)?(?:\s*mm)?$/i.test(ref.value.trim())) return;
 const mm=Number(ref.value.trim().replace(/\s*mm$/i,"").replace(",","."));
 if(mm<20 || mm>90) return;
 if(ref.source==="manual") return {...ref,source:"manual" as const,mm};
 if(ref.source!=="label") return;
 // Older drafts may retain the number's short quote but the full box on another field.
 const candidates=Object.values(listing.eyewear?.fields ?? {}).filter(f=>f?.source==="label" && f.quote && f.photos?.some(n=>Number.isInteger(n) && n>0 && n<=24)).flatMap(f=>{const box=parseBoxDimensions(f!.quote!);return box ? [{...f!,value:box.lensWidth,mm:Number(box.lensWidth)}] : []});
 const widths=new Set(candidates.map(f=>f.mm));
 if(widths.size===1 && candidates[0].mm===mm) return {...candidates[0],source:"label" as const};
 if(!ref.quote?.trim() || !ref.photos?.some(n=>Number.isInteger(n) && n>0 && n<=24)) return;
 const box=parseBoxDimensions(ref.quote);
 if(box) return Number(box.lensWidth)===mm ? {...ref,source:"label" as const,mm} : undefined;
 const lindberg=[listing.brand,listing.item_specifics?.Marke,listing.eyewear?.fields.brand?.value].some(v=>/^lindberg$/i.test(v ?? "")) || /\blindberg\b/i.test(ref.quote);
 const demo=lindberg ? parseLindbergDemoLens(ref.quote) : undefined;
 if(demo) return Number(demo.lensWidth)===mm ? {...ref,source:"label" as const,mm} : undefined;
 const explicit=ref.quote.match(/(?:glasbreite|scheibenbreite|lens\s*(?:width|size))\s*[:=]?\s*(\d{2}(?:[.,]\d+)?)(?:\s*mm)?\b/i)
  ?? ref.quote.trim().match(/^(\d{2}(?:[.,]\d+)?)(?:\s*mm)?$/i);
 return explicit && Number(explicit[1].replace(",","."))===mm ? {...ref,source:"label" as const,mm} : undefined;
}

// A visible numeric width can provide an approximate scale without pretending
// that OCR evidence was verified. Strict inscription lookup remains separate.
export function calculationLensReference(listing:ListingResult) {
 const proven=lensReference(listing);
 if(proven || hasManualWidth(listing)) return proven;
 const value=listing.eyewear?.fields.lensWidth?.value?.trim() ||
  Object.entries(listing.item_specifics ?? {}).find(([name])=>widthName.test(name))?.[1];
 const mm=millimetres(value);
 if(mm===undefined) return;
 const quotedBox=parseBoxDimensions(listing.eyewear?.fields.lensWidth?.quote ?? "");
 if(quotedBox && Number(quotedBox.lensWidth)!==mm) return;
 return {value:String(mm),mm,source:"estimate" as const,
  quote:"Vorhandener Glasbreitenwert · unbestätigt, Maße prüfen",photos:[] as number[]};
}
