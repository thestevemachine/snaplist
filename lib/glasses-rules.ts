import { BASIC_FRAME_SHAPE_PROMPT, basicFrameShape, frameShapeEvidence, lensShapeKeys, frameShapeKeys } from "./frame-shape";
import { isEyewearCase } from "./listing-mode";
import { cleanListingText } from "./listing-content-rules";
import type { ListingResult } from "./types";
import type { AspectMeta } from "./ebay/taxonomy";
import { isSunglasses } from "./category-selection";
import { matchAllowed } from "./ebay/aspects";

// Keep the front and temples distinct from lens/background colors.
export function componentFrameColors(l: ListingResult): string[] {
  return Object.entries(l.item_specifics ?? {})
    .filter(([name]) => /^(Frontfarbe|Bügelfarbe|Farbe der Bügel|Farbe der Front|Front Color|Temple Color)$/i.test(name))
    .flatMap(([,value]) => value.split(/\s*[|;,]\s*/)).filter(Boolean);
}
export const GLASSES_RULES_VERSION = 5;
export function isGlasses(l: ListingResult) {
  if (isEyewearCase(l) || l.eyewear_kind === "not_eyewear") return false;
  return (
    l.eyewear_kind !== undefined ||
    isSunglasses(l) ||
    /\b(brille[n]?|brillenfassung(?:en)?|eyeglasses|eyeglass|spectacles)\b/i.test(
      [l.title, l.item_type, l.category_hint].join(" "),
    )
  );
}
const aliases: Record<string, string[]> = {
  Marke: ["Brand"],
  Modell: ["Model", "Model Number", "Modellnummer"],
  Fassungsfarbe: ["Rahmenfarbe", "Frame Color", "Color", "Farbe"],
  Rahmenfarbe: ["Fassungsfarbe", "Frame Color", "Color", "Farbe"],
  Fassungsmaterial: ["Rahmenmaterial", "Frame Material", "Material"],
  Rahmenmaterial: ["Fassungsmaterial", "Frame Material", "Material"],
  Form: [
    "Brillenform",
    "Rahmenform",
    "Fassungsform",
    "Frame Shape",
    "Shape",
    "Style",
  ],
  Brillenform: [
    "Form",
    "Rahmenform",
    "Fassungsform",
    "Frame Shape",
    "Shape",
    "Style",
  ],
  Rahmenform: [
    "Form",
    "Brillenform",
    "Fassungsform",
    "Frame Shape",
    "Shape",
    "Style",
  ],
  Fassungsform: [
    "Form",
    "Brillenform",
    "Rahmenform",
    "Frame Shape",
    "Shape",
    "Style",
  ],
  Stil: ["Frame Shape", "Shape", "Form", "Style"],
  Abteilung: ["Department", "Gender", "Geschlecht"],
  Gläsermaterial: ["Lens Material"],
  Glasmaterial: ["Lens Material"],
  Linsenmaterial: ["Lens Material"],
  Glasbreite: ["Lens Width"],
  Stegbreite: ["Bridge Width"],
  Bügellänge: ["Temple Length"],
  Gesamtbreite: ["Frame Width", "Total Frame Width"],
};
const translations: Record<string, string> = {
  nylor:"Halbrand", "semi-rimless":"Halbrand",
  black: "Schwarz",
  brown: "Braun",
  tortoise: "Braun",
  tortoiseshell: "Braun",
  havana: "Braun",
  havanna: "Braun",
  gold: "Gold",
  "roségold": "Gold",
  "rosegold": "Gold",
  "rose gold": "Gold",
  "rose-gold": "Gold",
  "gold-tone": "Gold",
  silver: "Silber",
  grey: "Grau",
  gray: "Grau",
  blue: "Blau",
  green: "Grün",
  red: "Rot",
  pink: "Rosa",
  purple: "Lila",
  lilac: "Lila",
  violet: "Lila",
  lavender: "Lila",
  clear: "Transparent",
  transparent: "Transparent",
  white: "Weiß",
  yellow: "Gelb",
  polycarbonate: "Polycarbonat",
  glass: "Glas",
  acetate: "Acetat",
  metal: "Metall",
  titanium: "Titan",
  plastic: "Kunststoff",
  steel: "Stahl",
  round: "Rund",
  square: "Eckig",
  rectangular: "Rechteckig",
  oval: "Oval",
  aviator: "Pilot",
  flieger: "Pilot",
  men: "Herren",
  women: "Damen",
  male: "Herren",
  female: "Damen",
  unisex: "Unisex Erwachsene",
  "unisex adults": "Unisex Erwachsene",
};
export const controlledGlassesAspect = (name: string) =>
  /farbe|material|^stil$/i.test(name);
