import { TERRAIN_PIXEL_REVISION, TERRAIN_VERSION } from "./terrain-metadata";
import { useRenderPerfGeneration } from "../renderer_settings";

/** Separate raw generations AND fallback biome renders from the legacy fork. */
export function telescopeCacheKey(
  key: string,
  fullPixels = useRenderPerfGeneration(),
): string {
  // The prepared GPU upload contains ownership flags. Use the same revision
  // as retained tiles so a newly claimed border cannot reuse an older upload.
  return fullPixels ? `${TERRAIN_VERSION}|${TERRAIN_PIXEL_REVISION}|hiidet-endpoints-v1|pyramid-plants-v1|${key}` : key;
}
