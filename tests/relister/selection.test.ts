import { expect, it } from "vitest";
import { sampleListing } from "../../lib/relister/simulation";
import {
  catalogWindow,
  selectCatalogRows,
  SELECTION_COUNTS,
} from "../../lib/relister/selection";
const items = Array.from({ length: 125 }, (_, i) => ({
  ...sampleListing(String(i)),
  started: new Date(2026, 0, i + 1).toISOString(),
}));
it("shows the 100 most recently created listings, newest first", () => {
  const rows = catalogWindow(items);
  expect(rows).toHaveLength(100);
  expect(rows[0].id).toBe("124");
  expect(rows[99].id).toBe("25");
});
it("deduplicates IDs and omits entries with no usable creation date", () => {
  expect(
    catalogWindow([
      items[0],
      items[0],
      { ...items[1], started: "invalid" },
    ]).map((i) => i.id),
  ).toEqual(["0"]);
});
it.each(SELECTION_COUNTS)(
  "selects %s visible rows in their displayed order",
  (count) => {
    const rows = catalogWindow(items);
    expect(selectCatalogRows(rows, count)).toEqual(
      rows.slice(0, count).map((i) => i.id),
    );
  },
);
it("selects only available rows and never more than 100", () => {
  expect(selectCatalogRows(items.slice(0, 7), 25)).toHaveLength(7);
  expect(selectCatalogRows(items, 200)).toHaveLength(100);
});

it('never displays foreign, unverified or ended listings from cached data',()=>{
 expect(catalogWindow([{...items[0],site:'UK'},{...items[1],site:'unknown'},{...items[2],active:false},items[3]]).map(i=>i.id)).toEqual(['3']);
});
