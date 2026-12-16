import {
  getMaterialAtlas,
  materialTexelRGBA,
} from "noita-telescope-full-pixels/gl/material_atlas.js";
import { buildMatColorTable } from "noita-telescope-full-pixels/gl/engine_resources.js";

/** Sample a native material, including materials with a flat color or partial opacity. */
export function terrainMaterialColors(atlas: NonNullable<ReturnType<typeof getMaterialAtlas>>) {
  const colors = buildMatColorTable(atlas).data;
  return (id: number, x: number, y: number) => {
    const i = id * 4, entry = colors[i] & 255;
    if (entry) {
      const rgba = materialTexelRGBA(atlas, entry, x, y);
      return rgba === -1 ? 0 : rgba;
    }
    return (((colors[i] >> 8) << 24) | (colors[i + 1] << 16) | (colors[i + 2] << 8) | colors[i + 3]) >>> 0;
  };
}
