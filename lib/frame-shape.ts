import type { ListingResult } from "./types";
export const BASIC_FRAME_SHAPE_PROMPT = `
PRIMARY EYEWEAR SHAPE: For the ordinary coarse lens shape, choose ONE of Eckig, Rund or Oval from the visible lens outline. Put that coarse value in Form and Glasform. Most rectangular, square, angular, polygonal or hexagonal lenses are Eckig; slightly rounded corners do NOT turn a rectangular lens into Oval. Use Rund for a substantially circular contour. Use Oval for a continuously curved, elongated contour without distinct corners. Do not use Geometrisch/geometric as a default, fallback or substitute for Eckig. Assess the lens opening, not decorative outer rims, temples or brand style. Cat-Eye, Panto, Pilot and similar style names may be added separately only when visible; they never replace the coarse Form. If the contour cannot be assessed from these photos, omit the shape and add a short Prüfhinweis rather than inventing one. This does not imply a particular material, manufacturer or age.
`;
export type BasicFrameShape = "Eckig" | "Rund" | "Oval";
// Normalize explicit shape evidence only. "Geometrisch" alone is not evidence
// that a lens is angular, so it must never be blindly converted to Eckig.
export function basicFrameShape(value:string):BasicFrameShape|undefined {
  if(/\b(?:eckig|rechteckig|rechteck|quadratisch|angular|rectangular|rectangle|square|hexagonal|hexagon|sechseckig|achteckig|octagonal|polygonal|polygon)\b/i.test(value))return "Eckig";
  if(/\b(?:rund|round|kreisrund|kreisförmig|circular)\b/i.test(value))return "Rund";
  if(/\b(?:oval|ovale|ovalen|elliptisch|elliptical|ovoid)\b/i.test(value))return "Oval";
}
export const lensShapeKeys=["Grundform","Glasform","Scheibenform","Lens Shape"];
export const frameShapeKeys=["Form","Brillenform","Rahmenform","Fassungsform","Frame Shape","Shape"];
export function frameShapeEvidence(listing:ListingResult) {
  for(const name of [...lensShapeKeys,...frameShapeKeys]){
    const value=listing.item_specifics?.[name];if(!value)continue;
    const basic=basicFrameShape(value);if(basic)return {name,value,basic};
  }
}
