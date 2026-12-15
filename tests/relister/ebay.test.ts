import { it, expect, vi } from "vitest";
vi.mock("../../lib/ebay/session", () => ({
  sellerAccessToken: async () => "TEST-ONLY",
}));
const mock = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("../../lib/ebay/trading", () => ({
  tradingCall: mock.call,
  assertTradingSuccess: () => {},
  list: (v: any) => (v === undefined ? [] : Array.isArray(v) ? v : [v]),
  xml: (v: any) => String(v),
}));
import { reader, normalize, publicationPayload } from "../../lib/relister/ebay";
import { checkedImageUrl } from "../../lib/relister/images";
it("enumerates every seller page and does not infer German site from EUR", async () => {
  mock.call.mockImplementation(
    async (_token: string, call: string, body: string) => {
      if (call === "GetUser") return { User: { UserID: "seller" } };
      const page = Number(body.match(/<PageNumber>(\d+)/)?.[1]);
      return {
        ActiveList: {
          PaginationResult: { TotalNumberOfPages: "3" },
          ItemArray: {
            Item: { ItemID: String(page), Title: "Title", Currency: "EUR" },
          },
        },
      };
    },
  );
  const r = await reader(),
    all = await r.all();
  expect(all.map((l) => l.id)).toEqual(["1", "2", "3"]);
  expect(
    all.every(
      (l) =>
        l.site === "unknown" && l.management === "unknown" && l.views === null,
    ),
  ).toBe(true);
});
it("refuses incomplete pagination", async () => {
  mock.call.mockImplementation(async (_t: string, c: string) =>
    c === "GetUser" ? { User: { UserID: "seller" } } : {},
  );
  await expect((await reader()).all()).rejects.toThrow("Pagination");
});
it("does not infer no sales from missing quantity fields", () =>
  expect(normalize({ Currency: "EUR" }, "seller").sold).toBeNull());
it("requires explicit publication fields", () =>
  expect(() => publicationPayload({})).toThrow());
it.each([
  "http://i.ebayimg.com/images/a",
  "https://localhost/images/a",
  "https://i.ebayimg.com.evil.example/images/a",
  "https://i.ebayimg.com:8443/images/a",
  "https://user:pass@i.ebayimg.com/images/a",
  "https://i.ebayimg.com/images/a?redirect=local",
])("blocks unsafe image URL %s", (url) =>
  expect(() => checkedImageUrl(url)).toThrow(),
);

it("queries oldest-first at eBay and skips foreign or ended items across pages", async () => {
  mock.call.mockClear();
  mock.call.mockImplementation(
    async (_token: string, call: string, body: string) => {
      if (call === "GetUser") return { User: { UserID: "seller" } };
      if (call === "GetMyeBaySelling") {
        expect(body).toContain("<Sort>StartTime</Sort>");
        const page = Number(body.match(/<PageNumber>(\d+)/)?.[1]);
        return {
          ActiveList: {
            PaginationResult: { TotalNumberOfPages: "2" },
            ItemArray: {
              Item:
                page === 1
                  ? [{ ItemID: "100001" }, { ItemID: "100002" }]
                  : [{ ItemID: "100003" }],
            },
          },
        };
      }
      const id = body.match(/<ItemID>(\d+)/)?.[1];
      return {
        Item: {
          ItemID: id,
          Seller: { UserID: "seller" },
          Site: id === "100001" ? "US" : "Germany",
          SellingStatus: {
            ListingStatus: id === "100002" ? "Ended" : "Active",
          },
        },
      };
    },
  );
  expect(await (await reader()).oldest()).toBe("100003");
});
it("rejects another seller in oldest-item results", async () => {
  mock.call.mockImplementation(async (_t: string, c: string) =>
    c === "GetUser"
      ? { User: { UserID: "seller" } }
      : c === "GetMyeBaySelling"
        ? {
            ActiveList: {
              PaginationResult: { TotalNumberOfPages: "1" },
              ItemArray: { Item: { ItemID: "100001" } },
            },
          }
        : {
            Item: {
              ItemID: "100001",
              Seller: { UserID: "other" },
              Site: "Germany",
              SellingStatus: { ListingStatus: "Active" },
            },
          },
  );
  await expect((await reader()).oldest()).rejects.toThrow("Verkäufer");
});

