import { beforeEach, expect, it, vi } from "vitest";
const options = vi.hoisted(() => ({ fetch: vi.fn(), policies: vi.fn() }));
vi.mock("../../lib/network", () => ({ boundedFetch: options.fetch }));
vi.mock("../../lib/ebay/trading-options", () => ({ fetchTradingOptions: options.policies }));
import { policyDefaults } from "../../lib/relister/policy-defaults";
beforeEach(() => vi.resetAllMocks());
it("uses a single existing policy per kind and reads the exact handling time, including zero", async () => {
  options.policies.mockResolvedValue({ sellerName: "seller", fulfillment: [{ id: "123" }], payment: [{ id: "456" }], returns: [{ id: "789" }] });
  options.fetch.mockResolvedValue({ ok: true, json: async () => ({ fulfillmentPolicyId: "123", marketplaceId: "EBAY_DE", handlingTime: { unit: "DAY", value: 0 } }) });
  const complete = policyDefaults("not-a-real-token", "seller");
  const result = await complete({ Title: "Brille" });
  expect(result).toMatchObject({ DispatchTimeMax: "0", SellerProfiles: {
    SellerShippingProfile: { ShippingProfileID: "123" }, SellerPaymentProfile: { PaymentProfileID: "456" }, SellerReturnProfile: { ReturnProfileID: "789" },
  } });
  await complete({ Title: "Brille" });
  expect(options.policies).toHaveBeenCalledOnce();
  expect(options.fetch).toHaveBeenCalledOnce();
});
it("leaves ambiguous policies missing and refuses another seller", async () => {
  options.policies.mockResolvedValue({ sellerName: "seller", fulfillment: [{ id: "1" }, { id: "2" }], payment: [], returns: [] });
  expect((await policyDefaults("token", "seller")({})).SellerProfiles).toBeUndefined();
  await expect(policyDefaults("token", "other")({})).rejects.toThrow("Verkäuferkonto");
});
it("does not accept handling time from a different policy or marketplace", async () => {
  options.fetch.mockResolvedValue({ ok: true, json: async () => ({ fulfillmentPolicyId: "456", marketplaceId: "EBAY_DE", handlingTime: { unit: "DAY", value: 2 } }) });
  await expect(policyDefaults("token", "seller")({ SellerProfiles: { SellerShippingProfile: { ShippingProfileID: "123" }, SellerReturnProfile: { ReturnProfileID: "7" }, SellerPaymentProfile: { PaymentProfileID: "8" } } })).rejects.toThrow("Versandrichtlinie");
});
it("preserves complete original fields without any account API request", async () => {
  const raw = { DispatchTimeMax: "1", SellerProfiles: { SellerShippingProfile: { ShippingProfileID: "123" }, SellerReturnProfile: { ReturnProfileID: "7" }, SellerPaymentProfile: { PaymentProfileID: "8" } } };
  expect(await policyDefaults("token", "seller")(raw)).toEqual(raw);
  expect(options.fetch).not.toHaveBeenCalled();
  expect(options.policies).not.toHaveBeenCalled();
});
