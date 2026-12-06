// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../src/telescope/instant-terrain-backend', () => ({ usesDirectTerrainGPU: () => false, prepareInstantTerrain: vi.fn() }));
import { addInstantTerrain, clearInstantTerrain } from '../src/telescope/instant-terrain';
import { prepareInstantTerrain } from '../src/telescope/instant-terrain-backend';

afterEach(() => { clearInstantTerrain(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('retires an in-flight renderer before a replacement can display any terrain', async () => {
  const renderer = { invalidate: vi.fn() };
  let resume!: (value: typeof renderer) => void;
  vi.mocked(prepareInstantTerrain).mockReturnValue(new Promise(resolve => { resume = resolve; }));
  const handlers = new Set<() => void>();
  const viewer = { addHandler: (_name: string, handler: () => void) => handlers.add(handler),
    removeHandler: (_name: string, handler: () => void) => handlers.delete(handler) };
  const disposed = vi.fn(), item = vi.fn(), paint = vi.fn(), fallback = vi.fn();
  const gen = { seed: 42, isNGP: false, tileLayers: [], biomeData: { pixels: new Uint32Array(70 * 48) } };
  const pending = addInstantTerrain(viewer, gen, { getWorldSize: () => 70 } as any,
    [], () => true, item, paint, fallback, 0, Promise.resolve(), disposed);
  expect(prepareInstantTerrain).toHaveBeenCalledOnce();
  expect(handlers.size).toBe(1);
  clearInstantTerrain(); resume(renderer);
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(renderer.invalidate).toHaveBeenCalledOnce();
  expect(item).not.toHaveBeenCalled(); expect(paint).not.toHaveBeenCalled();
  expect(fallback).not.toHaveBeenCalled(); expect(disposed).toHaveBeenCalledOnce();
  expect(handlers.size).toBe(0);
});
