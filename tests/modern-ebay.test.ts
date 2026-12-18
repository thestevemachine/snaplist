import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildAuthorizeUrl, refreshAccessToken } from "../lib/ebay/oauth";
import { checkModernEbayAccess, EBAY_GRAPHQL, MODERN_ACCESS_QUERY, modernEbayRequest } from "../lib/ebay/modern";
const fetchMock = vi.fn();
beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  vi.stubEnv("EBAY_CLIENT_ID", "fixture-client");
  vi.stubEnv("EBAY_CLIENT_SECRET", "fixture-secret");
  vi.stubEnv("EBAY_RU_NAME", "fixture-runame");
  vi.stubEnv("SNAPLIST_ACCOUNTS_ENABLED", "false");
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
const success = { sellerListingSearch: { __typename: "SellerListingSearchOutput" }, sellerNegotiationHistory: { __typename: "SellerNegotiationHistorySuccess" }, user: { __typename: "User" } };
it("requests new listing permissions only through an explicit authorization", () => {
  const normal = new URL(buildAuthorizeUrl("nonce"));
  const modern = new URL(buildAuthorizeUrl("nonce", true));
  expect(normal.searchParams.get("scope")).not.toContain("/sell.listing");
  expect(modern.searchParams.get("scope")).toContain("/sell.listing");
  expect(modern.searchParams.get("scope")).toContain("/sell.offer.read");
  expect(modern.searchParams.get("state")).toBe("nonce");
  expect(modern.searchParams.get("redirect_uri")).toBe("fixture-runame");
});
it("refreshes the previously granted scopes without trying to expand permissions", async () => {
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ access_token: "fixture-access" })));
  await refreshAccessToken("fixture-refresh");
  const body = new URLSearchParams(fetchMock.mock.calls[0][1].body);
  expect(body.has("scope")).toBe(false);
  expect(body.get("grant_type")).toBe("refresh_token");
});
it("checks access only on the fixed eBay endpoint and never claims completed migration", async () => {
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ data: success })));
  const result = await checkModernEbayAccess("fixture-access");
  expect(result).toMatchObject({ listingRead: true, offerRead: true, migrationComplete: false, writesValidated: false });
  expect(fetchMock).toHaveBeenCalledOnce();
  const [url, options] = fetchMock.mock.calls[0];
  expect(url).toBe(EBAY_GRAPHQL);
  expect(options.headers.Authorization).toBe("Bearer fixture-access");
  expect(options.redirect).toBe("error");
  expect(JSON.parse(options.body).query).toBe(MODERN_ACCESS_QUERY);
  expect(MODERN_ACCESS_QUERY).not.toMatch(/mutation|createListing|endListing/);
});
it.each([401, 403, 429, 500])("does not retry or fall back after HTTP %s", async status => {
  fetchMock.mockResolvedValue(new Response("upstream-private-content", { status }));
  await expect(checkModernEbayAccess("fixture-access")).rejects.not.toThrow("upstream-private-content");
  expect(fetchMock).toHaveBeenCalledOnce();
});
it.each([
  { data: success, errors: [{ message: "private-token-data" }] },
  { data: success, errors: {} },
  { data: null },
  { data: { ...success, user: null } },
])("rejects incomplete or partly failed GraphQL responses", async body => {
  fetchMock.mockResolvedValue(new Response(JSON.stringify(body)));
  await expect(checkModernEbayAccess("fixture-access")).rejects.not.toThrow("private-token-data");
});
it("handles unreachable endpoints without exposing network errors", async () => {
  fetchMock.mockRejectedValue(Error("fixture-access"));
  await expect(checkModernEbayAccess("fixture-access")).rejects.toMatchObject({ code: "MODERN_API_UNREACHABLE" });
  expect(fetchMock).toHaveBeenCalledOnce();
});
it("rejects HTML and oversized responses", async () => {
  fetchMock.mockResolvedValueOnce(new Response("<html>private-token-data</html>"));
  await expect(checkModernEbayAccess("fixture-access")).rejects.toMatchObject({ code: "MODERN_RESPONSE_INVALID" });
  fetchMock.mockResolvedValueOnce(new Response("x".repeat(2_000_001)));
  await expect(checkModernEbayAccess("fixture-access")).rejects.toMatchObject({ code: "MODERN_RESPONSE_INVALID" });
});
it("does not send requests without a token", async () => {
  await expect(modernEbayRequest("", MODERN_ACCESS_QUERY)).rejects.toMatchObject({ code: "EBAY_CONNECTION_REQUIRED" });
  expect(fetchMock).not.toHaveBeenCalled();
});
