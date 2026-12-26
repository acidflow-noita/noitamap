import { prepareAssetJobs } from "./background-idle";
import { withWangPage } from './wang-page';

/** A decoded Wang template is immutable and can be shared by multiple biomes. */
export async function loadWangTemplates(
  GENERATOR_CONFIG: Record<string, any>, loadPNG: (file: string, options: {bitmap: false}) => Promise<unknown>,
  background?: AbortSignal,
): Promise<void> {
  const templates = new Map<string, any[]>();
  for (const cfg of Object.values(GENERATOR_CONFIG) as any[]) {
    if (!cfg.wangFile || cfg.wangData) continue;
    const configs = templates.get(cfg.wangFile) ?? [];
    configs.push(cfg);
    templates.set(cfg.wangFile, configs);
  }
  const failed = new Set<string>();
  if (!templates.size) return;
  // Sharing these immutable source pixels is safe: each tileset builder
  // copies RGBA into its own RGB array before generating terrain. Decode
  // each unique template once, without allocating unused GPU bitmaps.
  const jobs = [...templates];
  await withWangPage(() => prepareAssetJobs(jobs, async ([file, configs]) => {
    try {
      const image = await loadPNG(file, { bitmap: false });
      for (const cfg of configs) cfg.wangData = image;
    } catch {
      failed.add(file);
    }
  }, background));
  const failures = Object.keys(GENERATOR_CONFIG)
    .filter(key => failed.has(GENERATOR_CONFIG[key].wangFile))
    .map(key => `FAIL: ${key} (${GENERATOR_CONFIG[key].wangFile})`);
  if (failures.length) console.warn("[Telescope] Wang tile load failures:", failures);
  else console.log("[Telescope] All wang tiles loaded successfully");
}
