import { BASIC_FRAME_SHAPE_PROMPT } from "../frame-shape";
import { isGlasses } from "../glasses-rules";
import { DEFAULT_AI_MODEL } from "@/lib/ai-defaults";
import {
  ALWAYS_ESTIMATE,
  acceptedPhotoFact,
  isEstimate,
  MIN_ESTIMATE_CONFIDENCE,
  PHOTO_FACT_SCHEMA,
} from "@/lib/photo-facts";
import { mapGridMeasurements } from "./category-fields";
import { remainingTime } from "@/lib/network";
import { measuredMessage } from "@/lib/ai-usage";
// Category-aware, photo-grounded item-specifics fill.
//
// The initial analysis model writes generic specifics without knowing which
// aspects the final eBay leaf category actually wants. At publish time we know
// the exact leaf category and its full aspect schema — AND we have the original
// photos in hand (they're uploaded to eBay in the same request). So this pass
// re-examines the photos against eBay's real aspect names and allowed values,
// instead of the old text-only call that could never recover anything the
// first pass missed (model numbers, fabric contents, necklines, hallmarks…).
//
// Aspects are prioritized required → recommended → optional, replacing the old
// arbitrary "first 25 in taxonomy order" cap.
//
// Strictly best-effort: any failure leaves the aspects untouched.

import { getClient, parseModelJson } from "@/lib/anthropic";
import { toImageBlock, urlImageBlock, type WireImage } from "@/lib/images";
import type { ListingResult } from "@/lib/types";
import type { AspectMeta } from "./taxonomy";
import {
  cleanAspectValue,
  matchAllowed,
  splitAspectValues,
  MAX_MULTI_VALUES,
} from "./aspects";

const FILL_MODEL = DEFAULT_AI_MODEL;
// Prompt-size bound, applied AFTER priority sorting — a category with 60
// aspects fills its required + recommended ones first, never junk-first.
const MAX_ASPECTS_TO_FILL = 40;
const MAX_ALLOWED_VALUES_SHOWN = 200;
// Vision costs scale with image count; 8 photos cover tags + details for
// nearly every item while keeping the call cheap (~1–3¢).
const MAX_FILL_IMAGES = 24;

const USAGE_RANK = { REQUIRED: 0, RECOMMENDED: 1, OPTIONAL: 2 } as const;

export function prioritizeAspects(unfilled: AspectMeta[]): AspectMeta[] {
  return [...unfilled].sort(
    (a, b) => (USAGE_RANK[a.usage] ?? 2) - (USAGE_RANK[b.usage] ?? 2),
  );
}

function aspectPromptLine(a: AspectMeta): string {
  const tag =
    a.usage === "REQUIRED"
      ? " [required]"
      : a.usage === "RECOMMENDED"
        ? " [recommended]"
        : "";
  const multi =
    a.cardinality === "MULTI"
      ? " (multiple values allowed — return one string separated by |)"
      : "";
  if (a.mode === "SELECTION_ONLY" && a.values.length) {
    const values =
      a.values.length <= MAX_ALLOWED_VALUES_SHOWN
        ? a.values.join(" | ")
        : "(large list: return only the exact value visible in the evidence; it will be validated)";
    return `- "${a.name}"${tag}${multi} (must be EXACTLY one of: ${values})`;
  }
  const hint = a.values.length
    ? ` (common values: ${a.values.slice(0, MAX_ALLOWED_VALUES_SHOWN).join(" | ")})`
    : "";
  return `- "${a.name}"${tag} (free text)${multi}${hint}`;
}

export function alwaysEstimatePromptLine(names: string[]): string {
  const wanted = new Set(names.map((n) => n.toLowerCase()));
  const always = ALWAYS_ESTIMATE.filter((n) => wanted.has(n.toLowerCase()));
  return always.length
    ? `- Always return your single best guess for ${always.map((n) => `"${n}"`).join(", ")}, even below ${MIN_ESTIMATE_CONFIDENCE}; report your true confidence.`
    : "";
}

