import { expect, it } from 'vitest';
import { decodeCluePixels, openingCamera } from '../../../src/guessr/private-clue';
import { ClueImages } from '../src/clue-images';

it('sends precisely the 27 by 12 opening across two private source tiles and reuses its compressed pixels', async () => {
  const root = 'https://fixture.invalid/images',
    id = 'a'.repeat(32),
    other = 'b'.repeat(32);
  const frames = [
    { image: root + '/' + id + '.webp', x: -512, y: -256, width: 512, height: 512 },
    { image: root + '/' + other + '.webp', x: 0, y: -256, width: 512, height: 512 },
  ];
  const samples = [
    'UklGRi4AAABXRUJQVlA4TCIAAAAv/8F/AAfQjkZ0pf8BgUCyv/cMRfQ/4z//+c9//vOf//wf',
    'UklGRi4AAABXRUJQVlA4TCIAAAAv/8F/AAdQs2pVrv8BgUCyv/cMRfQ/4z//+c9//vOf//wf',
  ];
  let reads = 0;
  const images = new ClueImages(async (input) => {
    reads++;
    return new Response(
      Uint8Array.from(atob(samples[input === frames[0].image ? 0 : 1]), (v) => v.charCodeAt(0)),
    );
  });
  const view = await images.opening('test', frames, root);
  const pixels = await decodeCluePixels(
    openingCamera,
    Uint8Array.from(atob(view.opening), (c) => c.charCodeAt(0)),
  );
  expect(pixels.length).toBe(27 * 12 * 4);
  for (let y = 0; y < 12; y++)
    for (let x = 0; x < 27; x++) {
      const p = (y * 27 + x) * 4;
      expect([...pixels.subarray(p, p + 4)]).toEqual(x < 14 ? [17, 29, 43, 255] : [90, 102, 114, 255]);
    }
  expect(await images.opening('test', frames, root)).toEqual(view);
  const wide = { dx: 0, dy: 0, level: 1 };
  const again = await decodeCluePixels(wide, await images.render('test', frames, root, wide));
  expect([...again.subarray(0, 4)]).toEqual([17, 29, 43, 255]);
  expect([...again.subarray(-4)]).toEqual([90, 102, 114, 255]);
  expect(reads).toBe(2);
});
