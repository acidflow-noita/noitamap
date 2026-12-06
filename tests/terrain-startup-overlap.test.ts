import { createCanvas } from '@napi-rs/canvas';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderFinishedFrame } from '../src/telescope/instant-terrain';
import type { TerrainArtwork } from '../src/telescope/pixel-scene-tile-source';

const plan = { x: -8, y: 16, width: 8, height: 4, pixelWidth: 8, pixelHeight: 4, scale: 1 };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => vi.stubGlobal('document', { createElement: () => createCanvas(1, 1) }));
afterEach(() => vi.unstubAllGlobals());

describe('finished terrain frame startup', () => {
  it.each(['artwork', 'renderer'] as const)('publishes one finished frame when %s is ready first', async first => {
    const inputs = deferred<TerrainArtwork>(), terrain = deferred<CanvasImageSource>();
    const source = createCanvas(8, 4), ctx = source.getContext('2d');
    ctx.fillStyle = '#20c060';
    ctx.fillRect(0, 0, 8, 4);
    const art = { destroy: vi.fn(), paint: vi.fn(async (target: CanvasRenderingContext2D) => {
      target.fillStyle = '#802080';
      target.fillRect(0, 0, 1, 1);
    }) };
    const renderer = { renderViewport: vi.fn(() => terrain.promise) };
    const signal = new AbortController().signal;
    const published = vi.fn();
    const frame = renderFinishedFrame(renderer, plan, signal, inputs.promise);
    void frame.then(published);
    expect(renderer.renderViewport).toHaveBeenCalledExactlyOnceWith(plan, signal);
    const release = {
      artwork: () => inputs.resolve(art),
      renderer: () => terrain.resolve(source as unknown as CanvasImageSource),
    };
    release[first]();
    await Promise.resolve();
    expect(published).not.toHaveBeenCalled();
    release[first === 'renderer' ? 'artwork' : 'renderer']();
    const result = (await frame).getContext('2d')!;
    expect([...result.getImageData(0, 0, 1, 1).data]).toEqual([128, 32, 128, 255]);
    expect([...result.getImageData(2, 1, 1, 1).data]).toEqual([32, 192, 96, 255]);
    expect(art.paint).toHaveBeenCalledOnce();
    expect(renderer.renderViewport).toHaveBeenCalledOnce();
  });

  it('copies the shared GPU buffer immediately and cancels without showing an unfinished frame', async () => {
    const inputs = deferred<TerrainArtwork>();
    const controller = new AbortController();
    const canvas = createCanvas(8, 4);
    const renderer = { renderViewportSync: vi.fn(() => canvas as unknown as CanvasImageSource), renderViewport: vi.fn() };
    const frame = renderFinishedFrame(renderer, plan, controller.signal, inputs.promise);
    expect(renderer.renderViewportSync).toHaveBeenCalledExactlyOnceWith(plan);
    controller.abort();
    await expect(frame).rejects.toMatchObject({ name: 'AbortError' });
    const art = { paint: vi.fn(), destroy: vi.fn() };
    inputs.resolve(art);
    await Promise.resolve();
    expect(art.paint).not.toHaveBeenCalled();
    expect(renderer.renderViewportSync).toHaveBeenCalledOnce();
    expect(renderer.renderViewport).not.toHaveBeenCalled();
  });
});