it("accepts legacy eBay image paths with their bounded set_id", () => {
  const url =
    "https://i.ebayimg.com/00/s/RklYVFVSRTYwMA/z/FixtureImageId/$_57.JPG?set_id=880000500F";
  expect(checkedImageUrl(url).href).toBe(url);
});
it.each([
  "https://i.ebayimg.com/00/s/RklYVFVSRTYwMA/z/FixtureImageId/$_57.JPG?redirect=https://example.invalid",
  "https://i.ebayimg.com/00/s/RklYVFVSRTYwMA/z/FixtureImageId/$_57.JPG?set_id=880F&set_id=881F",
  "https://i.ebayimg.com/00/s/RklYVFVSRTYwMA/z/FixtureImageId/$_57.JPG?set_id=../",
  "https://i.ebayimg.com/00/s/RklYVFVSRTYwMA/z/FixtureImageId/file.php",
  "https://i.ebayimg.com/images/g/fixture.jpg#fragment",
])("rejects unsafe legacy-image variants %s", (url) =>
  expect(() => checkedImageUrl(url)).toThrow(),
);
const confirmedItem = (body:string,site="Germany",seller="seller",status="Active") => ({Item:{
 ItemID:body.match(/<ItemID>(\d+)<\/ItemID>/)?.[1],Site:site,Seller:{UserID:seller},SellingStatus:{ListingStatus:status},
}});
it("verifies marketplace origin before selecting the latest 100, without full checks or relisting", async () => {
 mock.call.mockClear();
 mock.call.mockImplementation(async (_t:string,name:string,body:string)=> name==="GetUser" ? {User:{UserID:"seller"}}
 : name==="GetItem" ? confirmedItem(body)
 : {ActiveList:{PaginationResult:{TotalNumberOfPages:100},ItemArray:{Item:Array.from({length:100},(_,i)=>({ItemID:String(100000+i),Title:"Frame",ListingDetails:{StartTime:new Date(2026,0,200-i).toISOString()}}))}}});
 const rows=await(await reader()).latest100();
 expect(rows).toHaveLength(100);expect(rows[0]).toMatchObject({site:"Germany",active:true,catalogOnly:true});
 expect(mock.call.mock.calls[1][2]).toContain("<Sort>StartTimeDescending</Sort>");
 expect(mock.call.mock.calls[1][2]).toContain("<EntriesPerPage>100</EntriesPerPage>");
 expect(mock.call.mock.calls.filter(c=>c[1]==="GetItem")).toHaveLength(100);
 expect(mock.call.mock.calls.filter(c=>c[1]==="GetItem").every(c=>c[2].includes("<OutputSelector>Item.Site</OutputSelector>")&&!c[2].includes("ReturnAll"))).toBe(true);
 expect(new Set(mock.call.mock.calls.map(c=>c[1]))).toEqual(new Set(["GetUser","GetMyeBaySelling","GetItem"]));
});
it("backfills after foreign, unknown, ended, wrong-seller and predecessor listings",async()=>{
 mock.call.mockClear();
 mock.call.mockImplementation(async(_t:string,name:string,body:string)=>{
  if(name==="GetUser")return {User:{UserID:"seller"}};
  if(name==="GetItem"){
   const id=body.match(/<ItemID>(\d+)<\/ItemID>/)?.[1];
   if(id==="100001")return confirmedItem(body,"UK");
   if(id==="100002")return confirmedItem(body,"unknown");
   if(id==="100003")return confirmedItem(body,"Germany","other");
   if(id==="100004")return confirmedItem(body,"Germany","seller","Completed");
   return confirmedItem(body);
  }
  const page=body.includes("<PageNumber>2</PageNumber>")?1:0;
  return {ActiveList:{PaginationResult:{TotalNumberOfPages:2},ItemArray:{Item:Array.from({length:100},(_,i)=>({ItemID:String(100000+page*100+i),Title:"Frame",Currency:"EUR",ListingDetails:{StartTime:new Date(2026,0,200-page*100-i).toISOString()}}))}}};
 });
 const rows=await(await reader()).latest100(async items=>items.filter(item=>item.id!=="100000"));
 expect(rows).toHaveLength(100);expect(rows[0].id).toBe("100005");expect(rows[99].id).toBe("100104");
 expect(rows.every(item=>item.site==="Germany"&&item.active)).toBe(true);
 expect(mock.call.mock.calls.filter(c=>c[1]==="GetMyeBaySelling")).toHaveLength(2);
});
it("fails closed if marketplace verification fails",async()=>{
 mock.call.mockImplementation(async(_t:string,name:string)=>{
  if(name==="GetUser")return {User:{UserID:"seller"}};
  if(name==="GetItem")throw Error("origin unavailable");
  return {ActiveList:{PaginationResult:{TotalNumberOfPages:1},ItemArray:{Item:{ItemID:"100000",ListingDetails:{StartTime:"2026-12-15T00:00:00Z"}}}}};
 });
 await expect((await reader()).latest100()).rejects.toThrow("origin unavailable");
});
