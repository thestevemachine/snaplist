import sharp from "sharp";
import { createHash } from "node:crypto";
import { XMLParser } from "fast-xml-parser";
import { it, expect, vi } from "vitest";
import {
  TradingAdapter,
  payloadXml,
  productionUpload,
  type TradingCall,
} from "../../lib/relister/trading-adapter";
import {
  samplePayload,
  sampleListing,
  Simulation,
  fixtureImage,
} from "../../lib/relister/simulation";
import { preview } from "../../lib/relister/jobs";
import {
  advance,
  AuthorizationError,
  TemporaryError,
  type Repository,
} from "../../lib/relister/engine";
const photo = vi.hoisted(() => ({ upload: vi.fn() }));
vi.mock("../../lib/ebay/photo-upload", () => ({
  uploadOnePhoto: photo.upload,
}));
const id = "100000000001";
function fixture(seller = "SIMULATION") {
  const payload = samplePayload(id);
  payload.PictureDetails.PictureURL = [
    "https://i.ebayimg.com/images/front",
    "https://i.ebayimg.com/images/back",
  ];
  const state = {
    active: true,
    sold: 0,
    created: 0,
    source: structuredClone(payload),
    newItem: structuredClone(payload),
  };
  const call: TradingCall = vi.fn(async (name, body) => {
    if (name === "GetItem") {
      const isNew = body.includes("100000000002");
      return {
        Ack: "Success",
        Item: {
          ...(isNew ? state.newItem : state.source),
          ItemID: isNew ? "100000000002" : id,
          Seller: { UserID: seller },
          Quantity: 1,
          ListingDetails: { StartTime: "2020-01-01T00:00:00Z" },
          SellingStatus: {
            CurrentPrice: {
              "#text": (isNew ? state.newItem : state.source).StartPrice,
              "@_currencyID": "EUR",
            },
            QuantitySold: state.sold,
            ListingStatus: isNew || state.active ? "Active" : "Ended",
          },
        },
      };
    }
    if (name === "VerifyAddFixedPriceItem")
      return {
        Ack: "Success",
        Fees: {
          Fee: [
            {
              Name: "InsertionFee",
              Fee: { "#text": "0.00", "@_currencyID": "EUR" },
            },
          ],
        },
      };
    if (name === "EndFixedPriceItem") {
      state.active = false;
      return { Ack: "Success" };
    }
    if (name === "AddFixedPriceItem") {
      state.created++;
      state.newItem = new XMLParser({ parseTagValue: false }).parse(body).Item;
      return { Ack: "Success", ItemID: "100000000002" };
    }
    return {
      Ack: "Success",
      ActiveList: { PaginationResult: { TotalNumberOfPages: 0 } },
    };
  });
  const evidence = vi.fn(async (_id: string, _raw: any) => ({
    management: "trading" as const,
    offers: "clear" as const,
    promotion: "clear" as const,
  }));
  const adapter = new TradingAdapter(
    "account",
    seller,
    call,
    { put: async () => {}, get: async () => fixtureImage },
    evidence,
    async (_image, name) => `https://i.ebayimg.com/images/${name}`,
  );
  return { payload, state, call, adapter, evidence };
}
it("reads ended source stock and sales without querying active offers", async () => {
  const { state, adapter, evidence } = fixture();
  state.active = false;
  evidence.mockRejectedValueOnce(Error("eBay 20140: no active offers"));
  expect(await adapter.read(id)).toMatchObject({
    active: false,
    quantity: 1,
    sold: 0,
    offers: "unknown",
    management: "unknown",
  });
  expect(evidence).not.toHaveBeenCalled();
});
it("continues probing eligibility for active sources", async () => {
  const { adapter, evidence } = fixture();
  evidence.mockRejectedValueOnce(Error("unavailable"));
  await expect(adapter.read(id)).rejects.toThrow("unavailable");
  expect(evidence).toHaveBeenCalledOnce();
});
it("builds explicit Add payload with stable UUID and no old item ID", () => {
  const p = payloadXml(samplePayload(id), "A".repeat(32));
  expect(p).toContain("<UUID>");
  expect(new XMLParser().parse(p).Item.ApplicationData).toBe("A".repeat(32));
  expect(p).not.toContain("<ItemID>");
  expect(p).not.toContain("QuantitySold");
});
it("verifies the publication request including the bounded stable identifier", async () => {
  const { adapter, call } = fixture();
  const uuid = "B".repeat(32);
  await adapter.verify({} as any, 4999, samplePayload(id), uuid);
  const verification = vi
    .mocked(call)
    .mock.calls.find(([name]) => name === "VerifyAddFixedPriceItem")!;
  expect(new XMLParser().parse(verification[1]).Item).toMatchObject({
    UUID: uuid,
    ApplicationData: uuid,
  });
});
it("end/create transport is real code but only executes after engine authorization", async () => {
  const { adapter, call } = fixture(),
    job = preview("account", "SIMULATION", [sampleListing(id)], "6");
  job.confirmed = true;
  job.mode = "live";
  job.rows[0].phase = "ready"; // Mutating stage; preparation may legitimately read.
  const repo: Repository = { save: async () => {}, lock: async () => true };
  await expect(advance(job, job.rows[0], adapter, repo)).rejects.toThrow(
    "nicht freigegeben",
  );
  expect(call).not.toHaveBeenCalled();
});
it("gets exact price, owner and marketplace and verifies fees without publishing", async () => {
  const { adapter, payload, call } = fixture();
  expect((await adapter.read(id)).priceCents).toBe(4999);
  const backup = await new Simulation(
    preview("account", "SIMULATION", [sampleListing(id)], 0).rows,
  ).backup(
    preview("account", "SIMULATION", [sampleListing(id)], 0).rows[0],
    "account",
  );
  expect(await adapter.verify(backup, 4999, payload)).toEqual({ feeCents: 0 });
  expect(
    (call as any).mock.calls.some(
      (c: any) => c[0] === "EndFixedPriceItem" || c[0] === "AddFixedPriceItem",
    ),
  ).toBe(false);
});
it("rejects wrong owner before mutation", async () => {
  const { call } = fixture();
  const adapter = new TradingAdapter(
    "account",
    "different",
    call,
    { put: async () => {}, get: async () => fixtureImage },
    async () => ({
      management: "trading",
      offers: "clear",
      promotion: "clear",
    }),
    async () => "",
  );
  await expect(adapter.end(id)).rejects.toThrow("Verkäufer");
  expect(
    (call as any).mock.calls.some((c: any) => c[0] === "EndFixedPriceItem"),
  ).toBe(false);
});
it("does not treat missing reconciliation result as permission to duplicate", async () => {
  const { adapter } = fixture();
  expect(await adapter.reconcile("A".repeat(32))).toBe("unknown");
});
it("postcheck preserves image order", async () => {
  const { adapter, payload, state } = fixture();
  const b = await new Simulation(
    preview("account", "SIMULATION", [sampleListing(id)], 0).rows,
  ).backup(
    preview("account", "SIMULATION", [sampleListing(id)], 0).rows[0],
    "account",
  );
  expect(await adapter.compare("100000000002", b, 4999, payload)).toBe(true);
  state.newItem.PictureDetails.PictureURL.reverse();
  expect(await adapter.compare("100000000002", b, 4999, payload)).toBe(false);
  expect(adapter.comparisonDetails()).toContain(
    "Angebot.PictureDetails.PictureURL.0",
  );
});
it("uses matching shipping, return and payment policies rather than generated response copies", async () => {
  const { adapter, payload, state } = fixture();
  payload.ShipToLocations = ["DE", "FR"];
  state.newItem.ShipToLocations = ["FR", "DE"];
  (state.newItem as any).ShippingDetails = {
    ShippingType: "Flat",
    CalculatedShippingRate: { WeightMinor: "0" },
    ExcludeShipToLocation: ["CN", "US"],
  };
  (state.newItem as any).ReturnPolicy = {
    Description: "Current policy response",
  };
  (state.newItem as any).PaymentMethods = ["VisaMC", "PayPal"];
  const backup = {
    payload,
    settingsSnapshot: {
      SellerProfiles: structuredClone(payload.SellerProfiles),
      ShipToLocations: ["DE", "FR"],
      ShippingDetails: {
        ShippingType: "Flat",
        CalculatedShippingRate: { WeightMinor: "200" },
        ExcludeShipToLocation: ["US", "CN"],
      },
      ReturnPolicy: { Description: "Earlier policy response" },
      PaymentMethods: ["PayPal", "VisaMC"],
    },
  } as any;
  expect(await adapter.compare("100000000002", backup, 4999, payload)).toBe(
    true,
  );
  state.newItem.AutoPay = "true";
  expect(await adapter.compare("100000000002", backup, 4999, payload)).toBe(
    false,
  );
});
it.each([
  ["SellerShippingProfile", "ShippingProfileID"],
  ["SellerReturnProfile", "ReturnProfileID"],
  ["SellerPaymentProfile", "PaymentProfileID"],
])("rejects a different framework policy %s", async (kind, field) => {
  const { adapter, payload, state } = fixture();
  (state.newItem.SellerProfiles as any)[kind][field] = "different-policy";
  const backup = {
    payload,
    settingsSnapshot: { SellerProfiles: payload.SellerProfiles },
  } as any;
  expect(await adapter.compare("100000000002", backup, 4999, payload)).toBe(
    false,
  );
});

