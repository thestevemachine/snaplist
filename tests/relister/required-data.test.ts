import { describe, expect, it, vi } from "vitest";
import { completeRequiredData, missingRequiredData } from "../../lib/relister/required-data";
import { publicationPayload } from "../../lib/relister/ebay";
import { sampleListing, samplePayload } from "../../lib/relister/simulation";
import { TradingAdapter } from "../../lib/relister/trading-adapter";
import type { Backup } from "../../lib/relister/domain";

const id = "278075049231";
const listing = sampleListing(id);
function source() {
  const payload = samplePayload(id);
  const backup = { listing, payload, images: [], version: 1, digest: "saved", createdAt: "2026-11-25T12:00:00Z" } as Backup;
  return { raw: { ...structuredClone(payload), ItemID: id, Seller: { UserID: listing.seller },
    Quantity: 4, SellingStatus: { QuantitySold: 1, ListingStatus: "Active", CurrentPrice: "49.99" } } as Record<string, any>, backup };
}
describe("complete required listing data", () => {
  it("recovers intermittent missing fields from the same item's backup, without changing live stock", () => {
    const { raw, backup } = source();
    delete raw.DispatchTimeMax;
    delete raw.Description;
    delete raw.SellerProfiles.SellerReturnProfile;
    const note = vi.fn();
    const result = completeRequiredData(raw, { listing, backup, note });
    expect(missingRequiredData(result)).toEqual([]);
    expect(result.Description).toBe(backup.payload.Description);
    expect(result.DispatchTimeMax).toBe("2");
    expect(result.Quantity).toBe(4);
    expect(result.SellingStatus.QuantitySold).toBe(1);
    expect(publicationPayload(result).Quantity).toBe(3);
    expect(raw.DispatchTimeMax).toBeUndefined();
    expect(note).toHaveBeenCalledWith(expect.stringContaining("DispatchTimeMax"));
  });
  it("does not overwrite manual edits, sale/status data or unknown product and safety facts", () => {
    const { raw, backup } = source();
    raw.Title = "Manuell geändert";
    raw.DispatchTimeMax = "0";
    delete raw.SellingStatus.QuantitySold;
    const result = completeRequiredData(raw, { listing, backup });
    expect(result.Title).toBe("Manuell geändert");
    expect(result.DispatchTimeMax).toBe("0");
    expect(result.SellingStatus.QuantitySold).toBeUndefined();
    expect(result.Regulatory).toBeUndefined();
    expect(() => publicationPayload(result)).toThrow("Bestand");
  });
  it.each(["item", "seller", "backup"])("never borrows a different %s", (different) => {
    const { raw, backup } = source();
    delete raw.ConditionID;
    if (different === "item") raw.ItemID = "278077472781";
    if (different === "seller") raw.Seller.UserID = "other-seller";
    if (different === "backup") backup.listing = { ...listing, id: "278077472781" };
    expect(completeRequiredData(raw, { listing, backup }).ConditionID).toBeUndefined();
  });
  it("does not borrow handling time from a different shipping policy", () => {
    const { raw, backup } = source();
    delete raw.DispatchTimeMax;
    raw.SellerProfiles.SellerShippingProfile.ShippingProfileID = "different-policy";
    expect(completeRequiredData(raw, { listing, backup }).DispatchTimeMax).toBeUndefined();
  });
  it("can construct a factual description and recover SKU from this source catalog entry", () => {
    const { raw } = source();
    delete raw.Description;
    delete raw.SKU;
    raw.Title = "Brille <braun> & Metall";
    raw.ConditionDescription = "Ungetragen; ohne Etui";
    const result = completeRequiredData(raw, { listing });
    expect(result.Description).toBe("<p>Brille &lt;braun&gt; &amp; Metall</p><p>Ungetragen; ohne Etui</p>");
    expect(result.SKU).toBe(listing.sku);
  });
  it("reports exact unresolved fields before ending instead of a generic error", () => {
    const { raw } = source();
    delete raw.ConditionID;
    delete raw.SellerProfiles.SellerPaymentProfile;
    expect(() => publicationPayload(raw)).toThrow(/ConditionID.*PaymentProfileID/);
  });
  it("integrates completion into every adapter read and calls current policy defaults only when needed", async () => {
    const { raw, backup } = source();
    const call = vi.fn(async () => ({ Ack: "Success", Item: raw }));
    const defaults = vi.fn(async (item) => item);
    const note = vi.fn();
    const adapter = new TradingAdapter("account", listing.seller, call,
      { put: async () => {}, get: async () => Buffer.alloc(0) },
      async () => ({ management: "trading", offers: "clear", promotion: "clear" }),
      async () => "", undefined, undefined, defaults);
    adapter.useSource(listing, backup, note);
    delete raw.DispatchTimeMax;
    delete raw.Description;
    expect((await adapter.read(id)).blockingReason).toBeUndefined();
    expect(defaults).not.toHaveBeenCalled();
    expect(note).toHaveBeenCalled();
    raw.SellerProfiles.SellerShippingProfile.ShippingProfileID = "12345";
    defaults.mockImplementationOnce(async item => ({ ...item, DispatchTimeMax: "3" }));
    expect((await adapter.read(id)).blockingReason).toBeUndefined();
    expect(defaults).toHaveBeenCalledOnce();
    expect(call.mock.calls.length).toBe(2);
  });
});
