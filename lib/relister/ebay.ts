import {CATALOG_LIMIT,catalogWindow} from "./selection";
import { tradingCall, assertTradingSuccess, list, xml } from "../ebay/trading";
import { sellerAccessToken } from "../ebay/session";
import { type Listing, type Payload } from "./domain";
import { regulatoryPayload } from "./regulatory";
import { missingRequiredData } from "./required-data";
type Data = Record<string, any>;
const money = (x: any) => {
  const s = String(x?.["#text"] ?? x ?? "");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return NaN;
  const [a, b = ""] = s.split(".");
  return Number(a) * 100 + Number(b.padEnd(2, "0"));
};
export async function reader() {
  const token = await sellerAccessToken(undefined);
  if (!token) throw Error("eBay-Anmeldung erforderlich.");
  const call = async (
    name: "GetItem" | "GetUser" | "GetMyeBaySelling" | "GetBestOffers" | "GetSellerList",
    body: string,
  ) => {
    const r = await tradingCall(token, name, body);
    assertTradingSuccess(r);
    return r as unknown as Data;
  };
  const user = await call("GetUser", "");
  const seller = String(user.User?.UserID ?? "");
  if (!seller) throw Error("Verkäuferkonto nicht bestätigt.");
  return {
    seller,
    async item(id: string) {
      if (!/^\d{6,20}$/.test(id)) throw Error("Ungültige Artikelnummer.");
      return (
        await call(
          "GetItem",
          `<ItemID>${xml(id)}</ItemID><DetailLevel>ReturnAll</DetailLevel><IncludeItemSpecifics>true</IncludeItemSpecifics>`,
        )
      ).Item as Data;
    },
    async oldest100(eligible: (items: Listing[]) => Promise<Listing[]> = async items => items): Promise<Listing[]> {
      const found = new Map<string, Listing>();
      // Scan active listing summaries, including their original marketplace.
      // GTC listings renew monthly; the end-time window includes old active listings.
      const from=Date.now(),to=from+119*86_400_000;
      const fields=["Seller.UserID","PaginationResult",
        ...["ItemID","Site","Seller.UserID","Title","SKU","ListingDetails.StartTime",
          "SellingStatus.ListingStatus","SellingStatus.CurrentPrice","SellingStatus.QuantitySold",
          "Currency","Quantity","ListingType","PictureDetails.GalleryURL","PictureDetails.PictureURL"]
          .map(field=>`ItemArray.Item.${field}`)];
      const loadPage=async(page:number)=>{
        const response=await call("GetSellerList",
          `<EndTimeFrom>${new Date(from).toISOString()}</EndTimeFrom><EndTimeTo>${new Date(to).toISOString()}</EndTimeTo>`+
          `<DetailLevel>ReturnAll</DetailLevel><Pagination><EntriesPerPage>200</EntriesPerPage><PageNumber>${page}</PageNumber></Pagination>`+
          fields.map(field=>`<OutputSelector>${field}</OutputSelector>`).join(""));
        const pages=Number(response.PaginationResult?.TotalNumberOfPages);
        if(!Number.isSafeInteger(pages)||pages<0||pages>1000) throw Error("Unvollständige Angebotsliste.");
        if(response.Seller?.UserID && String(response.Seller.UserID).trim().toLowerCase()!==seller.trim().toLowerCase())
          throw Error("Verkäufer stimmt nicht überein.");
        const candidates=list<Data>(response.ItemArray?.Item)
          .filter(raw=>raw.Site==="Germany" && raw.SellingStatus?.ListingStatus==="Active" &&
            (!raw.Seller?.UserID || String(raw.Seller.UserID).trim().toLowerCase()===seller.trim().toLowerCase()))
          .map(raw=>({...normalize(raw,seller),catalogOnly:true}))
          .filter(item=>Number.isFinite(Date.parse(item.started)));
        return {pages,items:await eligible(candidates)};
      };
      const first=await loadPage(1);
      for(const item of first.items) found.set(item.id,item);
      // End-time order is not creation order: inspect every page before limiting to 100.
      for(let page=2;page<=first.pages;page+=4) {
        const batch=await Promise.all(Array.from({length:Math.min(4,first.pages-page+1)},(_,i)=>loadPage(page+i)));
        for(const result of batch) {
          if(result.pages!==first.pages) throw Error("Angebotsbestand hat sich geändert. Bitte Liste erneut laden.");
          for(const item of result.items) found.set(item.id,item);
        }
      }
      return catalogWindow([...found.values()]);
    },
    async oldest(): Promise<string> {
      let page = 1,
        pages = 1;
      do {
        const r = await call(
          "GetMyeBaySelling",
          `<ActiveList><Include>true</Include><Sort>StartTime</Sort><Pagination><EntriesPerPage>200</EntriesPerPage><PageNumber>${page}</PageNumber></Pagination></ActiveList>`,
        );
        pages = Number(r.ActiveList?.PaginationResult?.TotalNumberOfPages);
        if (!Number.isSafeInteger(pages) || pages < 0 || pages > 1000)
          throw Error("Unvollständige Pagination.");
        for (const summary of list<Data>(r.ActiveList?.ItemArray?.Item)) {
          const raw = await this.item(String(summary.ItemID));
          if (String(raw.Seller?.UserID ?? "") !== seller)
            throw Error("Verkäufer stimmt nicht überein.");
          if (
            raw.Site === "Germany" &&
            raw.SellingStatus?.ListingStatus === "Active"
          )
            return String(raw.ItemID);
        }
        page++;
      } while (page <= pages);
      throw Error("Kein aktives deutsches Angebot gefunden.");
    },
    async all() {
      const found = new Map<string, Listing>();
      let page = 1,
        pages = 1;
      do {
        const r = await call(
          "GetMyeBaySelling",
          `<ActiveList><Include>true</Include><Sort>StartTime</Sort><Pagination><EntriesPerPage>200</EntriesPerPage><PageNumber>${page}</PageNumber></Pagination></ActiveList>`,
        );
        if (!r.ActiveList?.PaginationResult)
          throw Error(
            "Unvollständige Pagination; bisheriger Bestand bleibt erhalten.",
          );
        pages = Number(r.ActiveList.PaginationResult.TotalNumberOfPages);
        if (!Number.isSafeInteger(pages) || pages < 0 || pages > 1000)
          throw Error("Ungültige Pagination.");
        for (const i of list<Data>(r.ActiveList.ItemArray?.Item)) {
          const l = normalize(i, seller);
          found.set(l.id, l);
        }
        page++;
      } while (page <= pages);
      return [...found.values()];
    },
  };
}
export function normalize(i: Data, seller: string): Listing {
  const price = money(i.SellingStatus?.CurrentPrice ?? i.StartPrice);
  return {
    id: String(i.ItemID ?? ""),
    seller: String(i.Seller?.UserID ?? seller),
    site: String(i.Site ?? "unknown"),
    title: String(i.Title ?? ""),
    sku: String(i.SKU ?? ""),
    started: String(i.ListingDetails?.StartTime ?? ""),
    priceCents: Number.isSafeInteger(price) ? price : 0,
    currency: String(
      i.SellingStatus?.CurrentPrice?.["@_currencyID"] ?? i.Currency ?? "",
    ),
    quantity:
      i.QuantityAvailable === undefined ? null : Number(i.QuantityAvailable),
    sold:
      i.SellingStatus?.QuantitySold === undefined
        ? null
        : Number(i.SellingStatus.QuantitySold),
    type: String(i.ListingType ?? ""),
    active: i.SellingStatus?.ListingStatus === "Active",
    variations: Boolean(i.Variations),
    management: "unknown",
    offers: "unknown",
    promotion: "unknown",
    views: null,
    ...(Number.isFinite(money(i.ListingDetails?.MinimumBestOfferPrice))
      ? { minOfferCents: money(i.ListingDetails.MinimumBestOfferPrice) }
      : {}),
    ...(Number.isFinite(money(i.ListingDetails?.BestOfferAutoAcceptPrice))
      ? { autoAcceptCents: money(i.ListingDetails.BestOfferAutoAcceptPrice) }
      : {}),
    thumbnail: list<string>(i.PictureDetails?.PictureURL)[0] ?? i.PictureDetails?.GalleryURL,
    firstSeen: new Date().toISOString(),
    predecessors: [],
  };
}
export function availableQuantity(i: Data): number | null {
  const total = i.Quantity;
  const sold = i.SellingStatus?.QuantitySold;
  if (total == null || sold == null || !/^\d+$/.test(String(total)) || !/^\d+$/.test(String(sold))) return null;
  const quantity = Number(total) - Number(sold);
  return Number.isSafeInteger(Number(total)) && Number.isSafeInteger(Number(sold)) && quantity >= 0
    ? quantity : null;
}
export function publicationPayload(i: Data): Payload {
  // First supported contract: single-item GTC listings using seller policies.
  const missing = missingRequiredData(i);
  if (missing.length)
    throw Error(`Pflichtdaten/Verkaufsrichtlinien fehlen: ${missing.join(", ")}. Bitte diese Angaben prüfen.`);
  const unsupported = [
    ...(i.ListingDuration !== "GTC" ? ["ListingDuration"] : []),
    ...[
      "ProductSafety",
      "Variations",
      "DiscountPriceInfo",
      "ListingEnhancement",
      "SubTitle",
    ].filter((k) => Boolean(i[k])),
    ...[
      "ShippingDiscountProfileID",
      "InternationalShippingDiscountProfileID",
    ].filter(
      (k) =>
        i.ShippingDetails?.[k] !== undefined &&
        String(i.ShippingDetails[k]) !== "0",
    ),
  ];
  if (unsupported.length)
    throw Error(`Nicht unterstützte Einstellungen: ${unsupported.join(", ")}.`);

  const special = [
    "ItemCompatibilityList",
    "Charity",
    "PickupInStoreDetails",
    "ShippingServiceCostOverrideList",
    "CustomPolicies",
    "ExtendedProducerResponsibility",
    "ConditionDescriptors",
    "VideoDetails",
  ].filter((k) => {
    if (
      k === "PickupInStoreDetails" &&
      i[k] &&
      typeof i[k] === "object" &&
      !Array.isArray(i[k]) &&
      Object.keys(i[k]).length === 1 &&
      Object.hasOwn(i[k], "AvailableForPickupInStore") &&
      // Availability returned by eBay is not copied as a fulfillment setting.
      // The user requested checking the actual shipping policies instead.
      [false, true, "false", "true"].includes(i[k].AvailableForPickupInStore)
    )
      return false;
    return Boolean(i[k]);
  });
  if (i.PrivateListing === "true") special.push("PrivateListing");
  if (special.length)
    throw Error(
      `Wesentliche Sondereinstellung noch nicht unterstützt: ${special.map((k) => `${k}[${typeof i[k] === "object" ? Object.keys(i[k]).join(",") : "value"}]`).join("; ")}.`,
    );
  const minimum = money(i.ListingDetails?.MinimumBestOfferPrice),
    accept = money(i.ListingDetails?.BestOfferAutoAcceptPrice);
  const offer = i.BestOfferDetails?.BestOfferEnabled;
  if (offer !== undefined && !["true", "false", true, false].includes(offer))
    throw Error("Preisvorschlagseinstellungen unklar.");
  const optional: Partial<Payload> = {};
  if (i.SecondaryCategory != null) {
    const categoryId = String(i.SecondaryCategory.CategoryID ?? "");
    if (!/^[1-9]\d*$/.test(categoryId))
      throw Error("Zweite eBay-Kategorie hat keine gültige Kennung.");
    optional.SecondaryCategory = { CategoryID: categoryId };
  }
  const regulatory = regulatoryPayload(i.Regulatory);
  if (regulatory !== undefined) optional.Regulatory = regulatory;
  if (i.InventoryTrackingMethod !== undefined) {
    if (!["SKU", "ItemID"].includes(i.InventoryTrackingMethod))
      throw Error("Bestandsverfolgung unklar.");
    optional.InventoryTrackingMethod = i.InventoryTrackingMethod;
  }
  if (i.TaxCategory) optional.TaxCategory = String(i.TaxCategory);
  if (i.ShipToLocations)
    optional.ShipToLocations = list<string>(i.ShipToLocations).map(String);
  if (i.VATDetails) {
    optional.VATDetails = {};
    for (const k of ["BusinessSeller", "RestrictedToBusiness"] as const)
      if (i.VATDetails[k] !== undefined) {
        if (!["true", "false", true, false].includes(i.VATDetails[k]))
          throw Error("Steuereinstellung unklar.");
        optional.VATDetails[k] = String(i.VATDetails[k]);
      }
    if (i.VATDetails.VATPercent !== undefined) {
      const v = String(i.VATDetails.VATPercent);
      if (!/^\d{1,2}(?:\.\d)?$/.test(v) || Number(v) > 27)
        throw Error("Mehrwertsteuersatz nicht unterstützt.");
      optional.VATDetails.VATPercent = v;
    }
  }
  if (i.AutoPay !== undefined) {
    if (!["true", "false", true, false].includes(i.AutoPay))
      throw Error("Zahlungseinstellung unklar.");
    optional.AutoPay = String(i.AutoPay);
  }
  if (i.Storefront) {
    optional.Storefront = {};
    for (const k of ["StoreCategoryID", "StoreCategory2ID"] as const)
      if (i.Storefront[k] !== undefined) {
        if (!/^\d+$/.test(String(i.Storefront[k])))
          throw Error("Shop-Kategorie ungültig.");
        optional.Storefront[k] = String(i.Storefront[k]);
      }
  }
  if (i.ProductListingDetails) {
    optional.ProductListingDetails = {
      IncludeeBayProductDetails: "false",
      IncludeStockPhotoURL: "false",
    };
    for (const k of ["EAN", "ISBN", "UPC", "ProductReferenceID"] as const)
      if (i.ProductListingDetails[k] !== undefined)
        optional.ProductListingDetails[k] = String(i.ProductListingDetails[k]);
    if (i.ProductListingDetails.BrandMPN) {
      const b = i.ProductListingDetails.BrandMPN;
      if (b.Brand && b.MPN)
        optional.ProductListingDetails.BrandMPN = {
          Brand: String(b.Brand),
          MPN: String(b.MPN),
        };
      else {
        const specifics = list<any>(i.ItemSpecifics.NameValueList);
        const represented = (names: string[], value: unknown) =>
          !value ||
          specifics.some(
            (x) =>
              names.includes(String(x.Name).toLowerCase()) &&
              list(x.Value).map(String).includes(String(value)),
          );
        if (
          !represented(["brand", "marke"], b.Brand) ||
          !represented(["mpn", "herstellernummer"], b.MPN)
        )
          throw Error(
            "Unvollständige Produktkennung ist nicht in Artikelmerkmalen gesichert.",
          );
      }
    }
  }
  if (
    optional.ProductListingDetails &&
    !["EAN", "ISBN", "UPC", "ProductReferenceID", "BrandMPN"].some(
      (k) => (optional.ProductListingDetails as any)[k] !== undefined,
    )
  )
    delete optional.ProductListingDetails;
  const offerSettings =
    offer !== undefined
      ? {
          BestOfferDetails: { BestOfferEnabled: String(offer) },
          ListingDetails: {
            ...(Number.isFinite(minimum)
              ? { MinimumBestOfferPrice: (minimum / 100).toFixed(2) }
              : {}),
            ...(Number.isFinite(accept)
              ? { BestOfferAutoAcceptPrice: (accept / 100).toFixed(2) }
              : {}),
          },
        }
      : {};
  const quantity = availableQuantity(i);
  if (quantity === null || quantity < 1) throw Error("Verfügbarer eBay-Bestand nicht eindeutig oder leer.");
  return {
    ...optional,
    ...offerSettings,
    Title: i.Title,
    Description: i.Description,
    SKU: i.SKU,
    Site: "Germany",
    Currency: "EUR",
    ListingType: "FixedPriceItem",
    ListingDuration: "GTC",
    Quantity: quantity,
    StartPrice: String(i.StartPrice?.["#text"] ?? i.StartPrice),
    PrimaryCategory: { CategoryID: String(i.PrimaryCategory.CategoryID) },
    ConditionID: String(i.ConditionID),
    ...(i.ConditionDescription
      ? { ConditionDescription: String(i.ConditionDescription) }
      : {}),
    ItemSpecifics: {
      NameValueList: list<Data>(i.ItemSpecifics.NameValueList).map((v) => ({
        Name: String(v.Name),
        Value: list<string>(v.Value).map(String),
      })),
    },
    PictureDetails: { PictureURL: list<string>(i.PictureDetails?.PictureURL) },
    Country: String(i.Country),
    Location: String(i.Location),
    PostalCode: String(i.PostalCode),
    DispatchTimeMax: String(i.DispatchTimeMax),
    SellerProfiles: {
      SellerShippingProfile: {
        ShippingProfileID: String(
          i.SellerProfiles.SellerShippingProfile.ShippingProfileID,
        ),
      },
      SellerReturnProfile: {
        ReturnProfileID: String(
          i.SellerProfiles.SellerReturnProfile.ReturnProfileID,
        ),
      },
      SellerPaymentProfile: {
        PaymentProfileID: String(
          i.SellerProfiles.SellerPaymentProfile.PaymentProfileID,
        ),
      },
    },
  };
}
