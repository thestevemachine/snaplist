import { apiPost } from "./api-client";
import { cacheShopPreferences, hasShopPreferences, readShopPreferences, shopPreferencesSchema, type ShopPreferences } from "./shop-preferences";
import type { AccountOptions } from "./ebay/publish";

export async function persistShopPreferences(sellerKey: string, settings: ShopPreferences, migrate = false) {
  const response = await apiPost("/api/shop-preferences", { sellerKey, settings, action: migrate ? "migrate" : "save" });
  const result = await response.json();
  if (!response.ok || !result.ok) throw Error(result.error || "Shop-Vorgaben konnten nicht gespeichert werden.");
  return shopPreferencesSchema.parse(result.settings);
}
export async function restoreShopPreferences(options: AccountOptions, active: () => boolean) {
  const seller = options.sellerKey;
  if (!seller) return;
  if (options.shopPreferencesUnavailable) throw Error("Deine gespeicherten Shop-Vorgaben konnten nicht geladen werden. Bitte Konto und Vorgaben erneut laden.");
  let settings = options.shopPreferences;
  if (settings === null) {
    // First upgrade on an existing device: migrate only when no account copy exists.
    let local: ShopPreferences | undefined;
    try { local = readShopPreferences(seller); } catch { /* never replace a good account copy with malformed local data */ }
    if (local && hasShopPreferences(local)) settings = await persistShopPreferences(seller, local, true);
  }
  if (!active()) throw Error("eBay connection changed. Reload policies.");
  if (settings) { cacheShopPreferences(seller, settings); options.shopPreferences = settings; }
}
