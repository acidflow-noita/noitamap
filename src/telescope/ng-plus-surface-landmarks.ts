import { getDataZip } from '../data-archive';
import { decodePngToRgba } from './png-decode';
import packed from 'virtual:noitamap-ng-landmarks';
import { prepareLandmarks, type NGPlusSurfaceLandmarkMask } from './ng-plus-landmark-data';
export type { NGPlusSurfaceLandmarkMask } from './ng-plus-landmark-data';

function unpack(value: string, size: number) {
  const raw = atob(value);
  if (raw.length !== size) throw Error('Invalid NG+ landmark mask size');
  const bits = new Uint8Array(size);
  for (let i = 0; i < size; i++) bits[i] = raw.charCodeAt(i);
  return bits;
}

let ready: Promise<NGPlusSurfaceLandmarkMask[]> | undefined;

async function readMasks(): Promise<NGPlusSurfaceLandmarkMask[]> {
  if (packed) return packed.map(({ bits, densityBits, ...rect }) => {
    const size = Math.ceil(rect.width * rect.height / 8);
    return { ...rect, bits: unpack(bits, size), densityBits: densityBits ? unpack(densityBits, size) : undefined };
  });
  const archive = await getDataZip('render');
  if (!archive) throw new Error('NG+ surface landmark archive unavailable');
  const read = async (name: string) => {
    const file = archive.file('data/biome_impl/' + name + '.png');
    if (!file) throw new Error('Missing NG+ surface landmark ' + name);
    return decodePngToRgba(await file.async('arraybuffer'));
  };
  return prepareLandmarks(read);
}

export function loadNGPlusSurfaceLandmarkMasks(): Promise<NGPlusSurfaceLandmarkMask[]> {
  return ready ??= readMasks().catch(error => { ready = undefined; throw error; });
}