it("compares handling time through the identical shipping policy, not GetItem's generated copy", async () => {
  const { adapter, payload, state } = fixture();
  state.newItem.DispatchTimeMax = "0";
  expect(payload.DispatchTimeMax).toBe("2");
  const backup = { payload, settingsSnapshot: { SellerProfiles: payload.SellerProfiles } } as any;
  expect(await adapter.compare("100000000002", backup, 4999, payload)).toBe(true);
  expect(adapter.comparisonDetails()).toEqual([]);
  state.newItem.SellerProfiles.SellerShippingProfile.ShippingProfileID = "different";
  expect(await adapter.compare("100000000002", backup, 4999, payload)).toBe(false);
  expect(adapter.comparisonDetails()).toContain("Angebot.SellerProfiles.SellerShippingProfile.ShippingProfileID");
});

it("does not ignore handling time when a shipping policy is absent", async () => {
  const { adapter, payload, state } = fixture();
  state.newItem.DispatchTimeMax = "0";
  delete (state.newItem as any).SellerProfiles.SellerShippingProfile;
  expect((await adapter.read("100000000002")).blockingReason).toContain("ShippingProfileID");
});

it("full real-adapter code path backs bytes, restores EPS, verifies, ends once, creates once and compares", async () => {
  const f = fixture(),
    files = new Map<string, Buffer>(),
    validPhoto = await sharp({create:{width:1600,height:1200,channels:3,background:"white"}}).jpeg().toBuffer();
  const adapter = new TradingAdapter(
    "account",
    "SIMULATION",
    f.call,
    {
      put: async (p, b) => {
        files.set(p, b);
      },
      get: async (p) => files.get(p)!,
    },
    async () => ({
      management: "trading",
      offers: "clear",
      promotion: "clear",
    }),
    async (_image, name) => `https://i.ebayimg.com/images/${name}`,
    async () => ({
      data: validPhoto,
      mime: "image/jpeg",
      sha256: createHash("sha256").update(validPhoto).digest("hex"),
    }),
  );
  const job = preview("account", "SIMULATION", [sampleListing(id)], "6");
  job.mode = "live";
  job.confirmed = true;
  const repo: Repository = {
    save: async () => {},
    lock: async () => true,
    authorized: async () => true,
    safeToEnd: async () => true,
  };
  await advance(job, job.rows[0], adapter, repo);
  expect(job.rows[0].phase).toBe("completed");
  expect(f.state.created).toBe(1);
  expect(f.state.active).toBe(false);
  expect(job.rows[0].outgoing!.StartPrice).toBe("46.99");
  expect(files.has(`account/${job.rows[0].id}/backup.json`)).toBe(true);
  expect(files.has(job.rows[0].recoveryPackage!.path)).toBe(true);
  expect(f.call).toHaveBeenCalledWith("EndFixedPriceItem", expect.any(String));
});

