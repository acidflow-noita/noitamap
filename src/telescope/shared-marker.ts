import type { MarkerData, MarkerItem } from "./poi-spatial-index";
import type { POI } from "./telescope-adapter";

/** Generated IDs end the root with its array index. A corrected inventory
 * can shift it without moving the marker. Keep its world, type, coordinates
 * and the full child path, including every child index. */
export function sharedMarker(data: Pick<MarkerData, "items" | "table">, id: string): MarkerItem | undefined {
  // The optional _houre suffix is added by the crystal marker projection.
  const root = /^((?:d-)+pw_-?\d+_-?\d+_[a-z]\w*?_-?\d+_-?\d+_)\d+(?=$|_item_|_houre$)/.exec(id);
  const suffix = root ? id.slice(root[0].length) : "";
  const compatibleId = (value: unknown) => {
    if (value === id) return true;
    if (!root || typeof value !== "string" || !value.startsWith(root[1]) || !value.endsWith(suffix)) return false;
    return /^\d+$/.test(value.slice(root[1].length, value.length - suffix.length));
  };
  // The standalone Saha was folded into its boss reward. Both forms of
  // its old link can also carry an earlier root array index.
  const compatible = (poi: POI) => compatibleId(poi.id) || (poi.previousId && compatibleId(poi.previousId));
  // A cached map can answer without expanding its entire marker table.
  const matches = data.table?.matching(compatible) ?? data.items.filter(entry => compatible(entry.poi));
  return matches.length === 1 ? matches[0] : matches.find(entry => entry.poi.id === id);
}
