import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { prepareWorkerData } from "../build_scripts/guessr/prepare-worker-data.mts";
import { createPreparedRoundSource, type PreparedGameCatalog } from "../src/guessr/prepared-rounds";
import {
  framesForPoint,
  type PrivateImageSet,
} from "../src/guessr/image-game-server";
import { prepareAreaStarts } from "../src/guessr/starting-view";
import type { AreaDefinition } from "../src/guessr/area-rules";

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(
    temporary
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function fixture(areaIds = ['private-area-0', 'private-area-1'], random = () => 0.375) {
  const root = await mkdtemp(join(tmpdir(), "guessr-worker-data-"));
  temporary.push(root);
  const images: PrivateImageSet["images"] = {},
    grid: Record<string, string> = {};
  for (let y = 0; y < 2; y++)
    for (let x = 0; x < 4; x++) {
      const id = (y * 4 + x + 1).toString(16).padStart(32, "0");
      grid[`${x},${y}`] = id;
      images[id] = {
        width: 512 + (x ? 2 : 0) + (x < 3 ? 2 : 0),
        height: 514,
        content: "full",
      };
    }
  const index: PrivateImageSet = {
    schemaVersion: 1,
    version: "fixture-version",
    solidViews: { imageVersion: "fixture-version", level: 4, rectangles: [] },
    viewDifficulty: { schemaVersion: 1, imageVersion: 'fixture-version', cellSize: 32,
      areas: { 'terrain/edr': [], 'biome/the-work-hell': [] } },
    images,
    levels: { 11: { images: grid } },
    capture: {
      sha256: "fixture-source",
      originX: -17920,
      originY: 0,
      width: 2048,
      height: 1024,
      tileSize: 512,
      overlap: 2,
      maxLevel: 11,
    },
  };
  const areas: AreaDefinition[] = areaIds.map((id, ordinal) => ({
    id,
    label: "Private area " + ordinal,
    originY: 0,
    runs: [[ordinal % 2, 0, 4]],
    cells: 4,
    bounds: { x: -17920, y: (ordinal % 2) * 512, width: 2048, height: 512 },
    difficultyTier: "normal",
    scoring: { area: 1000, position: 4000, maximum: 5000 },
  }));
  const inventory = {
    capture: { sha256: index.capture.sha256 },
    puzzleAreas: [...areas, { ...areas[0], id: "unreviewed", scoring: null }],
  };
  const indexPath = join(root, "index.json"),
    inventoryPath = join(root, "inventory.json");
  await Promise.all([
    writeFile(indexPath, JSON.stringify(index)),
    writeFile(inventoryPath, JSON.stringify(inventory)),
  ]);
  const outputDirectory = join(root, "private"),
    publicConfigPath = join(root, "public/config.json");
  const options = {
    indexPath,
    inventoryPath,
    outputDirectory,
    publicConfigPath,
    referenceRoot: "https://reference.test/map_files/",
  };
  const report = await prepareWorkerData(options);
  const requests: string[] = [];
  const source = createPreparedRoundSource(
    async (path) => {
      requests.push(path);
      return new Response(await readFile(join(outputDirectory, path)), {
        headers: {
          "Content-Type": path.endsWith("json")
            ? "application/json"
            : "application/octet-stream",
        },
      });
    },
    "/images",
    options.referenceRoot,
    random,
  );
  return { index, areas, inventory, source, requests, report, options };
}

describe("prepared private Worker rounds", () => {
  it('omits featureless EDR and Hell from new catalogs and never draws a Hard entry from an older catalog', async () => {
    const f = await fixture(['terrain/edr', 'biome/the-work-hell', 'biome/other'], () => 0);
    f.index.viewDifficulty = { schemaVersion: 1, imageVersion: f.index.version, cellSize: 32,
      areas: Object.fromEntries(f.areas.slice(0, 2).map(area => [area.id, [area.bounds!]])) };
    await writeFile(f.options.indexPath, JSON.stringify(f.index));
    const report = await prepareWorkerData(f.options);
    expect(report.featurelessVariants).toBe(2);
    expect(report.areas).toBe(1);
    const path = join(f.options.outputDirectory, 'game-data/catalog.json');
    const catalog = JSON.parse(await readFile(path, 'utf8')) as PreparedGameCatalog;
    expect(catalog.areas.map(a => a.definition.id)).toEqual(['biome/other']);
    const normal = catalog.areas[0];
    const hard = (id: string, viewDifficulty?: AreaDefinition['viewDifficulty']) => ({
      ...normal, starts: 'f'.repeat(32) + '.bin',
      definition: { ...normal.definition, id, difficultyTier: 'hard' as const, viewDifficulty },
    });
    catalog.areas.unshift(hard('terrain/edr', 'featureless-edr'), hard('biome/the-work-hell', 'hell-background-only'), hard('legacy/plain'));
    await writeFile(path, JSON.stringify(catalog));
    for (let game = 0; game < 2; game++) {
      const rounds = await f.source.sampleRounds(10);
      expect(rounds).toHaveLength(10);
      expect(rounds.every(r => r.area.id === 'biome/other' && r.area.difficultyTier === 'normal')).toBe(true);
    }
    const reads = [...f.requests];
    await f.source.sampleRounds(10); expect(f.requests).toEqual(reads);
    expect(JSON.stringify(await f.source.config())).not.toContain('viewDifficulty');
  });

  it('draws split areas once and freezes the selected point’s tier without mutating the catalog', async () => {
    const f = await fixture(['terrain/edr', 'biome/other'], () => 0);
    const starts = prepareAreaStarts(f.index, f.areas[0]);
    const first = starts.rectangles[0];
    const target = { x: first.x + Math.floor(first.width / 2), y: 0 };
    const opening = { x: first.x, y: first.y, width: 8, height: 4 };
    f.index.viewDifficulty = { schemaVersion: 1, imageVersion: f.index.version, cellSize: 32,
      areas: { 'terrain/edr': [{ x: target.x, y: 0, width: 2048, height: 1024 }] },
      openingLandmarks: { 'terrain/edr': [opening] } };
    await writeFile(f.options.indexPath, JSON.stringify(f.index));
    const report = await prepareWorkerData(f.options);
    expect(report.areas).toBe(2); expect(report.featurelessVariants).toBe(1);
    expect(report.positions).toBe(prepareAreaStarts(f.index, f.areas[1]).pixels + opening.width * opening.height);
    expect(report.featurelessPositions + opening.width * opening.height).toBeLessThan(starts.pixels);
    const rounds = await f.source.sampleRounds(2);
    expect(rounds.map(r => r.area.id)).toEqual(['terrain/edr', 'biome/other']);
    expect(rounds[0].area.difficultyTier).toBe('normal');
    expect(rounds[0].answer).toEqual({ x: opening.x, y: opening.y });
    expect(f.areas[0].difficultyTier).toBe('normal');
  });

  it.each([3, 10])('shares one Holy Mountain/brickwork slot across all depths in a %i-round game', async count => {
    const ids = [1, 2, 3, 4, 5, 6, 'final'].map(depth => `landmark/holy-mountain-${depth}`);
    ids.push(...Array.from({ length: 12 }, (_, n) => `biome/fixture-${n}`));
    const f = await fixture(ids, () => 0);
    for (let game = 0; game < 2; game++) {
      const rounds = await f.source.sampleRounds(count);
      expect(rounds).toHaveLength(count);
      expect(rounds.filter(r => r.area.id.startsWith('landmark/holy-mountain-'))).toHaveLength(1);
      expect(new Set(rounds.map(r => r.area.id)).size).toBe(count);
      for (const round of rounds) {
        expect(round.area).toMatchObject(f.areas.find(area => area.id === round.area.id)!);
        expect(prepareAreaStarts(f.index, round.area).contains(round.answer)).toBe(true);
      }
    }
    expect(f.areas.map(area => area.id)).toEqual(ids);
  });

  it('does not refill the Holy Mountain family when a small collection repeats other areas', async () => {
    const f = await fixture(['landmark/holy-mountain-final', 'landmark/holy-mountain-1', 'biome/other'], () => 0);
    const rounds = await f.source.sampleRounds(10);
    expect(rounds.map(r => r.area.id)).toEqual(['landmark/holy-mountain-final', ...Array(9).fill('biome/other')]);
    const onlyMountains = await fixture(['landmark/holy-mountain-1', 'landmark/holy-mountain-final'], () => 0);
    await expect(onlyMountains.source.sampleRounds(3)).rejects.toThrow('Not enough eligible puzzle areas');
  });

  it('gives all four Sky Temples one ticket across ten rounds, including after a small pool refills', async () => {
    const temples = ['biome/biome_barren', 'biome/biome_potion_mimics', 'biome/biome_darkness', 'biome/biome_boss_sky'];
    const other = 'biome/crypt'; // Temple of the Art has a different setting.
    let draw = 0;
    const { source } = await fixture([...temples, other], () => draw);
    for (const [index, temple] of temples.entries()) {
      // Force a different Sky Temple to the front of each game through its member draw.
      draw = (index + 0.5) / temples.length;
      const rounds = await source.sampleRounds(10);
      expect(rounds.filter(round => temples.includes(round.area.id)).map(round => round.area.id)).toEqual([temple]);
      expect(rounds.filter(round => round.area.id === other)).toHaveLength(9);
    }
  });

  it("samples exact eligible points and the same opaque frames without decoding pixel masks", async () => {
    const f = await fixture(),
      rounds = await f.source.sampleRounds(2);
    expect(new Set(rounds.map((r) => r.area.id)).size).toBe(2);
    for (const round of rounds) {
      expect(
        prepareAreaStarts(f.index, round.area).contains(round.answer),
      ).toBe(true);
      expect(round.frames).toEqual(
        framesForPoint(f.index, round.answer, "/images"),
      );
    }
    const requests = [...f.requests];
    await f.source.sampleRounds(2);
    expect(f.requests).toEqual(requests);
    expect(f.report.areas).toBe(2);
    expect(f.report.excluded).toEqual(["unreviewed"]);
    expect(f.report.gridBytes).toBe(12 + 8 * 16);
    expect(f.report.positions).toBe(321 * 257);
  });

  it("exports only safe reference configuration for Pages and keeps all sampling data private", async () => {
    const f = await fixture(),
      config = await f.source.config();
    expect(
      JSON.parse(await readFile(f.options.publicConfigPath, "utf8")),
    ).toEqual(config);
    const text = JSON.stringify(config);
    for (const forbidden of [
      "private-area",
      "fixture-source",
      "answer",
      "starts",
      "positions",
      "native-grid",
    ])
      expect(text).not.toContain(forbidden);
    expect(config.map.tiles).toBe("https://reference.test/map_files/");
  });

  it("rejects mismatched captures before packaging and rejects corrupt binary masks", async () => {
    const f = await fixture();
    f.inventory.capture.sha256 = "different-capture";
    await writeFile(f.options.inventoryPath, JSON.stringify(f.inventory));
    await expect(prepareWorkerData(f.options)).rejects.toThrow(
      "same captured map",
    );
    const catalog = JSON.parse(
      await readFile(
        join(f.options.outputDirectory, "game-data/catalog.json"),
        "utf8",
      ),
    );
    const bad = createPreparedRoundSource(
      async (path) => {
        if (path.includes("/starts/")) return new Response(new Uint8Array(9));
        return new Response(
          await readFile(join(f.options.outputDirectory, path)),
        );
      },
      "/images",
      "/reference/",
      () => 0,
    );
    await expect(bad.sampleRounds(1)).rejects.toThrow("starting positions");
    expect(catalog.areas).toHaveLength(2);
    await expect(bad.sampleRounds(100)).rejects.toThrow("round count");
  });
});


it('reuses bounded immutable data across Worker requests without sharing pending binding I/O', async () => {
  const { preparedSource } = await import('../workers/noitamap-guessr/src/prepared-source');
  const f = await fixture(), requests: string[] = [];
  const assets = { fetch: async (request: Request) => {
    const path = new URL(request.url).pathname; requests.push(path);
    return new Response(await readFile(join(f.options.outputDirectory, path)));
  } };
  const env = { ASSETS: assets, STREAM_IMAGE_ROOT: '/images', STREAM_REFERENCE_ROOT: '/reference/' };
  const first = preparedSource(env as Parameters<typeof preparedSource>[0]);
  await first.sampleRounds(2); const loaded = requests.length;
  expect(loaded).toBeGreaterThan(2);
  const second = preparedSource(env as Parameters<typeof preparedSource>[0]);
  expect(second).not.toBe(first);
  await second.sampleRounds(2); expect(requests).toHaveLength(loaded);
  const isolated = preparedSource({ ...env, ASSETS: { fetch: assets.fetch } } as Parameters<typeof preparedSource>[0]);
  await isolated.config(); expect(requests).toHaveLength(loaded + 1);
});