export async function fillRecommendedAspects(
  listing: ListingResult,
  aspects: Record<string, string[]>,
  meta: AspectMeta[],
  sku: string,
  images: WireImage[] = [],
  // When the client pre-uploaded photos to eBay (batched to dodge Vercel's
  // body limit), the publish request has no base64 in hand — the vision pass
  // reads the eBay-hosted URLs instead, so photo grounding survives.
  imageUrls: string[] = [],
  model: string = FILL_MODEL,
): Promise<void> {
  const have = new Set(
    Object.entries(aspects)
      .filter(([, values]) => values.some((v) => v.trim()))
      .map(([k]) => k.toLowerCase()),
  );
  const augment = (a: AspectMeta) =>
    a.cardinality === "MULTI" &&
    /^(Besonderheiten|Thema|Charakter)$/i.test(a.name) &&
    (aspects[a.name]?.length ?? 0) < 5;
  const candidates = prioritizeAspects(
    meta.filter(
      (a) => a.name && (!have.has(a.name.toLowerCase()) || augment(a)),
    ),
  ).sort((a, b) => {
    const rank = (m: AspectMeta) =>
      m.usage === "REQUIRED"
        ? 0
        : /^(Besonderheiten|Thema|Charakter|Scheibenhöhe|Glashöhe|Gläserhöhe|Gesamtbreite)$/i.test(
              m.name,
            )
          ? 1
          : 2;
    return rank(a) - rank(b);
  });
  const unfilled = candidates.slice(0, MAX_ASPECTS_TO_FILL);
  if (candidates.length > unfilled.length) {
    console.log(
      `[ebay/publish] aspect-fill sku=${sku}: ${candidates.length - unfilled.length} low-priority aspects skipped (cap ${MAX_ASPECTS_TO_FILL})`,
    );
  }
  if (unfilled.length === 0) return;

  // Bound every embedded field — a runaway model output stored in the listing
  // must not turn this prompt into a token bomb.
  const clip = (v: unknown, n: number) => String(v ?? "").slice(0, n);
  const itemData = {
    title: clip(listing.title, 120),
    brand: clip(listing.brand, 80),
    item_type: clip(listing.item_type, 80),
    color: (Array.isArray(listing.color) ? listing.color : [listing.color])
      .filter(Boolean)
      .slice(0, 4)
      .map((c) => clip(c, 40)),
    size: clip(listing.size, 40),
    material: clip(listing.material, 80),
    measurements: clip(listing.measurements, 200),
    key_features: (listing.key_features ?? [])
      .slice(0, 5)
      .map((f) => clip(f, 100)),
    item_specifics: Object.fromEntries(
      Object.entries(listing.item_specifics ?? {})
        .slice(0, 40)
        .map(([k, v]) => [clip(k, 60), clip(v, 120)]),
    ),
    description: clip(listing.description, 900),
  };

  const imageBlocks = (
    images.length
      ? images.slice(0, MAX_FILL_IMAGES).map(toImageBlock)
      : imageUrls.slice(0, MAX_FILL_IMAGES).map(urlImageBlock)
  ).filter((b): b is NonNullable<ReturnType<typeof toImageBlock>> =>
    Boolean(b),
  );

  const prompt = (isGlasses(listing) ? BASIC_FRAME_SHAPE_PROMPT + "Respect the category allowed values: prefer Eckig/Rund/Oval when offered; otherwise choose a visibly supported precise allowed value, never invent a value outside the list.\n" : "") + `You are completing eBay item specifics for a draft awaiting seller review.
${imageBlocks.length ? "The photos above show the actual item. Inspect every photo again — tags, labels, stamps, close-ups — for evidence." : ""}
ITEM DATA (from earlier photo analysis):
${JSON.stringify(itemData, null, 1)}

EBAY WANTS VALUES FOR THESE ASPECTS (exact aspect names for this category):
${unfilled.map(aspectPromptLine).join("\n")}

Rules:
 For eyewear colors: include both front and temple colors as separate allowed values for exactly two colors (Grün | Gold); more than two frame colors become Mehrfarbig. Do not count lens color. For eyewear: MPN/Herstellernummer is not the model number; leave it empty unless explicitly identified as a manufacturer part number. Default Abteilung to Unisex Erwachsene when unclear; Vintage to Nein when uncertain. Sonnenbrillen have Produktart Sonnenbrille. Determine shape from the LENS outline: round lenses mean Rund even in a rectangular outer frame. Temple length includes mm. When calipers appear, the FIRST caliper photo measures maximum lens height, the SECOND total frame width. Read the scale or estimate conservatively from it, round down to whole mm, return Glashöhe and Gesamtbreite as estimate facts with confidence and photoIndices. The quote must mention Messschieber and the measured scale/span. Never substitute lens width for height. 
- Fill every aspect you can determine or reasonably estimate from the photos and item data. Educated guesses are welcome: judge materials, construction, style, width, closure, theme, etc. from what the item looks like, the brand, and the model.
- Give each fact a confidence from 0 to 100 that the value is correct. Omit any aspect below ${MIN_ESTIMATE_CONFIDENCE}; it is better blank than wrong.
${alwaysEstimatePromptLine(unfilled.map((a) => a.name))}
- Use ONLY the supplied eBay aspect names as keys, spelled exactly as given.
- For "must be EXACTLY one of" aspects, copy the value verbatim from the list.
- For "multiple values allowed" aspects return a SINGLE string containing values separated by " | ", never an array. For Besonderheiten aim for compatible visible features. For Thema and Charakter supply five compatible style associations each where cardinality allows; use the supplied values for SELECTION_ONLY and concise original shape/color/style descriptions for FREE_TEXT. Preserve already selected values. Never combine contradictory rim constructions or unrelated fictional characters. Decades describe visual style, not manufacturing dates.
- Never answer with placeholder text like "See photos", "Unknown", or "N/A" — omit the aspect instead.
- Values must be short (under 65 characters each).

Titan/Titanium is label-only: never infer titanium from ic! berlin or another brand, model recognition, metal color or frame shape. Require an explicit readable material inscription; use generic Metall for merely visible metal.
Label-only (never estimate): UPC/EAN/ISBN/MPN, year of manufacture, country/region of manufacture, vintage, handmade, personalization and any tape measurement. Sizes come from a readable size label; a size estimated from appearance is below ${MIN_ESTIMATE_CONFIDENCE}. A legal eBay value is not evidence by itself. Copyright dates are not manufacture dates.
Return {"facts":[{"name":"Material","value":"Cashmere","basis":"label","quote":"100% CASHMERE","photoIndices":[2],"confidence":98},{"name":"Upper Material","value":"Leather","basis":"estimate","quote":"","photoIndices":[1],"confidence":80}]}. basis: label for text read off a tag or label (quote it exactly); visible_feature for something plainly visible; estimate for an educated guess. Use an empty quote for visible_feature and estimate EXCEPT grid measurements: inspect especially the LAST photo, where eyewear is placed face down on millimeter paper photographed from above. Count calibrated grid intervals to estimate the maximum vertical groove-to-groove lens height (Glashöhe/Scheibenhöhe) and total outer frame width (Gesamtbreite), in mm. Use basis estimate and a quote explicitly containing Millimeterpapier or Messschieber, the grid calibration and measured span; round down to a whole mm. Do not confuse total width with lens width. Omit only when the grid scale cannot be read. Optyl printed on a lens/frame is material evidence: never infer Acetat from it; use Optyl if available, otherwise Kunststoff. Printed material takes priority over prior guesses. Photo indices are 1-based. Return {"facts":[]} if nothing reaches ${MIN_ESTIMATE_CONFIDENCE}`;

  try {
    const client = getClient(model);
    const resp = await measuredMessage(
      "specifics",
      client,
      {
        model,
        max_tokens: 2200,
        output_config: {
          format: {
            type: "json_schema",
            schema: {
              type: "object",
              additionalProperties: false,
              properties: {
                facts: { type: "array", items: PHOTO_FACT_SCHEMA },
              },
              required: ["facts"],
            },
          },
        },
        messages: [
          {
            role: "user",
            content: [...imageBlocks, { type: "text", text: prompt }],
          },
        ],
      },
      { timeout: remainingTime(60_000), maxRetries: 0 },
    );
    const block = resp.content.find((b) => b.type === "text");
    const text = block && block.type === "text" ? block.text : "";
    const filled = parseModelJson<{ facts?: unknown[] }>(text);

    const byLower = new Map(unfilled.map((a) => [a.name.toLowerCase(), a]));
    let added = 0;
    for (const fact of filled.facts ?? []) {
      if (!acceptedPhotoFact(fact, imageBlocks.length)) continue;
      const key = fact.name,
        raw = fact.value;
      const a = byLower.get(String(key).toLowerCase());
      if (!a || (aspects[a.name]?.length && !augment(a))) continue;
      const parts = Array.isArray(raw)
        ? raw
            .map((v) => cleanAspectValue(String(v ?? ""), a.maxLength))
            .filter(Boolean)
        : splitAspectValues(raw, a.maxLength);
      if (!parts.length) continue;
      const measured: Record<string, string[]> = {};
      if (fact.basis === "estimate")
        mapGridMeasurements({ [a.name]: raw }, measured, [a]);
      let vals: string[];
      if (measured[a.name]?.length) {
        vals = measured[a.name];
      } else if (a.mode === "SELECTION_ONLY") {
        vals = [];
        for (const p of parts) {
          const canonical = matchAllowed(p, a.values);
          if (canonical && !vals.includes(canonical)) vals.push(canonical);
        }
        // Splitting may have broken a compound allowed value apart — rejoin.
        if (!vals.length && parts.length > 1) {
          for (const sep of [" & ", " / ", ", ", " and "]) {
            const joined = matchAllowed(parts.join(sep), a.values);
            if (joined) {
              vals = [joined];
              break;
            }
          }
        }
        if (!vals.length) continue; // invalid selection — safer to leave empty
      } else {
        vals = parts;
      }
      aspects[a.name] =
        a.cardinality === "MULTI"
          ? [...new Set([...(aspects[a.name] ?? []), ...vals])].slice(
              0,
              MAX_MULTI_VALUES,
            )
          : vals.slice(0, 1);
      if (
        fact.basis === "estimate" &&
        /^(Scheibenhöhe|Glashöhe|Gläserhöhe|Gesamtbreite|Fassungsbreite|Rahmenbreite|Lichte Breite)$/i.test(
          a.name,
        )
      ) {
        listing.measurements = [
          listing.measurements,
          `${a.name}: ca. ${aspects[a.name].join(", ")} (Messfoto ${fact.photoIndices.join(", ")})`,
        ]
          .filter(Boolean)
          .join("\n");
      }
      listing.evidence = { ...listing.evidence, [a.name]: fact.photoIndices };
      if (isEstimate(fact))
        listing.estimates = {
          ...listing.estimates,
          [a.name]: fact.confidence ?? 0,
        };
      added++;
    }
    if (added) {
      console.log(
        `[ebay/publish] aspect-fill added ${added} specifics sku=${sku}` +
          (imageBlocks.length
            ? ` (vision, ${imageBlocks.length} photos)`
            : " (text-only)"),
      );
    }
  } catch (e) {
    console.warn(
      `[ebay/publish] aspect-fill skipped sku=${sku}: ${(e as Error).message}`,
    );
  }
}
