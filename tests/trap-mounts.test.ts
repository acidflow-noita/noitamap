import { readFileSync } from 'node:fs';
import { decode } from 'fast-png';
import { expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import { drawMarkerLayers, markerLayerCapacity } from '../src/telescope/marker-layers';
import { projectMarkerGroup, touchesMarker, type AtlasEntry, type MarkerLayers } from '../src/telescope/marker-projection';
import { MarkerStream } from '../src/telescope/marker-member';
import { restoreMarkers } from '../src/telescope/marker-records';
import { placeTrapMounts } from '../src/telescope/trap-mounts';
import { legacyBakedMarkerData } from '../src/telescope/legacy-baked-markers';
import { trapInput } from '../src/telescope/trap-input';
import { loadTrapArchive } from '../src/telescope/trap-archive';
import { footholdMask } from '../src/telescope/lukki-scenes';
import { encodeScenePixelRuns } from '../src/telescope/scene-pixel-runs';
import { decodePngToRgba } from '../src/telescope/png-decode';
import data from '../src/data/atlas.json';
import Flatbush from 'flatbush';

const atlas: Record<string, AtlasEntry> = data;
const sheet = decode(readFileSync('public/assets/spritesheet.png'));
const daily = 'regular-491315506-full-pixel-v21-instant-gold-cavern-a6b55f3862780aca-cpu';
const archives = [daily];
const roots = [11782, 11832].map(y => ({ type: 'enemies', biome: 'crypt', x: 1414, y: y - 5,
  items: [{ type: 'entity', entity: 'arrowtrap_right', x: 1421, y, id: 'trap-' + y }] }));

it('preserves each native trap mouth, frame origin and alpha stencil on both sides', async () => {
  const zip = await JSZip.loadAsync(readFileSync('public/data.zip'));
  const png = async (path: string) => decodePngToRgba(await zip.file('data/' + path + '.png')!.async('arraybuffer'));
  for (const side of ['left', 'right']) for (const kind of ['arrow','thunder','spit','fire']) {
    const id = kind + 'trap_' + side;
    const a = atlas['enemy:' + id], mouth = await png('buildings_gfx/' + id), stamp = await png('biome_impl/crypt/trap_frame_' + side);
    expect([a.ox, a.oy]).toEqual([side === 'right' ? 15 : ['arrow','thunder'].includes(kind) ? 5 : 4, 10]);
    const mask = atob(a.trap![0] as string);
    for (let i = 0; i < 400; i++) {
      const x = i % 20, y = Math.floor(i / 20);
      if (!!(mask.charCodeAt(i >> 3) & (1 << (i & 7))) !== !!stamp.data[i*4+3]) throw Error(id + ' mask ' + i);
      const u = x - a.ox! + 5, v = y - a.oy! + 5;
      const alpha = u >= 0 && u < 10 && v >= 0 && v < 10 ? mouth.data[(v*10+u)*4+3] : 0;
      if (sheet.data[((a.y+y)*sheet.width+a.x+x)*4+3] !== alpha) throw Error(id + ' shifted ' + i);
    }
  }
});

it('fills the two five-pixel gaps in crypt/pit, preserving the existing bricks, IDs and clicks', async () => {
  const items = await projectMarkerGroup(roots, 0, 35, atlas, false);
  const fresh = structuredClone(items);
  const zip = await JSZip.loadAsync(readFileSync('public/data.zip'));
  const pit = decodePngToRgba(await zip.file('data/biome_impl/crypt/pit.png')!.async('arraybuffer'));
  const mask = { x: 1325, y: 11587, ...footholdMask(encodeScenePixelRuns(pit.data, pit.width, pit.height)) };
  // In this room the underlying Wang lattice is empty under both traps.
  const field = { worldSize: 70, layers: [{ minX: 37, minY: 36, biomeName: 'crypt', width: 104,
    validChunks: new Set(['37,36','38,36','37,37','38,37']), buffer: new Uint8Array(104*108*3) }] };
  await placeTrapMounts({ grid: field }, [mask], atlas, fresh);
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    new Response(readFileSync('src/telescope/legacy-traps.json', 'utf8')));
  try {
    await placeTrapMounts({ archives }, undefined, atlas, items);
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    request.mockRestore();
  }
  const read = (await loadTrapArchive())(daily)!;
  for (const [index, item] of items.entries()) {
    const { osdX: x, osdY: y, spriteKey, w, h } = item;
    expect([x,y,item.poi.id]).toEqual([1421, roots[index].items[0].y, 'trap-' + y]);
    expect((spriteKey as MarkerLayers).mount).toBeDefined();
    expect((fresh[index].spriteKey as MarkerLayers).mount).toEqual((spriteKey as MarkerLayers).mount);
    const painted = new Set<number>();
    let quads = 0;
    drawMarkerLayers(atlas, spriteKey, false, false, w, h, x, y, 0, 0, 0, 0, 1, 0,
      (sx, sy, sw, sh, left, top) => {
        quads++;
        if (sw === 20 && sh === 20) return;
        for (let j=0; j<sh; j++) for (let i=0; i<sw; i++) {
          const pos = (top + j - y + 10) * 20 + left + i - x + 15;
          expect(read(x,y)![pos >> 3] & (1 << (pos & 7))).toBeTruthy();
          if (sheet.data[((sy+j)*sheet.width+sx+i)*4+3]) painted.add(pos);
        }
      });
    expect(painted.size).toBe(87);
    expect(quads).toBe(markerLayerCapacity(spriteKey));
    for (let dx = 5; dx <= 9; dx++) expect(painted.has(200 + dx)).toBe(true);
    expect(touchesMarker(item,atlas,1417,y)).toBe(true);
  }
  const stream = new MarkerStream(atlas, [['0,0', roots.length]], false);
  await stream.project(roots, '0,0', 0, 35, 0, 0);
  const packed = stream.records.finish([['0,0',roots.length]], stream.index());
  await placeTrapMounts({ archives }, undefined, atlas, packed, stream.trapRows);
  const restored = await restoreMarkers(structuredClone(packed), [['0,0', roots]], () => undefined);
  expect(restored.items).toEqual(items);
  const input = { ...restored.bounds, items, atlas, index: Flatbush.from(packed.bounds.data) };
  expect(legacyBakedMarkerData(input, {}, {}, {0:4})?.items).toEqual(items);
  expect(legacyBakedMarkerData(input, {}, {}, {0:5})).toBeNull();
  expect(trapInput({ bakedTrapRenderIds: archives } as any, true)).toBeUndefined();
});
