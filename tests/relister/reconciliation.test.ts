import { expect, it, vi } from "vitest";
import { TradingAdapter, productionTransport } from "../../lib/relister/trading-adapter";
import { advance, ReconciliationPending, TemporaryError } from "../../lib/relister/engine";
import { preview } from "../../lib/relister/jobs";
import { Simulation, sampleListing } from "../../lib/relister/simulation";
const transport = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("../../lib/ebay/trading", async importOriginal => ({
  ...await importOriginal<typeof import("../../lib/ebay/trading")>(), tradingCall: transport.call,
}));
const uuid = "A".repeat(32);
function fixture(pages = 1) {
  const call = vi.fn(async (name: string, body: string): Promise<any> => {
    if (name === "GetMyeBaySelling") return { Ack: "Success", ActiveList: {
      PaginationResult: { TotalNumberOfPages: pages }, ItemArray: { Item: [
        { ItemID: "100000000001", SKU: "unrelated" },
        { ItemID: "100000000002", SKU: "target" },
      ] },
    } };
    return { Ack: "Success", Item: { ItemID: "100000000002", SKU: "target",
      Seller: { UserID: "SIMULATION" }, Site: "Germany", ApplicationData: uuid,
      SellingStatus: { ListingStatus: "Active" } } };
  });
  return { call, adapter: new TradingAdapter("account", "SIMULATION", call,
    { put: async () => {}, get: async () => Buffer.from("") },
    async () => ({ management: "trading", offers: "clear", promotion: "clear" }), async () => "") };
}
it("reads details only for matching SKUs and confirms the unique active UUID", async () => {
  const { call, adapter } = fixture();
  expect(await adapter.reconcile(uuid, { sku: "target", checkpoint: async () => {} })).toBe("100000000002");
  expect(call.mock.calls.filter(([name]) => name === "GetItem")).toHaveLength(1);
  expect(call.mock.calls.find(([name]) => name === "GetItem")?.[1]).toContain("100000000002");
});
it("checkpoints bounded pages and resumes after a serialized restart", async () => {
  const { adapter, call } = fixture(7);
  let progress: any;
  const checkpoint = async (value: any) => { progress = JSON.parse(JSON.stringify(value)); };
  await expect(adapter.reconcile(uuid, { sku: "target", checkpoint })).rejects.toBeInstanceOf(ReconciliationPending);
  expect(progress.page).toBe(6);
  expect(call.mock.calls.filter(([name]) => name === "GetMyeBaySelling")).toHaveLength(5);
  expect(await adapter.reconcile(uuid, { sku: "target", progress, checkpoint })).toBe("100000000002");
  expect(call.mock.calls.filter(([name]) => name === "GetMyeBaySelling")[5][1]).toContain("<PageNumber>6</PageNumber>");
});
it("never treats stale ended search results or an empty result as permission to recreate", async () => {
  const { adapter, call } = fixture();
  const original = call.getMockImplementation()!;
  call.mockImplementation(async (name, body) => {
    const response = await original(name, body);
    if (name === "GetItem") response.Item.SellingStatus.ListingStatus = "Ended";
    return response;
  });
  expect(await adapter.reconcile(uuid, { sku: "target", checkpoint: async () => {} })).toBe("unknown");
  expect(await adapter.reconcile(uuid)).toBe("unknown");
});
it.each(["248", "10007"])("retries eBay server error %s without losing the durable phase", async code => {
  transport.call.mockResolvedValueOnce({ Ack: "Failure", Errors: [{ ErrorCode: code, SeverityCode: "Error" }] });
  await expect(productionTransport("fixture")("AddFixedPriceItem", "fixture")).rejects.toBeInstanceOf(TemporaryError);
});
it("does not consume the failure budget while reconciliation makes progress or create duplicates", async () => {
  const job = preview("account", "SIMULATION", [sampleListing("100000000001")], 0);
  job.confirmed = true;
  const row = job.rows[0];
  const adapter = new Simulation(job.rows);
  row.backup = await adapter.backup(row, "account");
  row.phase = "create_requested"; row.createAttempted = true; row.attempts = 5;
  adapter.reconcile = async () => { throw new ReconciliationPending("more pages"); };
  adapter.create = vi.fn();
  await advance(job, row, adapter, { save: async () => {}, lock: async () => true });
  expect(row.phase).toBe("create_requested");
  expect(row.attempts).toBe(5);
  expect(row.nextAttemptAt).toBeGreaterThan(Date.now());
  expect(adapter.create).not.toHaveBeenCalled();
});
it("does not adopt two different active offers with the same creation UUID", async () => {
  const { adapter, call } = fixture();
  const original = call.getMockImplementation()!;
  call.mockImplementation(async (name, body) => {
    const response = await original(name, body);
    if (name === "GetMyeBaySelling") response.ActiveList.ItemArray.Item = [
      { ItemID: "100000000002", SKU: "target" }, { ItemID: "100000000003", SKU: "target" },
    ];
    if (name === "GetItem") response.Item.ItemID = body.includes("100000000003") ? "100000000003" : "100000000002";
    return response;
  });
  expect(await adapter.reconcile(uuid, { sku: "target", checkpoint: async () => {} })).toBe("unknown");
});
it("does not classify validation failures or successful warnings as server outages", async () => {
  const validation = { Ack: "Failure", Errors: [{ ErrorCode: "21919137", SeverityCode: "Error" }] };
  transport.call.mockResolvedValueOnce(validation);
  expect(await productionTransport("fixture")("VerifyAddFixedPriceItem", "fixture")).toEqual(validation);
  const warning = { Ack: "Warning", Errors: [{ ErrorCode: "10007", SeverityCode: "Warning" }] };
  transport.call.mockResolvedValueOnce(warning);
  expect(await productionTransport("fixture")("VerifyAddFixedPriceItem", "fixture")).toEqual(warning);
});
it("skips foreign-market same-SKU offers and accepts seller name casing", async () => {
  const { adapter, call } = fixture();
  const original = call.getMockImplementation()!;
  call.mockImplementation(async (name, body) => {
    const response = await original(name, body);
    if (name === "GetMyeBaySelling") response.ActiveList.ItemArray.Item.push({ ItemID: "100000000003", SKU: "target" });
    if (name === "GetItem") {
      response.Item.Seller.UserID = "simulation";
      if (body.includes("100000000003")) response.Item.Site = "UK";
    }
    return response;
  });
  expect(await adapter.reconcile(uuid, { sku: "target", checkpoint: async () => {} })).toBe("100000000002");
});
it("still rejects a different seller during recovery search", async () => {
  const { adapter, call } = fixture();
  const original = call.getMockImplementation()!;
  call.mockImplementation(async (name, body) => {
    const response = await original(name, body);
    if (name === "GetItem") response.Item.Seller.UserID = "another-seller";
    return response;
  });
  await expect(adapter.reconcile(uuid, { sku: "target", checkpoint: async () => {} })).rejects.toThrow("Verkäufer");
});
it("allows explicit identical-UUID recovery only after a complete empty scan", async () => {
  const { adapter, call } = fixture(7);
  const original = call.getMockImplementation()!;
  call.mockImplementation(async (name, body) => {
    const response = await original(name, body);
    if (name === "GetItem") response.Item.ApplicationData = "different";
    return response;
  });
  const retrySameUuid = vi.fn(async () => "100000000004");
  let progress: any;
  const checkpoint = async (value: any) => { progress = value; };
  await expect(adapter.reconcile(uuid, { sku: "target", checkpoint, retrySameUuid })).rejects.toBeInstanceOf(ReconciliationPending);
  expect(retrySameUuid).not.toHaveBeenCalled();
  expect(await adapter.reconcile(uuid, { sku: "target", checkpoint, progress, retrySameUuid })).toBe("100000000004");
  expect(retrySameUuid).toHaveBeenCalledOnce();
});
it("uses eBay's duplicate UUID response only for a confirmed owned active matching listing", async () => {
  const { adapter, call } = fixture();
  const original = call.getMockImplementation()!;
  call.mockImplementation(async (name, body) => name === "AddFixedPriceItem" ? {
    Ack: "Failure", Errors: [{ ErrorCode: "488", SeverityCode: "Error", ErrorParameters: [
      { "@_ParamID": "0", Value: "1" }, { "@_ParamID": "1", Value: "100000000002" },
    ] }],
  } : original(name, body));
  expect(await adapter.create({ Site: "Germany", Currency: "EUR", Quantity: 1, ListingType: "FixedPriceItem", SKU: "target" } as any, uuid)).toBe("100000000002");
});
it.each(["0", "missing"])("rejects duplicate UUID responses not attributable to this app (%s)", async app => {
  const { adapter, call } = fixture();
  call.mockResolvedValue({ Ack: "Failure", Errors: [{ ErrorCode: "488", SeverityCode: "Error",
    ErrorParameters: [{ "@_ParamID": "0", Value: app }, { "@_ParamID": "1", Value: "100000000002" }] }] });
  await expect(adapter.create({ Site: "Germany", Currency: "EUR", Quantity: 1, ListingType: "FixedPriceItem", SKU: "target" } as any, uuid)).rejects.toThrow("Doppelkennung");
});
