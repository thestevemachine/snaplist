import { NextRequest, NextResponse } from "next/server";
import { withAccount } from "@/lib/accounts/server";
import { guardApiRequest } from "@/lib/api-guard";
import { sellerAccessToken, EBAY_COOKIE } from "@/lib/ebay/session";
import { fetchTradingOptions } from "@/lib/ebay/trading-options";
import { storeShopPreferences } from "@/lib/shop-preferences-server";
import { withDeadline } from "@/lib/network";
export const maxDuration = 60;
export const POST = withAccount(async (req: NextRequest) => {
  const denied = guardApiRequest(req); if (denied) return denied;
  try {
    return await withDeadline(45000, async () => {
      const body = await req.json();
      if (!["save", "migrate"].includes(body.action)) throw Error("Ungültige Speicheraktion.");
      const token = await sellerAccessToken(req.cookies.get(EBAY_COOKIE)?.value);
      if (!token) throw Error("Bitte zuerst eBay verbinden.");
      // Seller identity and valid policy IDs always come from eBay, never the caller.
      const options = await fetchTradingOptions(token);
      if (!options.sellerKey || options.sellerKey !== body.sellerKey) throw Error("Das eBay-Konto hat sich geändert. Bitte Vorgaben erneut laden.");
      const settings = await storeShopPreferences(options, body.settings, body.action === "migrate");
      return NextResponse.json({ ok: true, settings }, { headers: { "Cache-Control": "private, no-store" } });
    });
  } catch {
    return NextResponse.json({ ok: false, error: "Vorgaben konnten nicht im Konto gespeichert werden. Bitte eBay-Verbindung und Rahmenbedingungen prüfen und erneut speichern." }, { status: 422 });
  }
});
