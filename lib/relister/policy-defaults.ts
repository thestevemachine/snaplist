import { boundedFetch } from "../network";
import { EBAY_ACC_BASE } from "../ebay/config";
import { fetchTradingOptions } from "../ebay/trading-options";
import { profileFields } from "./required-data";

// Read existing eBay policies only. Ambiguous choices remain explicit missing
// fields; do not invent commercial terms or select another seller's policy.
export function policyDefaults(token: string, seller: string) {
  let options: ReturnType<typeof fetchTradingOptions> | undefined;
  const handling = new Map<string, Promise<string | undefined>>();
  return async (raw: Record<string, any>) => {
    const result = structuredClone(raw);
    const missing = profileFields.filter(([kind, field]) => !String(result.SellerProfiles?.[kind]?.[field] ?? "").trim());
    if (missing.length) {
      const policies = await (options ??= fetchTradingOptions(token));
      if (policies.sellerName !== seller) throw Error("Verkäuferkonto der Verkaufsrichtlinien stimmt nicht überein.");
      for (const [kind, field] of missing) {
        const candidates = policies[kind === "SellerShippingProfile" ? "fulfillment" : kind === "SellerReturnProfile" ? "returns" : "payment"];
        if (candidates.length !== 1) continue;
        result.SellerProfiles ??= {};
        result.SellerProfiles[kind] = { ...result.SellerProfiles[kind], [field]: candidates[0].id };
      }
    }
    const id = String(result.SellerProfiles?.SellerShippingProfile?.ShippingProfileID ?? "");
    if (!String(result.DispatchTimeMax ?? "").trim() && /^[1-9]\d*$/.test(id)) {
      let pending = handling.get(id);
      if (!pending) {
        pending = (async () => {
          const response = await boundedFetch(`${EBAY_ACC_BASE}/fulfillment_policy/${encodeURIComponent(id)}`, {
            cache: "no-store", redirect: "error",
            headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
          });
          if (!response.ok) throw Error("Bearbeitungszeit der eBay-Versandrichtlinie konnte nicht geladen werden. Bitte erneut prüfen.");
          const policy = await response.json();
          if (String(policy.fulfillmentPolicyId) !== id || policy.marketplaceId !== "EBAY_DE")
            throw Error("Versandrichtlinie stimmt nicht mit dem deutschen Angebot überein.");
          const duration = policy.handlingTime;
          if (duration?.unit !== "DAY" || duration.value == null || !/^\d+$/.test(String(duration.value))) return undefined;
          return String(duration.value);
        })();
        handling.set(id, pending);
      }
      const value = await pending;
      if (value !== undefined) result.DispatchTimeMax = value;
    }
    return result;
  };
}
