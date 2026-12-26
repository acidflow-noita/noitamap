// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";

vi.mock("../src/data-archive", () => ({ getDataZip: vi.fn(async () => ({})) }));
vi.mock("../src/renderer_settings", () => ({
  useRenderPerfGeneration: () => true,
  isInstantTerrainEnabled: vi.fn(() => true),
}));
vi.mock("../src/worldgen/art", () => ({
  loadWorldArt: vi.fn(),
}));
vi.mock("../src/telescope/telescope-cache-version", () => ({
  ensureTelescopeCacheVersion: vi.fn(async () => {}),
}));
vi.mock("../src/telescope/prepared-scenes", () => ({
  prepareSceneInputs: vi.fn(async () => {}),
  installPreparedScenes: vi.fn(async () => {}),
}));
vi.mock("../src/telescope/prepared-scene-pixels", () => ({ restorePreparedScenePixels: vi.fn() }));
vi.mock("../src/telescope/pw-worker?worker", () => ({ default: class {} }));
import { loadWorldArt } from "../src/worldgen/art";
import { initTelescope } from "../src/telescope/telescope-adapter";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(['ready', 'missing', 'cancelled'] as const)(
  'runs the packaged layout while the render index is pending, then handles %s', async state => {
    vi.resetModules();
    const [assets, renderer, loader, api, pool] = await Promise.all([
      import('../src/data-archive'), import('../src/renderer_settings'), import('../src/worldgen/art'),
      import('../src/telescope/telescope-adapter'), import('../src/telescope/pw-worker-pool'),
    ]);
    vi.mocked(renderer.isInstantTerrainEnabled).mockReturnValue(true);
    let open!: (index: any) => void;
    const index = new Promise<any>(resolve => { open = resolve; });
    vi.mocked(assets.getDataZip).mockClear().mockReturnValue(index);
    const close = vi.fn(), loadPNG = vi.fn(async () => ({ data: new Uint8Array(70 * 48 * 4) }));
    vi.mocked(loader.loadWorldArt).mockResolvedValue({ GENERATOR_CONFIG: {}, updateSettings: vi.fn(), loadPNG } as any);
    const layout = vi.spyOn(pool.ParallelWorldWorkerPool.prototype, 'startCompiledLayout').mockReturnValue({
      layout: Promise.resolve({ layers: [], spawns: {} as any, snapshot: { close } as unknown as MessagePort }),
      packets: [],
    });
    const controller = new AbortController();
    const onTerrainReady = vi.fn(() => { throw Error('reached renderer'); });
    const generation = api.generateDynamicMap({
      seed: 100, parallelWorlds: [0, -1, 1], workerLayout: true, onInventory: vi.fn(),
      onTerrainReady, signal: controller.signal,
    });
    const result = generation.catch(e => e);
    try {
      await vi.waitFor(() => expect(layout).toHaveBeenCalledOnce());
      expect(onTerrainReady).not.toHaveBeenCalled();
      expect(loadPNG).toHaveBeenCalledTimes(3);
      expect(assets.getDataZip).toHaveBeenCalledOnce();
      if (state === 'cancelled') controller.abort();
      else open(state === 'ready' ? {} : null);
      const outcome = await result;
      if (state === 'ready') {
        expect(outcome.message).toBe('reached renderer');
        expect(onTerrainReady).toHaveBeenCalledOnce();
      } else {
        if (state === 'cancelled') expect(outcome.name).toBe('AbortError');
        else expect(outcome.message).toContain('Game asset index failed');
        expect(onTerrainReady).not.toHaveBeenCalled();
        expect(close).toHaveBeenCalledOnce();
      }
    } finally { open({}); controller.abort(); await result; }
  },
);

it("joins and promotes background Telescope initialization without waiting for its queued idle callback", async () => {
  const idle = vi.fn(() => 1),
    cancel = vi.fn();
  vi.stubGlobal("requestIdleCallback", idle);
  vi.stubGlobal("cancelIdleCallback", cancel);
  const loads: string[] = [];
  const config = Object.fromEntries(
    Array.from({ length: 12 }, (_, i) => [
      `biome-${i}`,
      { wangFile: `wang/${i}.png` },
    ]),
  );
  const modules = {
    GENERATOR_CONFIG: config, updateSettings: vi.fn(),
    loadPNG: vi.fn(async (file: string) => {
      loads.push(file);
      return { data: new Uint8Array(4) };
    }),
  };
  vi.mocked(loadWorldArt).mockClear().mockResolvedValue(modules as any);
  const background = initTelescope({ background: true });
  await vi.waitFor(() => expect(idle).toHaveBeenCalledOnce());
  expect(loads.filter((file) => file.startsWith("wang/"))).toHaveLength(0);
  const foreground = initTelescope();
  await Promise.all([background, foreground]);
  expect(cancel).toHaveBeenCalledWith(1);
  expect(loadWorldArt).toHaveBeenCalledOnce();
  expect(loads.filter((file) => file.startsWith("wang/"))).toHaveLength(12);
  for (const entry of Object.values(config))
    expect(entry).toHaveProperty("wangData");
});

it.each([true, false])('keeps the full archive requirement for generation and the legacy path (HD=%s)', async instant => {
  vi.resetModules();
  const [assets, renderer, loader, api] = await Promise.all([import('../src/data-archive'),
    import('../src/renderer_settings'), import('../src/worldgen/art'), import('../src/telescope/telescope-adapter')]);
  vi.mocked(renderer.isInstantTerrainEnabled).mockReturnValue(instant);
  vi.mocked(assets.getDataZip).mockClear().mockResolvedValue(null);
  const modules = { updateSettings: vi.fn(), GENERATOR_CONFIG: {} };
  vi.mocked(loader.loadWorldArt).mockResolvedValue(modules as any);
  const presentation = api.initTelescope({ presentationOnly: true });
  if (instant) {
    await presentation;
    expect(assets.getDataZip).not.toHaveBeenCalled();
    await expect(api.initTelescope()).rejects.toThrow('Game asset index failed');
  } else await expect(presentation).rejects.toThrow('Game asset index failed');
  expect(assets.getDataZip).toHaveBeenCalledOnce();
});
