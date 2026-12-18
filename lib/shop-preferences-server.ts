import { accountDb } from "./accounts/server";
import { currentAccount } from "./accounts/context";
import { shopPreferencesSchema, validPolicyDefaults, policyFields, type ShopPreferences } from "./shop-preferences";
import type { AccountOptions } from "./ebay/publish";

function identity(sellerKey: string) {
  const account = currentAccount();
  if (!account || !/^[a-f0-9]{64}$/.test(sellerKey)) throw Error("Bestätigtes Konto fehlt.");
  return account.id;
}
export async function storedShopPreferences(sellerKey: string): Promise<ShopPreferences | null> {
  const account = identity(sellerKey);
  const result = await accountDb().from("snaplist_shop_preferences").select("document")
    .eq("account_id", account).eq("seller_key", sellerKey).maybeSingle();
  if (result.error) throw Error("Gespeicherte Shop-Vorgaben sind vorübergehend nicht verfügbar.");
  return result.data ? shopPreferencesSchema.parse(result.data.document) : null;
}
export async function storeShopPreferences(options: AccountOptions, input: unknown, migrate = false) {
  const sellerKey = options.sellerKey ?? "", account = identity(sellerKey);
  const settings = shopPreferencesSchema.parse(input);
  const valid = validPolicyDefaults(settings, options);
  if (policyFields.some(([, key]) => settings.shipping[key] && valid[key] !== settings.shipping[key]))
    throw Error("Eine Rahmenbedingung gehört nicht zum verbundenen eBay-Konto oder ist nicht mehr verfügbar.");
  const result = await accountDb().from("snaplist_shop_preferences").upsert({
    account_id: account, seller_key: sellerKey, document: settings, updated_at: new Date().toISOString(),
  }, { onConflict: "account_id,seller_key", ignoreDuplicates: migrate });
  if (result.error) throw Error("Shop-Vorgaben konnten nicht im Konto gespeichert werden. Bitte erneut versuchen.");
  const saved = await storedShopPreferences(sellerKey);
  if (!saved) throw Error("Speicherung konnte nicht bestätigt werden.");
  return saved;
}
