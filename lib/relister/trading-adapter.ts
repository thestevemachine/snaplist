import { sunglassesShippingProfile } from "../ebay/sunglasses-shipping";
import sharp from "sharp";
import { XMLBuilder } from "fast-xml-parser";
import { assertTradingSuccess, tradingCall, list, xml } from "../ebay/trading";
import { uploadOnePhoto } from "../ebay/photo-upload";
import { availableQuantity, normalize, publicationPayload } from "./ebay";
import { fetchImage, publishableImages } from "./images";
import { secureBackup, restoreImages, secureRecoveryPackage, type BackupStorage } from "./backup";
import { completeRequiredData, profileFields, type RequiredDataSource } from "./required-data";
import {
  digest,
  TemporaryError,
  ReconciliationPending,
  AuthorizationError,
  type Adapter,
} from "./engine";
import {
  exclusions,
  type Backup,
  type Listing,
  type Payload,
  type Row,
} from "./domain";
export type RawItem = Record<string, any>;
export type TradingCall = (
  call:
    | "GetItem"
    | "GetUser"
    | "GetMyeBaySelling"
    | "GetBestOffers"
    | "VerifyAddFixedPriceItem"
    | "EndFixedPriceItem"
    | "AddFixedPriceItem",
  body: string,
) => Promise<any>;
export type RiskEvidence = {
  management: Listing["management"];
  offers: Listing["offers"];
  promotion: Listing["promotion"];
};
export function payloadXml(payload: Payload, uuid?: string) {
  return new XMLBuilder({ ignoreAttributes: false }).build({
    Item: {
      ...payload,
      ...(payload.SecondaryCategory ? { CategoryMappingAllowed: false } : {}),
      ...(uuid ? { UUID: uuid, ApplicationData: uuid } : {}),
    },
  });
}
const canonical = (x: any): any =>
  Array.isArray(x)
    ? x.map(canonical)
    : x && typeof x === "object"
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, canonical(x[k])]),
        )
      : String(x ?? "");
// Business-policy identifiers are authoritative for policy-managed terms.
// eBay expands those terms into response metadata which may vary in order or
// defaults. Do not compare those generated copies when both policy IDs match.
const policyComparable = (value: any, other: any): any => {
  if (!value || typeof value !== "object") return value;
  const result = { ...value };
  const same = (kind: string, field: string) => {
    const a = value.SellerProfiles?.[kind]?.[field];
    const b = other?.SellerProfiles?.[kind]?.[field];
    return (
      a !== undefined &&
      a !== null &&
      String(a) !== "" &&
      String(a) !== "0" &&
      String(a) === String(b)
    );
  };
  if (same("SellerShippingProfile", "ShippingProfileID")) {
    delete result.ShippingDetails;
    delete result.ShipToLocations;
    // Handling time is part of this same shipping policy too. GetItem can
    // return a generated/default value that differs from the Add request.
    delete result.DispatchTimeMax;
  }
  if (same("SellerReturnProfile", "ReturnProfileID"))
    delete result.ReturnPolicy;
  if (same("SellerPaymentProfile", "PaymentProfileID")) {
    delete result.PaymentMethods;
    delete result.PaymentInstructions;
  }
  if (value.SellerProfiles) {
    result.SellerProfiles = { ...value.SellerProfiles };
    for (const [kind, id, name] of [
      ["SellerShippingProfile", "ShippingProfileID", "ShippingProfileName"],
      ["SellerReturnProfile", "ReturnProfileID", "ReturnProfileName"],
      ["SellerPaymentProfile", "PaymentProfileID", "PaymentProfileName"],
    ]) {
      if (same(kind, id)) {
        result.SellerProfiles[kind] = { ...value.SellerProfiles[kind] };
        delete result.SellerProfiles[kind][name];
      }
    }
  }
  return result;
};
// All side effects are injected, tested and guarded by a separate server grant.
// Construction alone never grants permission to end/create.
const settings = (raw: RawItem) =>
  Object.fromEntries(
    [
      "ShippingDetails",
      "ReturnPolicy",
      "SellerProfiles",
      "PaymentMethods",
      "PaymentInstructions",
      "AutoPay",
      "ShipToLocations",
      "VATDetails",
      "Regulatory",
    ]
      .filter((k) => raw[k] !== undefined)
      .map((k) => [k, raw[k]]),
  );
