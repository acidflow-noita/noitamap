import { expect, it } from "vitest";
import type { MarkerData, MarkerItem } from "../src/telescope/poi-spatial-index";
import { sharedMarker } from "../src/telescope/shared-marker";

const marker = (id: string): MarkerItem => ({
  poi: { id, type: "item", x: 0, y: 0 }, pw: 0, spriteKey: "", osdX: 0, osdY: 0, w: 16, h: 16,
});

it("keeps exact IDs first and requires a unique candidate when a generated index shifted", () => {
  const old = marker("d-pw_0_0_wand_-8109_1048_9701");
  const current = marker("d-pw_0_0_wand_-8109_1048_9699");
  const duplicate = marker("d-pw_0_0_wand_-8109_1048_9700");
  expect(sharedMarker({ items: [current] }, old.poi.id)).toBe(current);
  expect(sharedMarker({ items: [current, duplicate] }, old.poi.id)).toBeUndefined();
  expect(sharedMarker({ items: [current, old, duplicate] }, old.poi.id)).toBe(old);
  const custom = marker("d-pillar-place-15_18");
  expect(sharedMarker({ items: [custom] }, custom.poi.id)).toBe(custom);
  expect(sharedMarker({ items: [custom] }, "d-pillar-place-15_19")).toBeUndefined();
});

it("preserves the world, plane, kind, position and complete child path on an older Nightmare URL", () => {
  const old = "d-d-pw_-1_0_enemies_-41563_853_10052_item_entity_-41561_855_0";
  const current = marker(old.replace("10052", "10051"));
  const unrelated = [
    old.replace("-1_0", "1_0"), old.replace("-1_0", "-1_1"),
    old.replace("enemies", "props"), old.replace("-41563", "-41564"),
    old.replace("entity", "item"), old.replace("-41561", "-41562"),
    old.replace("_855_0", "_855_1"), old + "_houre",
    "d-pw_0_0_item_-10229_7780_9504", "d-pw_0_0_wand_-10229_7779_9504",
  ].map(marker);
  expect(sharedMarker({ items: unrelated }, old)).toBeUndefined();
  expect(sharedMarker({ items: unrelated }, "d-pw_0_0_item_-10229_7779_9504")).toBeUndefined();
  expect(sharedMarker({ items: [...unrelated, current] }, old)).toBe(current);
  const ghost = marker(current.poi.id + "_houre");
  expect(sharedMarker({ items: [current, ghost] }, old + "_houre")).toBe(ghost);
  expect(sharedMarker({ items: [ghost] }, old)).toBeUndefined();
});

it("uses packed lookups without expanding the whole cached marker array", () => {
  const current = marker("d-pw_-1_0_wand_-40359_8628_9701");
  const data = {
    get items(): MarkerItem[] { throw new Error("expanded a cached marker array"); },
    table: { matching: test => test(current.poi) ? [current] : [] } as MarkerData["table"],
  };
  expect(sharedMarker(data, "d-pw_-1_0_wand_-40359_8628_9702")).toBe(current);
  expect(sharedMarker(data, "d-pw_-1_0_item_-43439_8209_9663")).toBeUndefined();
});
