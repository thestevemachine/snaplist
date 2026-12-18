import { NextRequest, NextResponse } from "next/server";
import { withAccount } from "@/lib/accounts/server";
import { guardApiRequest } from "@/lib/api-guard";
import { EBAY_COOKIE, sellerAccessToken } from "@/lib/ebay/session";
import { checkModernEbayAccess, ModernEbayError } from "@/lib/ebay/modern";
import { withDeadline } from "@/lib/network";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
const headers = { "Cache-Control": "private, no-store" };
async function handlePOST(req: NextRequest) {
  const denied = guardApiRequest(req);
  if (denied) return denied;
  try {
    const result = await withDeadline(45_000, async () => {
      const token = await sellerAccessToken(req.cookies.get(EBAY_COOKIE)?.value);
      if (!token) throw new ModernEbayError("EBAY_CONNECTION_REQUIRED", "Bitte zuerst eBay verbinden.");
      return checkModernEbayAccess(token);
    });
    return NextResponse.json({ ok: true, ...result,
      message: "Lesender Zugriff auf die neue eBay-Schnittstelle bestätigt. Die vollständige Umstellung und die Tests zum Einstellen sind noch ausstehend. Bestehende Angebote wurden nicht verändert.",
    }, { headers });
  } catch (error) {
    const known = error instanceof ModernEbayError;
    return NextResponse.json({ ok: false, migrationComplete: false,
      code: known ? error.code : "MODERN_ACCESS_CHECK_FAILED",
      error: known ? error.message : "Der Zugang zur neuen eBay-Schnittstelle konnte nicht geprüft werden. Der bisherige Ablauf bleibt verfügbar.",
    }, { status: 502, headers });
  }
}
export const POST = withAccount(handlePOST);
