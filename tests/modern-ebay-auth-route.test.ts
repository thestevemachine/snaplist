import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const m = vi.hoisted(() => ({ guard: vi.fn(), build: vi.fn() }));
vi.mock("../lib/accounts/server", () => ({ withAccount: (fn: unknown) => fn }));
vi.mock("../lib/accounts/context", () => ({ accountsEnabled: () => false, currentAccount: () => null }));
vi.mock("../lib/api-guard", () => ({ guardApiRequest: m.guard }));
vi.mock("../lib/ebay/oauth", () => ({ buildAuthorizeUrl: m.build }));
import { POST } from "../app/api/ebay/auth/route";
const req = (body: unknown) => new NextRequest("https://snaplist.test/api/ebay/auth", { method: "POST", body: JSON.stringify(body) });
beforeEach(() => { vi.clearAllMocks(); m.guard.mockReturnValue(null); m.build.mockReturnValue("https://auth.ebay.com/oauth2/authorize?fixture=1"); });
it("uses ordinary scopes unless modern access was explicitly requested", async () => {
  expect((await POST(req({}))).status).toBe(200);
  expect(m.build).toHaveBeenLastCalledWith(expect.any(String), false);
  const response = await POST(req({modern:true}));
  expect(m.build).toHaveBeenLastCalledWith(expect.any(String), true);
  expect(response.headers.get("set-cookie")).toContain("HttpOnly");
});
it.each([null, [], {modern:"true"}, {modern:1}])("rejects malformed consent requests", async body => {
  expect((await POST(req(body))).status).toBe(400);
  expect(m.build).not.toHaveBeenCalled();
});
