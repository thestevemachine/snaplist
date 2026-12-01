import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
const m = vi.hoisted(() => ({ guard: vi.fn(), token: vi.fn(), check: vi.fn() }));
vi.mock("../lib/accounts/server", () => ({ withAccount: (fn: unknown) => fn }));
vi.mock("../lib/api-guard", () => ({ guardApiRequest: m.guard }));
vi.mock("../lib/ebay/session", () => ({ EBAY_COOKIE: "ebay_conn", sellerAccessToken: m.token }));
vi.mock("../lib/ebay/modern", async original => ({ ...await original<object>(), checkModernEbayAccess: m.check }));
import { POST } from "../app/api/ebay/modern-readiness/route";
import { ModernEbayError } from "../lib/ebay/modern";
const request = () => new NextRequest("https://snaplist.test/api/ebay/modern-readiness", { method: "POST", headers: { cookie: "ebay_conn=sealed-fixture" } });
beforeEach(() => { vi.clearAllMocks(); m.guard.mockReturnValue(null); m.token.mockResolvedValue("fixture-access"); });
it("does not contact eBay when the account guard rejects the request", async () => {
  m.guard.mockReturnValue(NextResponse.json({ok:false},{status:401}));
  expect((await POST(request())).status).toBe(401);
  expect(m.token).not.toHaveBeenCalled(); expect(m.check).not.toHaveBeenCalled();
});
it("checks only the current seller and reports read access without claiming a completed migration", async () => {
  m.check.mockResolvedValue({ listingRead: true, offerRead: true, identityRead: true, migrationComplete: false, writesValidated: false });
  const response = await POST(request());
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toContain("no-store");
  expect(await response.json()).toMatchObject({ ok: true, migrationComplete: false, writesValidated: false });
  expect(m.token).toHaveBeenCalledWith("sealed-fixture"); expect(m.check).toHaveBeenCalledWith("fixture-access");
});
it("does not test without a seller token", async () => {
  m.token.mockResolvedValue(null);
  expect(await (await POST(request())).json()).toMatchObject({ ok:false,code:"EBAY_CONNECTION_REQUIRED" });
  expect(m.check).not.toHaveBeenCalled();
});
it("returns curated failures without leaking upstream data", async () => {
  m.check.mockRejectedValueOnce(Error("private-upstream-content"));
  expect(await (await POST(request())).text()).not.toContain("private-upstream-content");
  m.check.mockRejectedValueOnce(new ModernEbayError("MODERN_ACCESS_REQUIRED", "Bitte freigeben."));
  expect(await (await POST(request())).json()).toMatchObject({ code:"MODERN_ACCESS_REQUIRED",migrationComplete:false });
});