it("classifies sanitized image-upload failures without retrying authorization errors", async () => {
  const validImage = { mediaType: "image/jpeg", data: (await sharp({create:{width:500,height:500,channels:3,background:"white"}}).jpeg().toBuffer()).toString("base64") };
  photo.upload.mockResolvedValueOnce({
    url: null,
    error: "Fixture upload denied (HTTP 403)",
    retryable: false,
  });
  await expect(
    productionUpload("fixture-token")(
      validImage,
      "fixture.jpg",
    ),
  ).rejects.toBeInstanceOf(AuthorizationError);
  photo.upload.mockResolvedValueOnce({
    url: null,
    error: "Fixture temporary failure (HTTP 500)",
    retryable: true,
  });
  await expect(
    productionUpload("fixture-token")(
      validImage,
      "fixture.jpg",
    ),
  ).rejects.toBeInstanceOf(TemporaryError);
});
it.each([["73.80", "73.8", 7380], ["45.00", "45", 4500]])("accepts equivalent eBay price precision %s and %s", async (requested, returned, cents) => {
  const { adapter, payload, state } = fixture();
  payload.StartPrice = requested;
  state.newItem.StartPrice = returned;
  const row = preview("account", "SIMULATION", [sampleListing(id)], 0).rows[0];
  const backup = await new Simulation([row]).backup(row, "account");
  expect(await adapter.compare("100000000002", backup, cents, payload)).toBe(true);
  state.newItem.StartPrice = (cents / 100 + 0.01).toFixed(2);
  expect(await adapter.compare("100000000002", backup, cents, payload)).toBe(false);
});
it.each([
  ["SellerShippingProfile", "ShippingProfileName"],
  ["SellerReturnProfile", "ReturnProfileName"],
  ["SellerPaymentProfile", "PaymentProfileName"],
])("ignores renamed policy labels only with the same stable ID: %s", async (kind, name) => {
  const { adapter, payload, state } = fixture();
  const originalProfiles = JSON.parse(JSON.stringify(payload.SellerProfiles));
  (state.newItem.SellerProfiles as any)[kind][name] = "Renamed policy";
  const backup = { payload, settingsSnapshot: { SellerProfiles: originalProfiles } } as any;
  expect(await adapter.compare("100000000002", backup, 4999, payload)).toBe(true);
  expect(backup.settingsSnapshot.SellerProfiles).toEqual(originalProfiles);
});
it("ignores only blank lines around HTML document wrapper tags", async () => {
  const { adapter, payload, state } = fixture();
  payload.Description = '<html>\n<head>\n\n</head>\n<body ><p>135 mm</p><span>ohne</span> <span>Etui</span></body></html>';
  state.newItem.Description = '<html>\n\n<head>\n\n\n</head>\n<body >\n\n<p>135 mm</p><span>ohne</span> <span>Etui</span>\n\n</body>\n</html>';
  const backup = { payload, settingsSnapshot: { SellerProfiles: payload.SellerProfiles } } as any;
  expect(await adapter.compare("100000000002", backup, 4999, payload)).toBe(true);
  state.newItem.Description = state.newItem.Description.replace('135 mm', '140 mm');
  expect(await adapter.compare("100000000002", backup, 4999, payload)).toBe(false);
  state.newItem.Description = payload.Description.replace('</span> <span>', '</span><span>');
  expect(await adapter.compare("100000000002", backup, 4999, payload)).toBe(false);
});
it("keeps the immutable source backup but publishes only genuine large photos and records the omitted icon", async () => {
  const { ebayPlaceholder } = await import('./ebay-placeholder-fixture');
  const f=fixture(), files=new Map<string,Buffer>();
  f.state.source.PictureDetails.PictureURL=['https://i.ebayimg.com/images/first','https://i.ebayimg.com/images/unavailable','https://i.ebayimg.com/images/last'];
  const large=await sharp({create:{width:1600,height:1200,channels:3,background:'white'}}).jpeg().toBuffer();
  const upload=vi.fn(async (_image:unknown,name:string)=>`https://i.ebayimg.com/images/${name}`);
  const adapter=new TradingAdapter('account','SIMULATION',f.call,
    {put:async(p,b)=>{files.set(p,b);},get:async p=>files.get(p)!},
    async()=>({management:'trading',offers:'clear',promotion:'clear'}),upload,
    async url=>{const data=url.endsWith('/unavailable')?ebayPlaceholder:large;return {data,mime:'image/jpeg',sha256:createHash('sha256').update(data).digest('hex')};});
  const row=preview('account','SIMULATION',[sampleListing(id)],0).rows[0];
  const note=vi.fn(); adapter.useSource(row.listing,undefined,note);
  const backup=await adapter.backup(row,'account');
  adapter.useSource(row.listing,backup,note);
  const prepared=await adapter.prepare(backup,4999);
  expect(prepared.PictureDetails.PictureURL).toHaveLength(2); expect(upload).toHaveBeenCalledTimes(2);
  expect(backup.images).toHaveLength(3); expect(backup.payload.PictureDetails.PictureURL).toHaveLength(3);
  expect(note).toHaveBeenCalledWith(expect.stringContaining('Bild 2'));
  await expect(adapter.assertSnapshot(backup)).resolves.toBeUndefined();
});

