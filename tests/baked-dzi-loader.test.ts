import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addBakedDZIsToOSD,
  probeBakedDZIs,
} from "../src/telescope/baked-dzi-loader";
import { skyOverviewVersion } from "../src/sky/overview";
import { TERRAIN_VERSION } from "../src/telescope/terrain-policy";
import { getDailyBakeStatus } from '../src/telescope/daily-bake-status';
import { BAKED_PLACEMENT_VERSION, incompatiblePlacements, obsoleteBakedSnapshot } from '../src/telescope/baked-placements';
import {
  isGLTerrainEnabled,
  isInstantTerrainEnabled,
  setFullPixelTerrainForBake,
} from "../src/renderer_settings";
afterEach(() => {
  setFullPixelTerrainForBake(false);
  vi.unstubAllGlobals();
});
describe("baked DZI rendering", () => {
  it('regenerates from an incompatible middle world without waiting for either side', async () => {
    const waits: AbortSignal[] = [];
    const caller = new AbortController(), sky = vi.fn();
    const seed = 786433191, skyStartedAt = Date.UTC(2026, 11, 3, 11);
    vi.stubGlobal('fetch', vi.fn(async (url: string, { signal }: RequestInit) => {
      if (url.includes('-middle.')) return Response.json({
        seed, world: 'middle', gameMode: 'nightmare', ngPlus: 0, skyStartedAt,
        regions: [{}], placementVersion: BAKED_PLACEMENT_VERSION + 1,
      });
      waits.push(signal!);
      return new Promise<Response>((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)));
    }));
    const result = await probeBakedDZIs('nightmare', seed, caller.signal, sky);
    expect(result).toMatchObject({ baked: false, incompatiblePlacements: true, skyStartedAt });
    expect(sky).not.toHaveBeenCalled();
    expect(waits.map(signal => signal.aborted)).toEqual([true, true]);
    expect(caller.signal.aborted).toBe(false);
  });

  it.each([
    ['nightmare', 786433191, 'patch-d2fd043c83a2d42d3df3c3520fa09697'],
    ['previous-daily', 674809122, 'regular-674809122-full-pixel-v21-instant-gold-cavern-0249e25379e68edc-cpu'],
    ['ng-plus-previous-daily', 674809122, 'ng-plus-674809122-full-pixel-v21-instant-gold-cavern-caaee97d970ce8a6-cpu'],
  ] as const)('rejects the obsolete %s sprites and report data without pinning their seed', async (prefix, seed, renderId) => {
    const ngPlus = prefix.startsWith('ng-plus-') ? 1 : 0;
    const gameMode = prefix === 'nightmare' ? 'nightmare' : 'normal';
    const skyStartedAt = Date.UTC(2026, 11, 12, 0, 3);
    const sky = vi.fn();
    const receipt = JSON.stringify([JSON.stringify([gameMode, ngPlus, seed, 'middle', 'map.dzi', renderId, 'time'])]);
    expect(obsoleteBakedSnapshot(receipt)).toBe(true);
    expect(obsoleteBakedSnapshot(receipt.replace(renderId, 'replacement'))).toBe(false);
    expect(obsoleteBakedSnapshot()).toBe(false);
    expect(incompatiblePlacements({ renderId: 'replacement', placementVersion: BAKED_PLACEMENT_VERSION })).toBe(false);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const world = new URL(url).hostname.split('.')[0].split('-').at(-1)!;
      return { ok: true, json: async () => ({ world, seed, renderId, gameMode, ngPlus, skyStartedAt, regions: [{}] }) };
    }));
    expect(await probeBakedDZIs(prefix, seed, undefined, sky))
      .toMatchObject({ baked: false, incompatiblePlacements: true, skyStartedAt });
    expect(sky).not.toHaveBeenCalled();
  });

  it('rejects an incompatible side world before attaching any region and accepts a corrected publication', async () => {
    let stale = true;
    vi.stubGlobal('fetch', async (url: string) => {
      const world = new URL(url).hostname.split('.')[0].split('-').at(-1)!;
      const pw = ['left', 'middle', 'right'].indexOf(world) - 1;
      return { ok: true, json: async () => ({ world, seed: 674809122, baked: true, complete: true, renderId: 'replacement',
        placementVersion: stale && pw === 1 ? BAKED_PLACEMENT_VERSION + 1 : BAKED_PLACEMENT_VERSION,
        regions: [{ pw, dzi: 'map.dzi', minX: 0, minY: -31744, fullW: 35840, fullH: 73728 }] }) };
    });
    expect(await probeBakedDZIs('previous-daily', 674809122)).toMatchObject({ baked: false, incompatiblePlacements: true });
    stale = false;
    expect(await probeBakedDZIs('previous-daily', 674809122)).toMatchObject({ baked: true });
  });

  it('can paint the middle manifest’s sky while an outer-world manifest is still in flight', async () => {
    let releaseEast!: () => void;
    const east = new Promise<void>(done => { releaseEast = done; });
    const reads = vi.fn(async (url: string) => {
      const world = new URL(url).hostname.split('.')[0].split('-').at(-1)!;
      if (world === 'right') await east;
      const pw = ['left', 'middle', 'right'].indexOf(world) - 1;
      return { ok: true, json: async () => ({ seed: 212, world, generatedAt: '2026-12-02T12:00:00Z',
        regions: [{ pw, dzi: 'map.dzi', minX: 0, minY: 0, fullW: 35840, fullH: 73728 }] }) };
    });
    vi.stubGlobal('fetch', reads);
    const sky = vi.fn(), terrain = vi.fn();
    const publication = probeBakedDZIs('daily', 212, undefined, sky).then(terrain);
    await vi.waitFor(() => expect(sky).toHaveBeenCalledExactlyOnceWith(212, {}, '2026-12-02T12:00:00Z'));
    expect(terrain).not.toHaveBeenCalled();
    releaseEast();
    await publication;
    expect(terrain).toHaveBeenCalledWith(expect.objectContaining({ baked: true }));
    expect(reads).toHaveBeenCalledTimes(3);
  });

  it.each(['daily', 'previous-daily'] as const)('uses one seed-specific overview from the middle %s publication', async prefix => {
    const startedAt = 1796175745950;
    let version: number | undefined = skyOverviewVersion;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const world = new URL(url).hostname.split('.')[0].split('-').at(-1)!;
      const pw = ['left', 'middle', 'right'].indexOf(world) - 1;
      return { ok: true, json: async () => ({ seed: 212, world, skyStartedAt: startedAt,
        ...(world === 'middle' && { skyOverviewVersion: version }),
        regions: [{ pw, dzi: 'map.dzi', minX: 0, minY: 0, fullW: 35840, fullH: 73728 }] }) };
    }));
    expect(await probeBakedDZIs(prefix, 212)).toMatchObject({ baked: true, skyStartedAt: startedAt,
      skyOverviewUrl: `https://${prefix}-middle.acidflow.stream/sky-overview-v${skyOverviewVersion}-212-${startedAt}.webp` });
    version = skyOverviewVersion - 1;
    expect(await probeBakedDZIs(prefix, 212)).not.toHaveProperty('skyOverviewUrl');
    version = undefined;
    const legacy = await probeBakedDZIs(prefix, 212);
    expect(legacy.baked).toBe(true);
    expect(legacy).not.toHaveProperty('skyOverviewUrl');
    expect((await probeBakedDZIs(prefix, 213)).baked).toBe(false);
  });

  it('retains each available Regular revision while the three origins roll over', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const world = new URL(url).hostname.split('-')[1].split('.')[0];
      const pw = ['left', 'middle', 'right'].indexOf(world) - 1;
      return { ok: true, json: async () => ({ seed: 206, world, renderId: [undefined, 'new', 'old'][pw + 1],
        regions: [{ pw, dzi: 'map.dzi', minX: 0, minY: 0, fullW: 35840, fullH: 73728 }] }) };
    }));
    const result = await probeBakedDZIs('daily', 206);
    if (!result.baked) throw Error(result.reason);
    expect(result.renderId).toBeUndefined();
    expect(result.worldRenderIds).toEqual({ left: undefined, middle: 'new', right: 'old' });
    expect(result.placements).toHaveLength(3);
  });

  it.each([
    { label: 'background-only stitch', manifest: { baked: false }, neutral: true },
    { label: 'stitch before decoration support', manifest: {}, neutral: true },
    { label: 'flattened stitch', manifest: { baked: true }, neutral: false },
    { label: 'native bake without decoration flag', manifest: { terrainVersion: TERRAIN_VERSION, complete: true }, neutral: false },
    { label: 'conflicting native metadata', manifest: { baked: false, complete: true, terrainVersion: TERRAIN_VERSION }, neutral: false },
    { label: 'unknown foreground format', manifest: { baked: false, moonLayerVersion: 2 }, neutral: false },
  ])('preserves Moon ownership for a legacy $label', async ({ manifest, neutral }) => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const world = new URL(url).hostname.split('.')[0].split('-').at(-1)!;
      const pw = ['left', 'middle', 'right'].indexOf(world) - 1;
      return { ok: true, json: async () => ({ seed: 207, world,
        ...(pw === 0 ? manifest : { baked: true }),
        regions: [{ pw, dzi: 'map.dzi', minX: 0, minY: 0, fullW: 35840, fullH: 73728 }] }) };
    }));
    const result = await probeBakedDZIs('previous-daily', 207);
    if (!result.baked) throw Error(result.reason);
    expect(result.placements.map(r => !!r.neutralMoons)).toEqual([false, neutral, false]);
  });

  it.each([undefined, 1, 2])('preserves the published terrain and recognizes neutral Moon version %s per world', async version => {
    const fetcher = vi.fn(async (url: string) => {
      const world = new URL(url).hostname.split('.')[0].split('-').at(-1);
      const pw = ['left', 'middle', 'right'].indexOf(world!) - 1;
      return { ok: true, json: async () => ({ seed: 214, world, baked: true, complete: true,
        moonLayerVersion: pw === 0 ? version : 1, terrainVersion: TERRAIN_VERSION,
        regions: [{ pw, dzi: 'map.dzi', minX: 0, minY: 0, fullW: 35840, fullH: 73728 }] }) };
    });
    vi.stubGlobal('fetch', fetcher);
    const result = await probeBakedDZIs('daily', 214);
    expect(result.baked).toBe(true);
    if (result.baked) expect(result.placements.map(r => !!r.neutralMoons)).toEqual([true, version === 1, true]);
  });

  it('allows live NG+1 before publication and keeps partial or previously seen bakes out of the generator', async () => {
    const seed = 117, missing = { ok: false };
    const fetcher = vi.fn(async (_url: string): Promise<any> => missing);
    vi.stubGlobal('fetch', fetcher);
    const probe = () => probeBakedDZIs('ng-plus-daily', seed);
    expect(await probe()).toMatchObject({ baked: false, unpublishedNGPlus: true });
    const manifest = (url: string) => {
      const world = new URL(url).hostname.split('.')[0].split('-').at(-1)!;
      const pw = ['left', 'middle', 'right'].indexOf(world) - 1;
      return { ok: true, json: async () => ({ seed, world, gameMode: 'normal', ngPlus: 1,
        complete: true, baked: true, renderId: 'first-ng-plus', terrainVersion: TERRAIN_VERSION,
        regions: [{ pw, dzi: 'map.dzi', minX: [-53760, -16384, 16384][pw + 1], minY: -31744,
          fullW: pw ? 37376 : 32768, fullH: 73728 }] }) };
    };
    fetcher.mockImplementation(async url => url.includes('middle') ? manifest(url) : missing);
    expect(await probe()).toEqual({ baked: false, reason: expect.any(String) });
    fetcher.mockImplementation(async url => manifest(url));
    const ready = await probe();
    expect(ready).toMatchObject({ baked: true, prefix: 'ng-plus-daily', placements: [
      { x: -53760, width: 37376 }, { x: -16384, width: 32768 }, { x: 16384, width: 37376 },
    ] });
    fetcher.mockResolvedValue(missing);
    expect(await probe()).toEqual({ baked: false, reason: expect.any(String) });
    expect(await probeBakedDZIs('ng-plus-daily', seed + 1)).toMatchObject({ baked: false, unpublishedNGPlus: true });
  });

  it.each([0, 1, 2])('clips the old scale footprints only in the central world of a legacy bake (physics revision %i)', async version => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const pw = ['left', 'middle', 'right'].indexOf(new URL(url).hostname.split('-')[1].split('.')[0]) - 1;
      return { ok: true, json: async () => ({ seed: 1607074962, baked: true, physicsSpritesVersion: version,
        regions: [{ pw, dzi: 'map.dzi', minX: pw * 35840 - 17920, minY: -31744, fullW: 35840 }] }) };
    }));
    const result = await probeBakedDZIs('daily', 1607074962);
    expect(result.baked && result.placements.filter(p => p.legacyScaleStones).map(p => p.pw)).toEqual(version ? [] : [0]);
    expect(result.baked && result.placements.filter(p => p.legacyStatueCenters).map(p => p.pw)).toEqual(version < 2 ? [-1, 0, 1] : []);
  });

  it.each([0, 1])('clips only obsolete final crystals in a regular bake with crystal version %i', async version => {
    const worlds = ['left','middle','right'];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const pw = worlds.indexOf(new URL(url).hostname.split('-')[1].split('.')[0]) - 1;
      return { ok: true, json: async () => ({ seed: 499625176, baked: true, templeCrystalVersion: version, physicsSpritesVersion: 1,
        regions: [{ pw, dzi: 'map.dzi', minX: pw * 35840 - 17920, minY: -31744, fullW: 35840 }] }) };
    }));
    const result = await probeBakedDZIs('daily', 499625176);
    if (!result.baked) throw Error(result.reason);
    for (const placement of result.placements) {
      const item = { source: {}, getContentSize: () => ({ x: 35840, y: 73728 }), setCroppingPolygons: vi.fn() };
      addBakedDZIsToOSD({ addTiledImage: (args: any) => args.success({ item }) }, [placement]);
      if (version) { expect(item.setCroppingPolygons).not.toHaveBeenCalled(); continue; }
      const [outer, ...holes] = item.setCroppingPolygons.mock.calls[0][0];
      expect(outer).toEqual([{x:0,y:0},{x:35840,y:0},{x:35840,y:73728},{x:0,y:73728}]);
      expect(holes).toHaveLength(placement.pw === 0 ? 1 : 2);
      for (const hole of holes) {
        const [topLeft,bottomLeft,bottomRight,topRight] = hole;
        expect(bottomRight.x - topLeft.x).toBe(8);
        expect(bottomRight.y - topLeft.y).toBe(14);
        expect(bottomLeft.x).toBe(topLeft.x); expect(topRight.y).toBe(topLeft.y);
      }
      expect(holes.map(([p]: [{x: number; y: number}]) => [p.x+4+placement.x,p.y+7+placement.y]))
        .toEqual(placement.pw === 0 ? [[1830,13108]] : [[placement.pw*35840+2280,13226],[placement.pw*35840+1830,13108]]);
    }
  });

  it.each(['valid', 'preserved', 'absent', 'stale', 'missing-file-name', 'oversized'])(
    'keeps Daily usable with a %s optional liquid mask, without fetching masks on startup', async mode => {
      const sha256 = 'a'.repeat(64), renderId = 'seed-render-liquid1';
      const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({
        seed: 901, complete: true, baked: true, terrainVersion: TERRAIN_VERSION, renderId,
        liquidMask: mode === 'absent' ? undefined : { version: 1, seed: mode === 'stale' ? 900 : 901,
          capturedVersion: mode === 'preserved' ? 1 : undefined,
          renderId, path: mode === 'missing-file-name' ? '../secret.bin' : 'liquid-mask.bin',
          bytes: mode === 'oversized' ? 26 * 1024 * 1024 : 512, sha256 },
        regions: [{ pw: 0, dzi: 'map.dzi', minX: -17920, minY: -31744, fullW: 35840 }],
      }) }));
      vi.stubGlobal('fetch', fetcher);
      const result = await probeBakedDZIs('daily', 901);
      expect(result.baked).toBe(true); expect(fetcher).toHaveBeenCalledTimes(3);
      if (result.baked) for (const placement of result.placements) {
        if (mode === 'valid' || mode === 'preserved') expect(placement.liquidMask).toMatchObject({
          url: expect.stringContaining(`/liquid-mask.bin?v=${sha256}`), bytes: 512, sha256,
          preservesCapturedFluids: mode === 'preserved',
        });
        else expect(placement.liquidMask).toBeUndefined();
      }
    });
  it.each(['missing', 'stale', 'invalid', 'network'])(
    'reports an unavailable bake when a world manifest is %s', async failure => {
      vi.stubGlobal('fetch', vi.fn(async () => {
        if (failure === 'network') throw new TypeError('Network unavailable');
        return {
          ok: failure !== 'missing',
          json: async () => failure === 'invalid' ? {} : { seed: 900, regions: [{}] },
        };
      }));
      expect((await probeBakedDZIs('daily', 901)).baked).toBe(false);
      expect(getDailyBakeStatus('daily', 901)).toBe('unavailable');
      expect(getDailyBakeStatus('daily', 900)).toBeNull();
    },
  );

  it('does not report a cancelled probe as a failed daily bake', async () => {
    const controller = new AbortController();
    vi.stubGlobal('fetch', vi.fn(async () => {
      controller.abort();
      throw new DOMException('Cancelled', 'AbortError');
    }));
    await probeBakedDZIs('daily', 902, controller.signal);
    expect(getDailyBakeStatus('daily', 902)).toBe('unknown');
  });

  it('keeps a successful retry when an older probe fails later', async () => {
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal('fetch', vi.fn(async () => { await waiting; return { ok: false }; }));
    const old = probeBakedDZIs('daily', 903);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({
      seed: 903, regions: [{ pw: 0, dzi: 'map.dzi', minX: 0, minY: 0, fullW: 35840 }],
    }) })));
    await probeBakedDZIs('daily', 903);
    release();
    await old;
    expect(getDailyBakeStatus('daily', 903)).toBe('ready');
  });

  it.each(["daily", "previous-daily"] as const)(
    "loads published %s bakes independently of the live GPU cache revision",
    async (prefix) => {
      vi.stubGlobal("window", {
        location: { hostname: "localhost", search: "?terrain=gpu" },
      });
      // The deployed CPU baker currently publishes v9. A newer live renderer
      // revision must not turn an available daily bake into local generation.
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          const world = url.match(/-(left|middle|right)\./)![1];
          const pw = { left: -1, middle: 0, right: 1 }[world]!;
          return {
            ok: true,
            json: async () => ({
              seed: 239365546,
              world,
              terrainVersion: "full-pixel-v9",
              complete: true,
              baked: true,
              generatedAt: "2026-09-28T00:07:46.454Z",
              regions: [{
                pw,
                dzi: "map.dzi",
                minX: -17920 + pw * 35840,
                minY: -31744,
                fullW: 35840,
                fullH: 73728,
              }],
            }),
          };
        }),
      );
      expect(isInstantTerrainEnabled()).toBe(true);
      expect(isGLTerrainEnabled()).toBe(false);
      const result = await probeBakedDZIs(prefix, 239365546);
      expect(result.baked).toBe(true);
      expect(getDailyBakeStatus(prefix, 239365546)).toBe('ready');
      if (result.baked) {
        expect(result.decorationsBaked).toBe(true);
        expect(result.placements.map(p => p.pw)).toEqual([-1, 0, 1]);
        expect(result.placements.map(p => p.dziUrl)).toEqual(
          ["left", "middle", "right"].map(world =>
            `https://${prefix}-${world}.acidflow.stream/map.dzi`),
        );
        // This flag certifies the current renderer's pixels, not whether the
        // independently published daily map is usable.
        expect(result.fullPixelsBaked).toBe(false);
      }
    },
  );

  it("preserves alpha and all mip levels on the baked overlay", () => {
    const source: Record<string, any> = { minLevel: 0 };
    addBakedDZIsToOSD(
      {
        addTiledImage(options: any) {
          options.success({ item: { source } });
        },
      },
      [
        {
          pw: 0,
          dziUrl: "https://daily-middle.acidflow.stream/map.dzi",
          x: 0,
          y: 0,
          width: 35840,
          bust: "today",
        },
      ],
    );
    expect(source.hasTransparency()).toBe(true);
    expect(source.minLevel).toBe(0);
    expect(source.__bakedDzi).toBe(true);
    expect(source.queryParams).toBe("?v=today");
    expect(source.downloadTileStart).toBeUndefined();
  });
  it("reuses downloaded pixels for an exact bake and requests fresh bytes on retry", async () => {
    const source: Record<string, any> = {};
    const base = 'https://daily-middle.acidflow.stream';
    addBakedDZIsToOSD({ addTiledImage: (options: any) => options.success({ item: { source } }) },
      [{ pw: 0, dziUrl: base + '/map.dzi', x: 0, y: 0, width: 35840, bust: '2026-12-02T10:51:12.751Z' }]);
    const src = base + '/map_files/11/0_0.webp' + source.queryParams;
    const job = { src, jobId: 1, timeout: 30000, tries: 1, userData: {}, finish: vi.fn(), fail: vi.fn() };
    const fetch = vi.fn(async () => new Response(new Blob(['tile'], { type: 'image/webp' })));
    vi.stubGlobal('fetch', fetch);
    await source.downloadTileStart(job);
    expect(fetch).toHaveBeenCalledWith(src, expect.objectContaining({ cache: 'force-cache' }));
    expect(job.finish).toHaveBeenCalledWith(expect.any(Blob), null, 'rasterBlob');
    job.tries++;
    fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await source.downloadTileStart(job);
    expect(fetch).toHaveBeenLastCalledWith(src, expect.objectContaining({ cache: 'reload' }));
    expect(job.fail).toHaveBeenCalledOnce();
    expect(job.finish).toHaveBeenCalledTimes(1);
    const unversioned = src.split('?')[0];
    await source.downloadTileStart({ ...job, src: unversioned, tries: 1 });
    expect(fetch).toHaveBeenLastCalledWith(unversioned, expect.objectContaining({ cache: 'default' }));
  });
  it('retries a failed cached tile once within its first OSD job', async () => {
    const source: Record<string, any> = {};
    const origin = 'https://previous-daily-middle.acidflow.stream';
    addBakedDZIsToOSD({ addTiledImage: (options: any) => options.success({ item: { source } }) },
      [{ pw: 0, dziUrl: origin + '/map.dzi', x: -17920, y: -31744, width: 35840, bust: '2026-12-02T10:51:12.751Z' }]);
    const src = origin + '/map_files/17/35_61.webp' + source.queryParams;
    const job = { src, jobId: 1, timeout: 30000, tries: 1, userData: {}, finish: vi.fn(), fail: vi.fn() };
    const fetcher = vi.fn().mockResolvedValueOnce(new Response('<html>', { headers: { 'Content-Type': 'text/html' } }))
      .mockResolvedValueOnce(new Response(new Blob(['tile'], { type: 'image/webp' })));
    vi.stubGlobal('fetch', fetcher);
    await source.downloadTileStart(job);
    expect(fetcher.mock.calls.map(([url, options]) => [url, options.cache])).toEqual([[src, 'force-cache'], [src, 'reload']]);
    expect(job.finish).toHaveBeenCalledOnce();
    expect(job.fail).not.toHaveBeenCalled();

    fetcher.mockClear().mockResolvedValue(new Response(null, { status: 503 }));
    await source.downloadTileStart(job);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(job.fail).toHaveBeenCalledOnce();
  });
  it('reopens the saved DZI geometry only for the same publication and world', () => {
    const entries = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => entries.get(k), setItem: (k: string, v: string) => entries.set(k, v) });
    class DziTileSource {
      constructor(readonly descriptor: unknown) {}
      configure(descriptor: unknown) { return descriptor; }
    }
    vi.stubGlobal('OpenSeadragon', { DziTileSource });
    const image = { Size: { Width: 35840, Height: 73728 }, TileSize: 512, Overlap: 2, Format: 'webp' };
    const inputs: unknown[] = [];
    const viewer = { addTiledImage(options: any) {
      inputs.push(options.tileSource);
      options.success({ item: { source: { Image: image } } });
    } };
    const p = { pw: 0, x: 0, y: 0, width: 35840, dziUrl: 'https://daily-middle.acidflow.stream/map.dzi',
      bust: '2026-12-02T10:51:12.751Z' };
    addBakedDZIsToOSD(viewer, [p]);
    addBakedDZIsToOSD(viewer, [p]);
    addBakedDZIsToOSD(viewer, [{ ...p, bust: '2026-12-02T11:00:00Z' }]);
    addBakedDZIsToOSD(viewer, [{ ...p, dziUrl: 'https://daily-left.acidflow.stream/map.dzi' }]);
    expect(inputs[0]).toBe(p.dziUrl + '?v=2026-12-02T10%3A51%3A12.751Z');
    expect(inputs[1]).toEqual(new DziTileSource({ Image: image }));
    expect(inputs[2]).toBe(p.dziUrl + '?v=2026-12-02T11%3A00%3A00Z');
    expect(inputs[3]).toEqual(expect.stringContaining('daily-left.acidflow.stream/map.dzi?v='));
  });
  it.each(["0", "1"])(
    "uses completed full-pixel bakes with live rendering disabled, ignoring old preference (%s)",
    async (preference) => {
      vi.stubGlobal("localStorage", { getItem: () => preference });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => ({
          ok: true,
          json: async () => ({
            seed: 123,
            terrainVersion: TERRAIN_VERSION,
            complete: true,
            baked: true,
            regions: [
              {
                pw: 0,
                dzi: "map.dzi",
                minX: 0,
                minY: 0,
                fullW: 35840,
                fullH: 73728,
              },
            ],
          }),
        })),
      );
      const result = await probeBakedDZIs("daily", 123);
      expect(result.baked).toBe(true);
      expect(isGLTerrainEnabled()).toBe(false);
      if (result.baked) {
        expect(result.decorationsBaked).toBe(true);
        expect(result.fullPixelsBaked).toBe(true);
      }
    },
  );
  it("does not label legacy or mixed daily worlds as already full-pixel", async () => {
    vi.stubGlobal("localStorage", { getItem: () => "0" });
    for (const legacy of [
      {},
      { complete: false, terrainVersion: TERRAIN_VERSION },
      { complete: true, terrainVersion: "obsolete-renderer" },
    ]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => ({
          ok: true,
          json: async () => ({
            seed: 123,
            baked: true,
            regions: [{ pw: 0, dzi: "map.dzi" }],
            ...(url.includes("-left.")
              ? legacy
              : { complete: true, terrainVersion: TERRAIN_VERSION }),
          }),
        })),
      );
      const result = await probeBakedDZIs("previous-daily", 123);
      expect(result.baked).toBe(true);
      if (result.baked) expect(result.fullPixelsBaked).toBe(false);
    }
  });
  it("marks a completed previous-daily map full-pixel as well", async () => {
    vi.stubGlobal("localStorage", { getItem: () => "0" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          seed: 123,
          baked: true,
          complete: true,
          terrainVersion: TERRAIN_VERSION,
          regions: [{ pw: 0, dzi: "map.dzi" }],
        }),
      })),
    );
    const result = await probeBakedDZIs("previous-daily", 123);
    expect(result.baked && result.fullPixelsBaked).toBe(true);
  });
  it("rejects coarse or incomplete bakes in explicit offline full-pixel mode", async () => {
    setFullPixelTerrainForBake(true);
    for (const incomplete of [
      {},
      { terrainVersion: TERRAIN_VERSION, complete: false },
      { terrainVersion: "full-pixel-v9", complete: true },
    ]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => ({
          ok: true,
          json: async () => ({
            seed: 123,
            ...incomplete,
            regions: [{ dzi: "map.dzi" }],
          }),
        })),
      );
      expect((await probeBakedDZIs("daily", 123)).baked).toBe(false);
    }
  });
  it.each(["missing", "wrong-seed"])(
    "leaves approximate generation selected when a daily world is %s",
    async (failure) => {
      vi.stubGlobal("localStorage", { getItem: () => "1" });
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => ({
          ok: !(failure === "missing" && url.includes("-right.")),
          json: async () => ({
            seed:
              failure === "wrong-seed" && url.includes("-right.") ? 456 : 123,
            baked: true,
            complete: true,
            terrainVersion: TERRAIN_VERSION,
            regions: [{ pw: 0, dzi: "map.dzi" }],
          }),
        })),
      );
      expect((await probeBakedDZIs("daily", 123)).baked).toBe(false);
      expect(isGLTerrainEnabled()).toBe(false);
    },
  );
});