// The localized category field wins over an old English duplicate, including a seller-cleared value.
export function germanAspects(
  l: ListingResult,
  aspects: Record<string, string[]>,
  meta: AspectMeta[],
) {
  const lensField = lensShapeKeys.find(key=>basicFrameShape(l.item_specifics?.[key] ?? ""));
  const lensShape = lensField ? l.item_specifics?.[lensField] : undefined;
  // Prefer one coarse shape, retaining only values supported by this category.
  for (const m of meta.filter(m=>frameShapeKeys.includes(m.name))) {
    const selected = aspects[m.name] ?? (l.item_specifics?.[m.name] !== undefined ? [l.item_specifics[m.name]] : undefined);
    // A seller-cleared field stays clear, except for an explicit lens outline.
    if(selected && !selected.some(Boolean) && !lensShape)continue;
    const raw = lensShape || selected?.join(" ") || frameShapeKeys.map(key=>(aspects[key] ?? [l.item_specifics?.[key]]).filter(Boolean).join(" ")).find(Boolean) || "";
    const basic = basicFrameShape(raw);
    if(!basic)continue;
    const value = m.values.find(value=>value.toLowerCase()===basic.toLowerCase()) ??
      (!m.values.length && m.mode!=="SELECTION_ONLY" ? basic : undefined);
    if(value) {
      aspects[m.name]=[value];
      if(lensField && l.evidence?.[lensField]) l.evidence[m.name]=l.evidence[lensField];
      if(lensField && l.estimates?.[lensField] !== undefined) l.estimates[m.name]=l.estimates[lensField];
    }
  }
  for (const m of meta) {
    if (
      !Object.prototype.hasOwnProperty.call(aspects, m.name) &&
      Object.prototype.hasOwnProperty.call(l.item_specifics ?? {}, m.name)
    ) {
      aspects[m.name] = (l.item_specifics![m.name] || "")
        .split(" | ")
        .filter(Boolean);
    }
    const synonyms =
      aliases[m.name] ??
      (m.name === "Farbe"
        ? ["Fassungsfarbe", "Rahmenfarbe", "Color", "Frame Color"]
        : m.name === "Material"
          ? ["Fassungsmaterial", "Rahmenmaterial", "Frame Material"]
          : []);
    if (!Object.prototype.hasOwnProperty.call(aspects, m.name)) {
      const source = synonyms.find((k) => aspects[k]?.length);
      const fallback =
        m.name === "Marke"
          ? l.brand
          : /^(fassungsfarbe|rahmenfarbe|farbe)$/i.test(m.name)
            ? l.color
            : /^(fassungsmaterial|rahmenmaterial|material)$/i.test(m.name)
              ? l.material
              : undefined;
      if (source) {
        aspects[m.name] = aspects[source];
        if (l.evidence?.[source]) l.evidence[m.name] = l.evidence[source];
        if (l.estimates?.[source] !== undefined)
          l.estimates[m.name] = l.estimates[source];
      } else if (fallback)
        aspects[m.name] = Array.isArray(fallback) ? fallback : [fallback];
    }
    for (const key of synonyms)
      if (key !== m.name && !meta.some((a) => a.name === key))
        delete aspects[key];
    if (aspects[m.name] && m.values.length) {
      aspects[m.name] = aspects[m.name]
        .map(
          (v) =>
            matchAllowed(v, m.values) ??
            matchAllowed(translations[v.toLowerCase()] ?? "", m.values) ??
            (controlledGlassesAspect(m.name) || m.mode === "SELECTION_ONLY"
              ? ""
              : v),
        )
        .filter(Boolean);
    }
  }
  for (const m of meta.filter((m) =>
    /^(Rahmenfarbe|Fassungsfarbe|Farbe)$/i.test(m.name),
  )) {
    // Keep the two main colors; a small third accent is not Mehrfarbig.
    const colors = [...new Set(aspects[m.name] ?? [])];
    const concrete = colors.filter((v) => !/^mehrfarbig$/i.test(v));
    aspects[m.name] = (concrete.length ? concrete : colors).slice(0, 2);
  }
  for (const [german, english] of Object.entries(aliases)) {
    if (
      meta.some((m) => m.name === german || english.includes(m.name)) ||
      (german === "Stil" && aspects.Form)
    )
      continue;
    const source = english.find(
      (k) => aspects[k]?.length && !meta.some((m) => m.name === k),
    );
    if (!source) continue;
    if (!aspects[german])
      aspects[german] = aspects[source].map(
        (v) => translations[v.toLowerCase()] ?? v,
      );
    if (l.evidence?.[source]) l.evidence[german] = l.evidence[source];
    if (l.estimates?.[source] !== undefined)
      l.estimates[german] = l.estimates[source];
    delete aspects[source];
  }
  if (aspects.Marke) l.brand = aspects.Marke.join(" | ");
}
function fact(l: ListingResult, keys: string[]) {
  const key = keys.find((k) => l.item_specifics?.[k]?.trim());
  return key ? { key, value: l.item_specifics![key].trim() } : undefined;
}
function measured(l: ListingResult, keys: string[]) {
  const f = fact(l, keys);
  if (!f || l.estimates?.[f.key] !== undefined) return undefined;
  // No top-level "size", photo scale guesses, or compound measurements.
  const match = f.value.match(/^(\d+(?:[.,]\d+)?)\s*(?:mm)?$/i);
  return match ? Number(match[1].replace(",", ".")) : undefined;
}
function categoryTitleValue(
  l: ListingResult,
  meta: AspectMeta[],
  names: string[],
) {
  const field = names
    .map((name) => meta.find((m) => m.name === name))
    .find((m) => m && Object.hasOwn(l.item_specifics ?? {}, m.name));
  if (!field) return "";
  return (l.item_specifics?.[field.name] ?? "")
    .split(" | ")
    .map((value) => {
      if (!field.values.length)
        return field.mode === "FREE_TEXT" ? value.trim() : "";
      return (
        matchAllowed(value, field.values) ??
        matchAllowed(translations[value.toLowerCase()] ?? "", field.values) ??
        ""
      );
    })
    .filter(Boolean)
    .join(" ");
}
function verifiedTitleKeywords(l: ListingResult, meta: AspectMeta[]) {
  const supported = meta.flatMap((m) =>
    (l.item_specifics?.[m.name] ?? "").split(" | "),
  );
  const keywords = ["Randlos", "Halbrand", "Vollrand", "Oversize"];
  const result = keywords.filter((k) =>
    supported.some(
      (v) =>
        v.toLowerCase() === k.toLowerCase() ||
        (k === "Oversize" && /^oversized$/i.test(v)),
    ),
  );
  const nylor=Object.entries(l.item_specifics ?? {}).some(([k,v])=>/besonderheiten|fassungsart|rahmentyp|rahmenart|stil/i.test(k) && /\bnylor\b/i.test(v));
  if(nylor) result.push("Halbrand", "Halbrahmen");
  const rawColor = Array.isArray(l.color) ? l.color.join(" ") : (l.color ?? "");
  if (
    /tortoise|havana|havanna/i.test(rawColor) &&
    /braun/i.test(
      categoryTitleValue(l, meta, ["Rahmenfarbe", "Fassungsfarbe", "Farbe"]),
    )
  )
    result.push("Havanna");
  for (const field of meta.filter((m) =>
    /^(Charakter|Charakter Familie|Besonderheiten|Stil|Fassungsart|Rahmentyp)$/i.test(
      m.name,
    ),
  )) {
    for (const raw of (l.item_specifics?.[field.name] ?? "").split(" | ")) {
      const value = field.values.find(
        (v) => v.toLowerCase() === raw.toLowerCase(),
      );
      if (value && !/^(nein|ja|keine|nicht zutreffend|unbekannt)$/i.test(value))
        result.push(value);
    }
  }
  const country = fact(l, [
    "Herstellungsland und -region",
    "Herstellungsland/-region",
    "Herstellungsland",
    "Ursprungsland",
    "Country/Region of Manufacture",
    "Country of Origin",
  ]);
  if (
    country &&
    l.estimates?.[country.key] === undefined &&
    !/unbekannt|nicht zutreffend|unknown/i.test(country.value)
  ) {
    const countries: Record<string, string> = {
      denmark: "Dänemark",
      germany: "Deutschland",
      italy: "Italien",
      japan: "Japan",
      france: "Frankreich",
      austria: "Österreich", sweden:"Schweden", norway:"Norwegen", finland:"Finnland", iceland:"Island",
      dänemark:"Dänemark", deutschland:"Deutschland", italien:"Italien", frankreich:"Frankreich",
      schweden:"Schweden", norwegen:"Norwegen", finnland:"Finnland", island:"Island", österreich:"Österreich",
    };
    const origin=country.value.trim().replace(/^(?:made in|hergestellt in)\s+/i,"").toLowerCase();
    if(countries[origin]) result.unshift(countries[origin]);
  }
  // Specific identifiers and physical features outrank generic marketing adjectives.
  const weak =
    /^(leichtgewicht(?:ig)?|leicht|lightweight|komfortabel|bequem|elegant|klassisch|modern|stylisch)$/i;
  const strong = result.filter((v) => !weak.test(v));
  if (
    result.some((v) => /^(leichtgewicht(?:ig)?|leicht|lightweight)$/i.test(v))
  )
    strong.push("leicht");
  return [...new Set(strong)].filter(v=>!nylor || !/^(Randlos|Vollrand)$/i.test(v));
}
export function glassesTitleHints(l: ListingResult, meta: AspectMeta[]) {
  const hints: string[] = [];
  if (!categoryTitleValue(l, meta, ["Rahmenfarbe", "Fassungsfarbe", "Farbe"]))
    hints.push(
      "Titelfarbe fehlt: bitte die Rahmenfarbe in den eBay-Merkmalen prüfen.",
    );
  const model = fact(l, [
    "Modellnummer",
    "Model Number",
    "Modell",
    "Modellname",
    "Model",
    "Model Name",
  ]);
  if (
    !(model && l.estimates?.[model.key] === undefined) &&
    !l.eyewear?.fields.modelNumber?.value &&
    !l.eyewear?.fields.modelName?.value
  )
    hints.push(
      "Modellnummer/-name nicht sicher erkannt: Bügelaufdruck prüfen oder ergänzen.",
    );
  return hints;
}
export function germanGlassesTitle(l: ListingResult, meta: AspectMeta[]) {
  const s = l.item_specifics ?? {};
  const brand = s.Marke ?? l.brand ?? "";
  const modelNumber = fact(l, ["Modellnummer", "Model Number"]);
  const modelName = fact(l, ["Modell", "Modellname", "Model", "Model Name"]);
  const numberText =
    modelNumber && l.estimates?.[modelNumber.key] === undefined
      ? modelNumber.value
      : l.eyewear?.fields.modelNumber?.value || "";
  const nameText =
    modelName && l.estimates?.[modelName.key] === undefined
      ? modelName.value
      : l.eyewear?.fields.modelName?.value || "";
  const modelText = numberText || nameText;
  const extraModelName =
    numberText &&
    nameText &&
    !numberText.toLowerCase().includes(nameText.toLowerCase()) &&
    !nameText.toLowerCase().includes(numberText.toLowerCase())
      ? nameText
      : "";
  const gender =
    fact(l, ["Abteilung", "Geschlecht", "Department", "Gender"])?.value ?? "";
  const sex = /unisex|herren.*damen|damen.*herren/i.test(gender)
    ? "Herren Damen"
    : /damen|women|female/i.test(gender)
      ? "Damen"
      : /herren|\bmen\b|\bmale\b/i.test(gender)
        ? "Herren"
        : "";
  let color = categoryTitleValue(l, meta, [
    "Rahmenfarbe",
    "Fassungsfarbe",
    "Farbe",
  ]);
  const colorField = meta.find((m) =>
    /^(Rahmenfarbe|Fassungsfarbe|Farbe)$/i.test(m.name),
  );
  const rawColors = [...(Array.isArray(l.color)
    ? l.color
    : (l.color ?? "").split(/\s*[|;,]\s*/)), ...componentFrameColors(l)];
  const knownColors = [
    ...new Set(
      rawColors
        .map((v) =>
          matchAllowed(
            translations[v.toLowerCase()] ?? v,
            colorField?.values ?? [],
          ),
        )
        .filter(Boolean),
    ),
  ];
  const selectedColors = colorField
    ? (l.item_specifics?.[colorField.name] ?? "").split(" | ").filter(Boolean)
    : [];
  // Main colors precede small accents; never collapse known colors to Mehrfarbig.
  const dominant=fact(l,["Hauptfarbe","Dominante Fassungsfarbe","Primary Frame Color"]);
  const primary=dominant ? translations[dominant.value.toLowerCase()] ?? dominant.value : "";
  const candidates = [
    primary,
    ...selectedColors,
    ...knownColors,
    ...color.split(" "),
  ].filter((v): v is string => typeof v === "string" && v.length > 0);
  const concrete = [...new Set(candidates)].filter(v=>!/^mehrfarbig$/i.test(v));
  color = concrete.length ? concrete.slice(0,2).join(" ") : color;
  const shapeRaw =
    frameShapeEvidence(l)?.value ?? fact(l, [
      "Brillenform",
      "Rahmenform",
      "Fassungsform",
      "Form",
      "Stil",
      "Frame Shape",
      "Shape",
    ])?.value ?? "";
  let shape = [
    ...new Set(
      shapeRaw.split(" | ").map((v) => translations[v.toLowerCase()] ?? v),
    ),
  ].join(" ");
  // Geometrisch is not a useful coarse shape or a substitute for Eckig.
  shape=shape.replace(/\bgeometr(?:isch|ic|ical)\b/gi, "").trim();
  const basic = basicFrameShape(shape);
  if(basic === "Eckig")shape="Eckig";
  const round = /^(rund|round|panto|rund panto)$/i.test(shape);
  let shapeText = round ? "Rund Panto" : basic === "Oval" ? (/pilot|aviator/i.test(shape) ? "Pilot Oval" : "Oval") : shape;
  const material = categoryTitleValue(l, meta, [
    "Rahmenmaterial",
    "Fassungsmaterial",
    "Material",
  ]);
  const width =
    measured(l, ["Glasbreite", "Lens Width"]) ??
    Number(l.eyewear?.fields.lensWidth?.value.replace(/\s*mm$/i, "") || NaN);
  const total = totalWidthForTitle(l);
  const strass=hasStrass(l);
  const formExtras=[strass ? "Strass" : "",total>139 ? "groß L XL" : ""].filter(Boolean).join(" ");
  shapeText=[shapeText,formExtras].filter(Boolean).join(" ");
  const roseGold=[...rawColors,...selectedColors].some(v=>/ros[eé][ -]?gold/i.test(v));
  color=color.replace(/ros[eé][ -]?gold/gi,"Gold");
  const colorCode = fact(l, [
    "Farbcode",
    "Color Code",
    "Herstellerfarbe",
    "Manufacturer Color",
  ]);
  const provenColorCode =
    colorCode && l.estimates?.[colorCode.key] === undefined
      ? colorCode.value
      : l.eyewear?.fields.colorCode?.value || "";
  const extras = [
    extraModelName,
    provenColorCode.replace(/\blilac\b/gi,"Lila"),
    ...verifiedTitleKeywords(l, meta).filter((v) => v !== "leicht" && !/strass|rhinestone/i.test(v)),
    width !== undefined && width > 0 && width < 47 ? "kleine Gläser" : "",
    roseGold ? "Roségold" : "",
    ...verifiedTitleKeywords(l, meta).filter((v) => v === "leicht"),
  ];
  const type = isSunglasses(l) ? "Sonnenbrille" : "Brille";
  const parts = [
    brand,
    type,
    sex,
    ...(round ? [shapeText, color] : [color, shapeText]),
    material,
    modelText,
  ].filter(
    (part, index, all) =>
      Boolean(part) &&
      all.findIndex((p) => p.toLowerCase() === part.toLowerCase()) === index,
  );
  // Retain brand/model before optional keywords when the title reaches 80 characters.
  while (parts.join(" ").length > 80 && parts.length > 2) {
    let index = parts.length - 1;
    while (index > 1 && parts[index] === modelText) index--;
    if (index <= 1) break;
    parts.splice(index, 1);
  }
  // Fit each useful keyword independently: a long keyword must not discard shorter ones.
  for (const extra of extras) {
    const word = cleanListingText(extra).replace(/\blilac\b/gi,"Lila").trim();
    if (/\bgeometr(?:isch|ic|ical)\b/i.test(word)) continue;
    if (!word || parts.join(" ").toLowerCase().includes(word.toLowerCase()))
      continue;
    if ([...parts, word].join(" ").length <= 80) parts.push(word);
  }
  return cleanListingText(parts.join(" ").replace(/\s+/g, " ")).slice(0, 80);
}
export const GERMAN_LISTING_PROMPT = BASIC_FRAME_SHAPE_PROMPT + `\n For eyewear: MPN/Herstellernummer is not the model number; leave it empty unless explicitly identified as a manufacturer part number. Default Abteilung to Unisex Erwachsene when unclear; Vintage to Nein when uncertain. Sonnenbrillen have Produktart Sonnenbrille. Determine shape from the LENS outline: round lenses mean Rund even in a rectangular outer frame. Temple length includes mm. For eBay.de write title, description, condition_notes, search terms, keywords, and item-specific names and values in German. Keep JSON keys and enum values unchanged. For eyewear use Marke, Modellnummer, Fassungsfarbe, Fassungsmaterial, Form, Abteilung, Glasbreite, Gesamtbreite. Brand/model identifiers and dimensions must be read from a label with an exact quote, never inferred. A lens width is not total frame width. Use Herren, Damen or Herren Damen in the title, never unisex, never xy. Title order: Marke Brille (or Sonnenbrille) Geschlecht Farbe Form Material (if supported) Modellnummer/model name keywords; round frames use Rund Panto before Farbe. Maximum 80 characters, prioritize brand and model. Prioritize exact model number, model name and manufacturer color code/name over generic adjectives. Read country of manufacture from inscriptions; never infer it from brand nationality. Include a proven Japan, Frankreich, Deutschland, Italien or Nordic country (Dänemark, Schweden, Norwegen, Finnland, Island) in the title before generic style keywords when space permits. Prefer concise useful search terms shared across German and English when accurate (Pilot, Oval, Panto); no invented translations or arbitrary extra shapes. Avoid filler adjectives; use leicht only as a last-priority replacement for Leichtgewicht. For Besonderheiten supply every matching visible feature and at least one when supported. Randlos is not Halbrand: Nylor means nylon-mounted semi-rimless construction and MUST use Halbrand/Halbrahmen, never Randlos or Vollrand; do not label rimless frames Vollrand or Halbrand. Rectangular frames use the coarse Form Eckig, including those with rounded corners. For Thema AND Charakter suggest five relevant style associations each when the category allows multiple values and free text; derive original descriptive associations from visible shape, color and design, e.g. Retro, Panto, Minimalistisch, Y2K, 80er-Stil, 90er-Stil, 2000er-Stil or 2010er-Stil only when visually compatible; decade themes (70er, 80er, 90er) describe style only, never the production year. Do not add incompatible themes just to reach five. Extract visible rim construction (Randlos, Halbrand, Vollrand) and all genuinely matching style/character values. Use multiple relevant values when supported; never invent licensed fictional characters, brand affiliations or actual production years; Charakter may describe a style persona, not a claimed affiliation. Standard colors (Tortoise becomes Braun, Lilac becomes Lila). Report Hauptfarbe as the visibly dominant frame color and list it FIRST in color and Fassungsfarbe; minor gold accents never displace a dominant purple/lilac front. Keep model identifiers unchanged, but translate color names in the title to German. Prefer Eckig, Rund or Oval as the primary shape. Do not use Geometrisch as a fallback; unclear shapes remain open with a Prüfhinweis. Inspect the colors of both front and temples, even when one is metal and another acetate: Emit Frontfarbe and Bügelfarbe separately when visibly different, and include both in Fassungsfarbe and color. Both colors must be included in the title. Two colors must be two separate standard words/values, e.g. Grün | Gold, not Grün-Gold. Report only the one or two MAIN frame colors, dominant first. Ignore tiny decorative accents, reflections and darker shades of the same hue. A red/brown shaded frame whose main impression is red is Rot only. A gold/black frame with tiny blue accents is Gold | Schwarz, never Mehrfarbig. Do not use Mehrfarbig just because a third minor color is visible. Frontfarbe, Bügelfarbe, Fassungsfarbe and color must consistently contain main colors only. Do not count lens color as frame color. Only add kleine Gläser for a proven lens width below 47 mm. If total frame width is known and exceeds 139 mm, place groß L XL immediately after the shape, including when the width is a marked front-photo estimate. If rhinestones are visibly present, report Strass as a visible feature and put Strass immediately after the shape (before groß L XL if both apply). Gold is the primary color keyword for rose-gold frames; add Roségold only if room remains after useful identifiers. Never infer rhinestones from brand or style. Seller default: unworn without case, in German Ungetragen ohne Etui. Do not infer or describe condition from photos; use only the seller-provided condition. Do not add a generic sales template; that is supplied by the seller settings.`;

