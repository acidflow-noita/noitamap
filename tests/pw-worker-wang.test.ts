import { afterEach, expect, it, vi } from 'vitest';

const inputs = vi.hoisted(() => ({
  config: { example: { wangFile: 'tile.png' } } as Record<string, any>,
  scenes: vi.fn(async () => {}), install: vi.fn(async () => {}),
  loadPNG: vi.fn(), generate: vi.fn(async () => []), modules: vi.fn(),
}));
vi.mock('../src/worldgen/scanner', async importOriginal => ({
  ...await importOriginal<typeof import('../src/worldgen/scanner')>(), loadWorldScanner: inputs.modules,
}));
vi.mock('noita-telescope-full-pixels/generator_config.js', () => ({ GENERATOR_CONFIG: inputs.config }));
vi.mock('noita-telescope-full-pixels/png_sanitizer.js', () => ({ loadPNG: inputs.loadPNG }));
vi.mock('../src/telescope/prepared-scenes', () => ({ prepareSceneInputs: inputs.scenes, installPreparedScenes: inputs.install }));

async function worker() {
  vi.resetModules();
  const host = { postMessage: vi.fn(), onmessage: null as any };
  vi.stubGlobal('self', host);
  const modules = {
    GENERATOR_CONFIG: inputs.config, loadPNG: inputs.loadPNG,
    generateBiomeTiles: inputs.generate, prescanSpawnFunctions: (): unknown[] => [],
    updateSettings() {}, setUnlocks() {}, UNLOCKABLES: {},
  };
  inputs.modules.mockResolvedValue(modules);
  await import('../src/telescope/pw-worker');
  return {
    host, modules,
    send: (fields: object) => host.onmessage({ data: { pw: 0, fullPixels: true, ...fields } }),
  };
}

afterEach(() => {
  delete inputs.config.example.wangData;
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it('updates a reused scanner with each owning request’s frozen calendar', async () => {
  const { send, modules } = await worker();
  const update = vi.spyOn(modules, 'updateSettings');
  const before = { year: 2026, month: 12, day: 26, hour: 23, minute: 59, second: 59 };
  const after = { ...before, day: 27, hour: 0, minute: 0, second: 0 };
  await send({ requestId: 1, prepareOnly: true, calendar: before });
  await send({ requestId: 2, prepareOnly: true, calendar: after });
  expect(update.mock.calls).toEqual([[expect.any(Object), before], [expect.any(Object), after]]);
});

it('runs Wang decoding alongside worker setup and joins the in-flight template exactly once', async () => {
  const { send, host, modules } = await worker();
  let loaded!: (image: object) => void, release!: () => void;
  inputs.loadPNG.mockReturnValueOnce(new Promise(resolve => loaded = resolve));
  inputs.modules.mockReturnValueOnce(new Promise(resolve => release = () => resolve(modules)));
  const prewarm = send({ requestId: 1, prepareOnly: true, eagerLayout: true });
  await vi.waitFor(() => expect(inputs.loadPNG).toHaveBeenCalledOnce());
  expect(host.postMessage).not.toHaveBeenCalled();
  expect(inputs.scenes).toHaveBeenCalledExactlyOnceWith(true, true);
  expect(inputs.install).not.toHaveBeenCalled();
  release();
  await prewarm;
  expect(inputs.install).toHaveBeenCalledExactlyOnceWith(modules, true, true);
  const layout = send({ requestId: 2, kind: 'layout' });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(inputs.generate).not.toHaveBeenCalled();
  loaded({ width: 1, height: 1 });
  await layout;
  await send({ requestId: 3, kind: 'layout' });
  expect(inputs.loadPNG).toHaveBeenCalledOnce();
  expect(inputs.generate).toHaveBeenCalledTimes(2);
  expect(host.postMessage.mock.calls.map(call => call[0].success)).toEqual([true, true, true]);
});

it('still installs the catalogue when an early read fails and reuses the installed copy', async () => {
  const { send, host } = await worker();
  inputs.scenes.mockRejectedValueOnce(new Error('unavailable'));
  await send({ requestId: 1, prepareOnly: true });
  await send({ requestId: 2, prepareOnly: true });
  expect(inputs.scenes).toHaveBeenCalledOnce();
  expect(inputs.install).toHaveBeenCalledOnce();
  expect(host.postMessage.mock.calls.map(call => call[0].success)).toEqual([true, true]);
});

it('retries missing template data after a failed optional preload', async () => {
  const { send } = await worker();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  inputs.loadPNG.mockRejectedValueOnce(new Error('temporary read failure')).mockResolvedValueOnce({ width: 2 });
  await send({ requestId: 1, prepareOnly: true, eagerLayout: true });
  await send({ requestId: 2, kind: 'layout' });
  expect(inputs.loadPNG).toHaveBeenCalledTimes(2);
  expect(inputs.config.example.wangData).toEqual({ width: 2 });
  expect(inputs.generate).toHaveBeenCalledOnce();
});

it('transfers the packed spawn buffer with the layout instead of cloning the object list', async () => {
  const { send, host, modules } = await worker();
  inputs.loadPNG.mockResolvedValue({ width: 1 });
  vi.spyOn(modules, 'prescanSpawnFunctions').mockReturnValue([
    { sourceBiome: 'coalmine', x: -513, y: 771, spawnFunctionIndex: 2 },
  ]);
  await send({ requestId: 1, kind: 'layout' });
  const [layout, transfers] = host.postMessage.mock.calls[0];
  expect(layout.spawns.biomes).toEqual(['coalmine']);
  expect(layout.spawns.rows).toEqual(new Int32Array([0, -513, 771, 2]));
  expect(transfers).toContain(layout.spawns.rows.buffer);
});
