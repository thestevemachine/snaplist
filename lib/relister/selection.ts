import { filtered, type Listing } from "./domain";
export const CATALOG_LIMIT = 100;
export const SELECTION_COUNTS = [25, 50, 75, 100] as const;
export const CATALOG_SELECTION_VERSION = "oldest-germany-active-100-v3";
export function catalogWindow(items: Listing[]): Listing[] {
  const unique = [...new Map(items.map((item) => [item.id, item])).values()];
  return filtered(
    unique.filter((item) => item.site === "Germany" && item.active && Number.isFinite(Date.parse(item.started))),
    "",
    "oldest",
  ).slice(0, CATALOG_LIMIT);
}
export function selectCatalogRows(items: Listing[], count: number): string[] {
  return items
    .slice(0, Math.min(CATALOG_LIMIT, Math.max(0, count)))
    .map((item) => item.id);
}