function numericWidth(l:ListingResult,keys:string[]) {
 const f=fact(l,keys);if(!f) return;
 const match=f.value.match(/^(\d+(?:[.,]\d+)?)\s*(?:mm)?$/i);
 return match ? Number(match[1].replace(",",".")) : undefined;
}
export function hasStrass(l:ListingResult) {
 const physical=[...Object.entries(l.item_specifics ?? {}).filter(([k])=>/besonderheiten|verzierung|dekor|besatz|material/i.test(k)).map(([,v])=>v),...(l.key_features ?? [])];
 return physical.some(v=>/\bstrass(?:besatz|steine)?\b|rhinestones?/i.test(v) && !/kein|ohne|nicht|nein|without|no rhinestone|strassfrei/i.test(v));
}

export function totalWidthForTitle(l:ListingResult):number {
 const keys=["Gesamtbreite","Rahmenbreite","Fassungsbreite","Frame Width","Total Frame Width"];
 const specific=numericWidth(l,keys);if(specific!==undefined) return specific;
 const field=l.eyewear?.fields.totalWidth;
 if(field?.value.trim()) return Number(field.value.replace(/\s*mm$/i,""));
 if(field?.source==="manual" || l.manual_measurement_fields?.some(k=>keys.includes(k))) return NaN;
 return l.frontMeasurement?.status!=="unavailable" && !l.frontMeasurement?.reasons.some(r=>r.startsWith("Referenzprüfung:")) ? l.frontMeasurement?.totalWidthMm ?? NaN : NaN;
}
