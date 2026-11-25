import type { Backup, Listing } from "./domain";

type Data = Record<string, any>;
export type RequiredDataSource = {
  listing: Listing;
  backup?: Backup;
  note?: (message: string) => void;
};
const present = (value: unknown) => value != null && String(value).trim() !== "";
export const profileFields = [
  ["SellerShippingProfile", "ShippingProfileID"],
  ["SellerReturnProfile", "ReturnProfileID"],
  ["SellerPaymentProfile", "PaymentProfileID"],
] as const;

// Only re-use this seller's saved facts for this exact source item. Never copy
// product facts from a different item, and never fill stock, sales or status.
export function completeRequiredData(raw: Data, source?: RequiredDataSource): Data {
  if (!source || String(raw.ItemID) !== source.listing.id ||
      String(raw.Seller?.UserID) !== source.listing.seller) return raw;
  const result = structuredClone(raw);
  const saved = source.backup?.listing.id === source.listing.id &&
    source.backup.listing.seller === source.listing.seller ? source.backup.payload : undefined;
  const notes: string[] = [];
  for (const key of ["Title", "Description", "SKU", "ConditionID", "Country", "Location", "PostalCode"] as const) {
    const fallback = saved?.[key] ?? (key === "Title" ? source.listing.title : key === "SKU" ? source.listing.sku : undefined);
    if (!present(result[key]) && present(fallback)) {
      result[key] = fallback;
      notes.push(key);
    }
  }
  for (const key of ["PrimaryCategory", "ItemSpecifics"] as const) {
    const field = key === "PrimaryCategory" ? "CategoryID" : "NameValueList";
    if (!result[key]?.[field] && (saved?.[key] as Data | undefined)?.[field]) {
      result[key] = structuredClone(saved![key]);
      notes.push(key);
    }
  }
  for (const [kind, field] of profileFields) {
    const fallback = (saved?.SellerProfiles?.[kind] as Data | undefined)?.[field];
    if (!present(result.SellerProfiles?.[kind]?.[field]) && present(fallback)) {
      result.SellerProfiles ??= {};
      result.SellerProfiles[kind] = { ...result.SellerProfiles[kind], [field]: fallback };
      notes.push(field);
    }
  }
  if (!present(result.DispatchTimeMax) && present(saved?.DispatchTimeMax) &&
      String(result.SellerProfiles?.SellerShippingProfile?.ShippingProfileID) === saved?.SellerProfiles.SellerShippingProfile.ShippingProfileID) {
    result.DispatchTimeMax = saved!.DispatchTimeMax;
    notes.push("DispatchTimeMax");
  }
  if (!present(result.Description) && present(result.Title)) {
    const escape = (text: string) => text.replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]!);
    result.Description = `<p>${escape(String(result.Title))}</p>` +
      (present(result.ConditionDescription) ? `<p>${escape(String(result.ConditionDescription))}</p>` : "");
    notes.push("Description (aus vorhandenem Titel und Zustandstext)");
  }
  if (notes.length) source.note?.(`Fehlende Angaben automatisch aus den gespeicherten Daten dieses Angebots ergänzt: ${notes.join(", ")}.`);
  return result;
}

export function missingRequiredData(i: Data): string[] {
  return [
    ...["Title", "Description", "SKU", "ConditionID", "Country", "Location", "PostalCode", "DispatchTimeMax"]
      .filter(key => !present(i[key])),
    ...(!present(i.PrimaryCategory?.CategoryID) ? ["PrimaryCategory.CategoryID"] : []),
    ...(!i.ItemSpecifics?.NameValueList ? ["ItemSpecifics"] : []),
    ...profileFields.filter(([kind, field]) => !present(i.SellerProfiles?.[kind]?.[field]))
      .map(([kind, field]) => `SellerProfiles.${kind}.${field}`),
  ];
}
