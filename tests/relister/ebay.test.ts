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
function summary(i:number){return {ItemID:String(100000+i),Title:"Frame",ListingDetails:{StartTime:new Date(2026,0,i+1).toISOString()}};}
function origin(body:string,site="Germany",seller="seller",status="Active"){return {Item:{ItemID:body.match(/<ItemID>(\d+)<\/ItemID>/)?.[1],Site:site,Seller:{UserID:seller},SellingStatus:{ListingStatus:status}}};}
it("requests oldest-first summaries and verifies original marketplace before selecting 100",async()=>{
 mock.call.mockClear();mock.call.mockImplementation(async(_t:string,name:string,body:string)=>name==="GetUser"?{User:{UserID:"seller"}}:name==="GetItem"?origin(body):{ActiveList:{PaginationResult:{TotalNumberOfPages:50},ItemArray:{Item:Array.from({length:100},(_,i)=>summary(i))}}});
 const rows=await(await reader()).oldest100();expect(rows).toHaveLength(100);expect(rows[0].id).toBe("100000");expect(rows[99].id).toBe("100099");
 expect(mock.call.mock.calls[1][2]).toContain("<Sort>StartTime</Sort>");expect(mock.call.mock.calls.filter(c=>c[1]==="GetMyeBaySelling")).toHaveLength(1);
 expect(rows.every(r=>r.site==="Germany"&&r.active)).toBe(true);
 expect(new Set(mock.call.mock.calls.map(c=>c[1]))).toEqual(new Set(["GetUser","GetMyeBaySelling","GetItem"]));
});
it("backfills after foreign, unknown, ended, wrong-seller and predecessor rows",async()=>{
 mock.call.mockClear();mock.call.mockImplementation(async(_t:string,name:string,body:string)=>{
 if(name==="GetUser")return {User:{UserID:"seller"}};
 if(name==="GetItem"){
 const id=body.match(/<ItemID>(\d+)<\/ItemID>/)?.[1];
 return origin(body,id==="100001"?"UK":id==="100002"?"unknown":"Germany",id==="100003"?"other":"seller",id==="100004"?"Completed":"Active");
 }
 const offset=body.includes("<PageNumber>2</PageNumber>")?100:0;
 return {ActiveList:{PaginationResult:{TotalNumberOfPages:2},ItemArray:{Item:Array.from({length:100},(_,i)=>summary(offset+i))}}};
 });
 const rows=await(await reader()).oldest100(async items=>items.filter(i=>i.id!=="100000"));expect(rows[0].id).toBe("100005");expect(rows[99].id).toBe("100104");
 expect(mock.call.mock.calls.filter(c=>c[1]==="GetMyeBaySelling")).toHaveLength(2);
});
it("keeps unverified marketplace failures out of the catalog",async()=>{
 mock.call.mockImplementation(async(_t:string,name:string)=>{
 if(name==="GetUser")return {User:{UserID:"seller"}};
 if(name==="GetItem")throw Error("origin unavailable");
 return {ActiveList:{PaginationResult:{TotalNumberOfPages:1},ItemArray:{Item:summary(0)}}};
 });await expect((await reader()).oldest100()).rejects.toThrow("origin unavailable");
});