export class TradingAdapter implements Adapter {
  private mismatches: string[] = [];
  private sources = new Map<string, RequiredDataSource>();
  useSource(listing: Listing, backup?: Backup, note?: (message: string) => void) {
    if (listing.seller !== this.seller) throw Error("Kontokonflikt bei gespeicherten Artikeldaten.");
    this.sources.set(listing.id, { listing, backup, note });
  }
  comparisonDetails() {
    return this.mismatches;
  }
  constructor(
    private account: string,
    private seller: string,
    private call: TradingCall,
    private storage: BackupStorage,
    private evidence: (id: string, raw: RawItem) => Promise<RiskEvidence>,
    private upload: (
      image: { mediaType: string; data: string },
      name: string,
    ) => Promise<string>,
    private download: typeof fetchImage = fetchImage,
    private improveTitle: (title: string) => Promise<string> = async (title) => title,
    private defaults?: (raw: RawItem) => Promise<RawItem>,
    private shippingPolicy?: (payload: Payload, target: number) => Promise<Payload>,
  ) {}
  private async raw(id: string) {
    if (!/^\d{6,20}$/.test(id)) throw Error("Ungültige Artikelnummer.");
    const r = await this.call(
      "GetItem",
      `<ItemID>${xml(id)}</ItemID><DetailLevel>ReturnAll</DetailLevel><IncludeItemSpecifics>true</IncludeItemSpecifics>`,
    );
    assertTradingSuccess(r);
    if (!r.Item) throw Error("Angebot fehlt.");
    if (
      String(r.Item.Seller?.UserID ?? "").trim().toLowerCase() !== this.seller.trim().toLowerCase() ||
      r.Item.Site !== "Germany"
    )
      throw Error("Verkäufer/Marktplatz stimmt nicht überein.");
    const source = this.sources.get(id);
    let item = completeRequiredData(r.Item as RawItem, source);
    if (this.defaults && (!String(item.DispatchTimeMax ?? "").trim() ||
        profileFields.some(([kind, field]) => !String(item.SellerProfiles?.[kind]?.[field] ?? "").trim()))) {
      const before = item;
      item = await this.defaults(item);
      const added = [...profileFields.map(([kind, field]) => ({
        name: field, before: before.SellerProfiles?.[kind]?.[field], after: item.SellerProfiles?.[kind]?.[field],
      })), { name: "DispatchTimeMax", before: before.DispatchTimeMax, after: item.DispatchTimeMax }]
        .filter(field => !String(field.before ?? "").trim() && String(field.after ?? "").trim()).map(field => field.name);
      if (added.length) source?.note?.(`Fehlende Angaben aus den aktuellen eBay-Verkaufsrichtlinien ergänzt: ${added.join(", ")}.`);
    }
    return item;
  }
  async read(id: string) {
    const raw = await this.raw(id),
      l = normalize(raw, "");
    l.quantity = availableQuantity(raw);
    let blockingReason: string | undefined;
    try {
      publicationPayload(raw);
    } catch (e) {
      blockingReason =
        e instanceof Error ? e.message : "Nicht unterstützte Einstellungen.";
    }
    return {
      ...l,
      // After End, GetItem is the authoritative stock/sale/status check.
      // Active-offer probes can reject ended items with 20140; they cannot
      // establish eligibility and are not needed for the recovery checks.
      ...(l.active
        ? await this.evidence(id, raw)
        : {
            management: "unknown" as const,
            offers: "unknown" as const,
            promotion: "unknown" as const,
          }),
      ...(blockingReason ? { blockingReason } : {}),
    };
  }
  async backup(row: Row, account: string) {
    if (account !== this.account) throw Error("Kontokonflikt.");
    const raw = await this.raw(row.listing.id),
      current = await this.read(row.listing.id),
      listing = {
        ...current,
        firstSeen: row.listing.firstSeen,
        predecessors: row.listing.predecessors,
        lastRenewed: row.listing.lastRenewed,
      };
    if (listing.priceCents !== row.originalCents)
      throw Error("Preis seit Vorschau geändert.");
    const payload = publicationPayload(raw);
    if (payload.Quantity !== listing.quantity ||
        Number(raw.SellingStatus?.QuantitySold) !== listing.sold)
      throw Error("Bestand oder Verkäufe haben sich während der Sicherung geändert.");
    return secureBackup(
      {
        account,
        rowId: (row as Row & { backupNamespace?: string }).backupNamespace ?? row.id,
        seller: this.seller,
        listing,
        payload,
        targetCents: row.targetCents,
        settingsSnapshot: settings(raw),
      },
      this.storage,
      this.download,
    );
  }
  async assertSnapshot(backup: Backup) {
    await restoreImages(backup, this.storage);
    const raw = await this.raw(backup.listing.id);
    if (
      digest(canonical(publicationPayload(raw))) !==
        digest(canonical(backup.payload)) ||
      digest(canonical(settings(raw))) !==
        digest(canonical(backup.settingsSnapshot ?? {}))
    )
      throw Error(
        "Angebots-/Versand-/Rückgabeeinstellungen seit Sicherung geändert.",
      );
  }
  async prepare(backup: Backup, target: number): Promise<Payload> {
    const outgoing = this.shippingPolicy ? await this.shippingPolicy(backup.payload, target) : backup.payload;
    if (outgoing.SellerProfiles.SellerShippingProfile.ShippingProfileID !== backup.payload.SellerProfiles.SellerShippingProfile.ShippingProfileID)
      this.sources.get(backup.listing.id)?.note?.("Versandprofil für Sonnenbrillen ab 200 € automatisch gewählt: 3 Sobri 200€ ohne Speed Pack.");
    const checked = await publishableImages(await restoreImages(backup, this.storage)),
      images = checked.images,
      urls: string[] = [],
      title = await this.improveTitle(backup.payload.Title);
    if (checked.omitted.length) this.sources.get(backup.listing.id)?.note?.(
      `eBay-Platzhalter für nicht verfügbare Bilder ausgelassen (Bild ${checked.omitted.join(", ")}); ${images.length} große Originalfotos werden verwendet. Original-Bildsicherung bleibt vollständig erhalten.`);

    for (let i = 0; i < images.length; i++)
      urls.push(
        await this.upload(images[i], `relister-${backup.digest}-${i}.jpg`),
      );
    return {
      ...outgoing,
      Title: title,
      StartPrice: (target / 100).toFixed(2),
      PictureDetails: { PictureURL: urls },
    };
  }
  async verify(
    backup: Backup,
    target: number,
    payload?: Payload,
    uuid?: string,
  ) {
    if (!payload) throw Error("Wiederhergestellter Bildpayload fehlt.");
    const r = await this.call(
      "VerifyAddFixedPriceItem",
      payloadXml(payload, uuid),
    );
    assertTradingSuccess(r);
    if (payload.SecondaryCategory && list<any>(r.Errors).some((warning) =>
      /categor|kategor/i.test([warning.ShortMessage, warning.LongMessage,
        ...list<any>(warning.ErrorParameters).map((parameter) => parameter.Value)].join(" ")),
    )) throw Error("eBay meldet bei der Vorprüfung ein Problem mit den beiden Kategorien.");
    const fees = list<any>(r.Fees?.Fee);
    if (!fees.length) throw Error("Gebührenangabe fehlt.");
    let feeCents = 0;
    for (const fee of fees) {
      const amount = String(fee.Fee?.["#text"] ?? fee.Fee ?? "");
      if (
        !/^\d+(?:\.\d{1,2})?$/.test(amount) ||
        (fee.Fee?.["@_currencyID"] && fee.Fee["@_currencyID"] !== "EUR")
      )
        throw Error("Gebühren nicht eindeutig in EUR.");
      const [a, b = ""] = amount.split(".");
      feeCents += Number(a) * 100 + Number(b.padEnd(2, "0"));
    }
    return { feeCents };
  }
  async secureRecovery(row: Row, job: import("./domain").Job) {
    return secureRecoveryPackage(row, job, this.storage);
  }
  async end(id: string) {
    const raw = await this.raw(id);
    if (raw.SellingStatus?.ListingStatus !== "Active")
      throw Error("Angebot ist nicht aktiv.");
    const r = await this.call(
      "EndFixedPriceItem",
      `<ItemID>${xml(id)}</ItemID><EndingReason>NotAvailable</EndingReason>`,
    );
    assertTradingSuccess(r);
  }
  async ended(id: string) {
    const raw = await this.raw(id);
    return (
      ["Ended", "Completed"].includes(raw.SellingStatus?.ListingStatus)
    );
  }
  async reconcile(uuid: string, context?: Parameters<Adapter["reconcile"]>[1]): Promise<string | null | "unknown"> {
    // Never use an absent result as permission to publish again. Only matching
    // SKUs need expensive GetItem calls; confirm UUID AND actual active status.
    if (!context?.sku || !/^[A-F0-9]{32}$/.test(uuid)) return "unknown";
    // eBay's global seller UUID prevents a second creation. Explicit recovery
    // can replay the immutable request instead of scanning thousands of items.
    if (context.retrySameUuid && !(context.progress?.matches?.length))
      return context.retrySameUuid();
    if (context.progress?.matches?.length === 1) {
      const existing = await this.raw(context.progress.matches[0]);
      if (existing.SellingStatus?.ListingStatus === "Active" &&
          String(existing.SKU ?? "") === context.sku &&
          [uuid, `snaplist-relister:${uuid}`].includes(String(existing.ApplicationData ?? "")))
        return String(existing.ItemID);
    }
    let page = context.progress?.page ?? 1;
    const matches = new Set(context.progress?.matches ?? []);
    for (let scanned = 0; scanned < 5; scanned++) {
      const r = await this.call("GetMyeBaySelling",
        `<ActiveList><Include>true</Include><Pagination><EntriesPerPage>200</EntriesPerPage><PageNumber>${page}</PageNumber></Pagination></ActiveList>`);
      assertTradingSuccess(r);
      const pages = Number(r.ActiveList?.PaginationResult?.TotalNumberOfPages);
      if (!Number.isSafeInteger(pages) || pages < 0 || pages > 1000) return "unknown";
      for (const item of list<any>(r.ActiveList?.ItemArray?.Item)) {
        if (String(item.SKU ?? "") !== context.sku &&
            ![uuid, `snaplist-relister:${uuid}`].includes(String(item.ApplicationData ?? ""))) continue;
        const id = String(item.ItemID);
        if (!/^\d{6,20}$/.test(id)) throw Error("Ungültige Artikelnummer.");
        const detail = await this.call("GetItem",
          `<ItemID>${xml(id)}</ItemID><DetailLevel>ReturnAll</DetailLevel><IncludeItemSpecifics>true</IncludeItemSpecifics>`);
        assertTradingSuccess(detail);
        const raw = detail.Item;
        if (!raw) throw Error("Angebot fehlt.");
        if (String(raw.Seller?.UserID ?? "").trim().toLowerCase() !== this.seller.trim().toLowerCase())
          throw Error("Verkäufer stimmt nicht überein.");
        // Same-SKU international offers are not German recovery candidates.
        // Keep the strict Germany guard on every source/end/create operation.
        if (raw.Site !== "Germany") continue;
        if (raw.SellingStatus?.ListingStatus === "Active" &&
            [uuid, `snaplist-relister:${uuid}`].includes(String(raw.ApplicationData ?? "")))
          matches.add(String(raw.ItemID));
      }
      if (page >= pages) {
        // A later delayed eBay update can be detected by the next bounded scan.
        await context.checkpoint({ page: 1, matches: [] });
        return matches.size === 1 ? [...matches][0] : matches.size === 0 && context.retrySameUuid ? await context.retrySameUuid() : "unknown";
      }
      page++;
      await context.checkpoint({ page, matches: [...matches] });
    }
    throw new ReconciliationPending("Gespeicherten eBay-Abgleich auf der nächsten Bestandsseite fortsetzen.");
  }
  async create(payload: Payload, uuid: string) {
    if (
      payload.Site !== "Germany" ||
      payload.Currency !== "EUR" ||
      !Number.isSafeInteger(payload.Quantity) || payload.Quantity < 1 ||
      payload.ListingType !== "FixedPriceItem"
    )
      throw Error(
        "Veröffentlichungspayload nicht für deutsches Festpreisangebot geeignet.",
      );
    if (!/^[A-F0-9]{32}$/.test(uuid))
      throw Error("Wiederholungskennung ungültig.");
    const r = await this.call("AddFixedPriceItem", payloadXml(payload, uuid));
    const duplicate = list<any>(r.Errors).find(error => String(error.ErrorCode) === "488" && error.SeverityCode === "Error");
    if (duplicate) {
      const parameters = list<any>(duplicate.ErrorParameters);
      const fromThisApp = parameters.find(p => String(p["@_ParamID"]) === "0")?.Value;
      const id = String(parameters.find(p => String(p["@_ParamID"]) === "1")?.Value ?? "");
      if (String(fromThisApp) !== "1" || !/^\d{6,20}$/.test(id))
        throw Error("eBay-Doppelkennung konnte nicht eindeutig zugeordnet werden.");
      const existing = await this.raw(id);
      if (existing.SellingStatus?.ListingStatus !== "Active" ||
          String(existing.SKU ?? "") !== String(payload.SKU ?? "") ||
          ![uuid, `snaplist-relister:${uuid}`].includes(String(existing.ApplicationData ?? "")))
        throw Error("Angebot zur eBay-Erstellungskennung nicht sicher aktiv bestätigt.");
      return id;
    }
    assertTradingSuccess(r);
    if (!/^\d{6,20}$/.test(String(r.ItemID ?? "")))
      throw new TemporaryError(
        "Erstellungsantwort enthält keine eindeutige Artikelnummer.",
      );
    return String(r.ItemID);
  }
  async compare(id: string, backup: Backup, target: number, payload?: Payload) {
    this.mismatches = [];
    const actual = await this.read(id);
    const checks: [string, boolean][] = [
      ["Verkäufer", actual.seller.trim().toLowerCase() === this.seller.trim().toLowerCase()],
      ["Marktplatz", actual.site === "Germany"],
      ["Aktiv", actual.active],
      ["Preis", actual.priceCents === target],
      ["Bestand", actual.quantity === (payload ?? backup.payload).Quantity],
      ["Währung", actual.currency === "EUR"],
    ];
    this.mismatches = checks.filter(([, matches]) => !matches).map(([field]) => field);
    if (this.mismatches.length) return false;
    const raw = await this.raw(id);
    const fields = publicationPayload(raw);
    const expected = { ...(payload ?? {
      ...backup.payload,
      StartPrice: (target / 100).toFixed(2),
    }) };
    // GetItem adds blank lines around document wrapper tags. Preserve the full
    // body markup, text, attributes, links and images; normalize only whitespace
    // adjacent to html/head/body tags, never between inline content elements.
    const descriptionFrame = (value: string) => value.trim()
      .replace(/\s*(<\/?(?:html|head|body)\b[^>]*>)\s*/gi, "$1");
    fields.Description = descriptionFrame(fields.Description);
    expected.Description = descriptionFrame(expected.Description);
    // eBay may return 73.8 or 45 while our request uses 73.80 or 45.00.
    // Normalize only equivalent, valid money values; the live price was also
    // checked in cents above. Different or malformed prices must still fail.
    const pricePattern = /^\d+(?:\.\d{1,2})?$/;
    if (pricePattern.test(fields.StartPrice) && pricePattern.test(expected.StartPrice) &&
        Number(fields.StartPrice) === Number(expected.StartPrice)) {
      fields.StartPrice = expected.StartPrice;
    }
    const diff = (a: any, b: any, path: string) => {
      if (digest(canonical(a)) === digest(canonical(b))) return;
      if (this.mismatches.length >= 16) return;
      if (a && b && typeof a === "object" && typeof b === "object") {
        for (const key of new Set([...Object.keys(a), ...Object.keys(b)]))
          diff(a[key], b[key], `${path}.${key}`);
      } else this.mismatches.push(path);
    };
    // The owner explicitly authorized this one shipping-policy substitution.
    // Compare the new policy ID and all other original settings normally.
    let expectedSnapshot = backup.settingsSnapshot;
    const approvedShipping = sunglassesShippingProfile(this.seller, [expected.PrimaryCategory.CategoryID, expected.SecondaryCategory?.CategoryID], target);
    if (expectedSnapshot && approvedShipping && expected.SellerProfiles.SellerShippingProfile.ShippingProfileID === approvedShipping)
      expectedSnapshot = { ...expectedSnapshot, SellerProfiles: { ...(expectedSnapshot.SellerProfiles as any), SellerShippingProfile: { ShippingProfileID: approvedShipping } } };
    const actualFields = policyComparable(fields, expected),
      expectedFields = policyComparable(expected, fields),
      actualSettings = policyComparable(settings(raw), expectedSnapshot),
      expectedSettings = policyComparable(
        expectedSnapshot,
        settings(raw),
      );
    diff(actualFields, expectedFields, "Angebot");
    if (backup.settingsSnapshot)
      diff(actualSettings, expectedSettings, "Einstellungen");
    const matches =
      digest(canonical(actualFields)) === digest(canonical(expectedFields)) &&
      (!backup.settingsSnapshot ||
        digest(canonical(actualSettings)) ===
          digest(canonical(expectedSettings)));
    if (!matches && !this.mismatches.length) this.mismatches.push("Struktur");
    return matches;
  }
}
export function productionTransport(token: string): TradingCall {
  return async (call, body) => {
    let result;
    try {
      result = await tradingCall(token, call, body);
    } catch (error) {
      if ([401, 403].includes(Number((error as any)?.httpStatus)))
        throw new AuthorizationError("eBay-Autorisierung abgelaufen.");
      throw new TemporaryError(
        "eBay-Antwort ausgeblieben; Abgleich erforderlich.",
      );
    }
    const codes = list(result.Errors).map((e) => String(e.ErrorCode));
    if (codes.some((c) => ["931", "932"].includes(c)))
      throw new AuthorizationError("eBay-Autorisierung abgelaufen.");
    const errors = list(result.Errors).filter(error => error.SeverityCode === "Error");
    if (errors.some(error => ["248", "10007"].includes(String(error.ErrorCode))))
      throw new TemporaryError("Vorübergehender eBay-Serverfehler; bestätigten Status vor Wiederholung abgleichen.");
    if (codes.includes("21919144"))
      throw new TemporaryError("eBay-Aufruflimit erreicht.");
    return result;
  };
}
export function productionUpload(token: string) {
  return async (image: { mediaType: string; data: string }, name: string) => {
    const source = sharp(Buffer.from(image.data, "base64"), { limitInputPixels: 40_000_000 });
    const { width, height } = await source.metadata();
    if (!width || !height)
      throw Error("Auflösung des eBay-Bildes konnte nicht geprüft werden.");
    if (Math.max(width, height) < 500)
      throw Error(`eBay-Bild auch in der größten verfügbaren Version zu klein (${width} × ${height} px). Bitte ein größeres Originalfoto verwenden.`);
    const r = await uploadOnePhoto(token, image, name);
    if (!r.url) {
      const message =
        r.error ?? "Bild-Wiederherstellung bei eBay fehlgeschlagen.";
      if (/HTTP (401|403)\b/.test(message))
        throw new AuthorizationError(message);
      if (r.retryable) throw new TemporaryError(message);
      throw Error(message);
    }
    return r.url;
  };
}
