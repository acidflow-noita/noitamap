import { placementInput } from "./placement-catalog.ts";
import type { Plugin } from "vite";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { sceneInputFingerprint } from "./telescope-scene-provenance.mjs";
import { createBuildCache } from "./vite-build-cache.ts";
import type { buildRuntimeAssets, RuntimeAssetIndex } from "./runtime-assets.ts";

type Assets = Awaited<ReturnType<typeof buildRuntimeAssets>>;

/** Only the archived 256 × 256 source has been verified to repeat in the
 * carved-room compositor. Look inside the already prepared archive page. */
export function verifiedCaveTexture({ assets, manifests }: Assets): boolean {
  const manifest = manifests.main && assets.get(manifests.main.file);
  if (!manifest) return false;
  const index: RuntimeAssetIndex = JSON.parse(manifest.toString());
  const range = index.entries['data/weather_gfx/background_cave_02.png'];
  if (!range) return false;
  const [page, offset, length] = range;
  const descriptor = index.pages[page];
  const bytes = descriptor && assets.get(descriptor.file)?.subarray(offset, offset + length);
  return !!bytes && bytes.length >= 24 && bytes.readUInt32BE(16) === 256 && bytes.readUInt32BE(20) === 256 &&
    createHash('sha256').update(bytes).digest('hex') === 'b6df396384b77898d9d9b79cd3e2cce86cbf17017b80733116e9801d47ed0d78';
}

export function createSceneInputs(root: string, archives?: { read(): Promise<Assets> }) {
  return createBuildCache(async () => {
    const files: string[] = [];
    const [fingerprint, contents] = await Promise.all([
      sceneInputFingerprint(root, (file: string) => files.push(file)),
      archives?.read(),
    ]);
    return { fingerprint, files, wrapsCaveTexture: !!contents && verifiedCaveTexture(contents) };
  });
}

/** The runtime asset URL and source provenance are compiled together. A changed
 * fork/archive cannot accidentally consume an older seed-independent cache. */
export function telescopeScenesPlugin(root: string, inputs = createSceneInputs(root)): Plugin {
  const name = "virtual:noitamap-scene-assets",
    internal = "\0" + name,
    scanner = resolve(root, 'src/worldgen/full-scanner.ts'),
    placements = "virtual:noitamap-placement-catalog",
    identity = "virtual:noitamap-telescope-asset-identity";
  let command = "build";
  let worker = false;
  let placementWorker = false;
  let catalogFallback = false;
  return {
    name: "noitamap-prepared-scenes",
    // Resolve the production source before Vite finds the physical no-data fallback.
    enforce: "pre",
    options(options) {
      catalogFallback = false;
      const input = options.input;
      const entries = typeof input === 'string' ? [input] : Array.isArray(input) ? input : Object.values(input ?? {});
      placementWorker = command === 'build' && entries.length === 1 &&
        resolve(entries[0]) === resolve(root, 'src/telescope/pw-worker.ts');
    },
    configResolved(config) {
      command = config.command;
      worker = config.isWorker;
    },
    buildStart() { if (!worker) inputs.invalidate(); },
    watchChange() { inputs.invalidate(); },
    resolveId(id, importer) {
      if (id === name) return internal;
      if (id === identity) return "\0" + identity;
      if (placementWorker && id === './placement-source' && importer && resolve(importer) === scanner)
        return "\0" + placements;
    },
    async load(id) {
      const catalog = id === "\0" + placements;
      // Scene preparation itself imports the data bridge. This identity must
      // be available before the prepared pack/manifest exists.
      if (!catalog && id !== internal && id !== "\0" + identity) return;
      const { fingerprint, files, wrapsCaveTexture } = await inputs.read();
      for (const file of files) this.addWatchFile(file);
      if (id === "\0" + identity)
        return `export const provenance = ${JSON.stringify(fingerprint)}; export const wrapsCaveTexture = ${wrapsCaveTexture};`;
      const dir = resolve(root, "build_data/telescope-scenes");
      let manifest: any;
      try {
        manifest = JSON.parse(
          await readFile(resolve(dir, "manifest.json"), "utf8"),
        );
      } catch {
        throw new Error(
          "Prepared Telescope scene assets are missing. Run npm run prepare-telescope-scenes.",
        );
      }
      if (
        manifest.version !== 1 ||
        manifest.provenance !== fingerprint
      )
        throw new Error(
          "Prepared Telescope scene assets are stale. Run npm run prepare-telescope-scenes.",
        );
      const urls: string[] = [];
      for (const key of catalog ? ["full"] : ["full", "approx", "pixels"]) {
        const pack = manifest.packs[key];
        if (!pack || pack.file !== `${key}.bin.gz`)
          throw new Error("Invalid prepared scene asset manifest");
        const path = resolve(dir, pack.file),
          source = await readFile(path);
        if (createHash("sha256").update(source).digest("hex") !== pack.sha256)
          throw new Error("Prepared scene asset checksum mismatch");
        this.addWatchFile(path);
        // Only the dedicated placement worker can opt out of painting masks.
        // The original checked asset remains available for all fallbacks.
        if (catalog) {
          const packed = placementInput(source, pack, fingerprint);
          if (!packed) {
            catalogFallback = true;
            return 'export default undefined;';
          }
          const decode = resolve(root, 'src/worldgen/placement-catalog.ts');
          return `import { placementCatalog } from ${JSON.stringify(decode)};
            export default () => placementCatalog(${JSON.stringify(packed)});`;
        }
        // Share the scanner's dynamic import so this adds no request, even on a cold start.
        const loadPlacement = placementWorker && key === 'full'
          ? `, loadPlacement: () => import(${JSON.stringify(scanner)}).then(m => m.loadPlacementCatalog?.())`
          : '';
        const url =
          command === "serve"
            ? JSON.stringify(`/@fs/${path}`)
            : `import.meta.ROLLUP_FILE_URL_${this.emitFile({ type: "asset", name: `telescope-scenes-${key}.bin.gz`, source })}`;
        const periods = key === "pixels" ? `, texturePeriods: ${JSON.stringify(pack.texturePeriods)}` : '';
        urls.push(
          `${JSON.stringify(key)}: { url: ${url}, scenes: ${pack.scenes}, bytes: ${pack.packedBytes}${loadPlacement}${periods} }`,
        );
      }
      return `export const provenance = ${JSON.stringify(manifest.provenance)}; export const packs = { ${urls.join(",")} };`;
    },
    generateBundle(_options, bundle) {
      if (!placementWorker || catalogFallback) return;
      const emitted = Object.values(bundle).some(file => file.type === 'chunk' &&
        file.modules['\0' + placements]?.renderedLength > 0);
      if (!emitted) this.error('Missing placement catalogue in the full scanner worker');
    },
  };
}