it("accepts only the authorized EUR-200 sunglasses profile change while preserving the original backup",async()=>{
 const {adapter,payload,state}=fixture("ayeayeberlin");
 payload.PrimaryCategory.CategoryID="79720";payload.StartPrice="239.70";
 const original=structuredClone(payload);
 const outgoing=structuredClone(payload);outgoing.SellerProfiles.SellerShippingProfile.ShippingProfileID="257833640025";outgoing.DispatchTimeMax="1";
 state.newItem=structuredClone(outgoing);
 const backup={payload:original,settingsSnapshot:{SellerProfiles:structuredClone(original.SellerProfiles),ShippingDetails:{old:"policy expansion"},ShipToLocations:["US"]}} as any;
 const before=structuredClone(backup);
 expect(await adapter.compare("100000000002",backup,23970,outgoing)).toBe(true);expect(backup).toEqual(before);
 state.newItem.SellerProfiles.SellerReturnProfile.ReturnProfileID="wrong";
 expect(await adapter.compare("100000000002",backup,23970,outgoing)).toBe(false);
 state.newItem=structuredClone(outgoing);outgoing.StartPrice="199.99";state.newItem.StartPrice="199.99";
 expect(await adapter.compare("100000000002",backup,19999,outgoing)).toBe(false);
});
