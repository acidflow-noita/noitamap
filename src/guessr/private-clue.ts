import {
  cameraRect,
  clampCamera,
  moveCamera,
  supportedCamera,
  type Camera,
  type ClueSource,
} from './clue-camera.ts';
import { changeClue, newClueProgress, type ClueProgress } from './rules.ts';

export const openingCamera: Camera = { dx: 0, dy: 0, level: 0 };
export const cameraKey = (c: Camera) => [c.dx, c.dy, c.level].join(',');
export const sameCamera = (a: Camera, b: Camera) => a.dx === b.dx && a.dy === b.dy && a.level === b.level;
export const validCamera = (v: Camera | null | undefined): v is Camera => !!v && supportedCamera({}, v);
export type ProtectedView = NonNullable<ClueSource['privateView']>;
export interface GrantedView {
  pixels: Uint8ClampedArray<ArrayBuffer>;
  progress: ClueProgress;
}
export type ReadClueView = (clue: ProtectedView, camera: Camera, from: Camera) => Promise<GrantedView>;
export interface ClueViewRequest {
  type: 'clue-view';
  request: string;
  roundId: string;
  from: Camera;
  camera: Camera;
}

export interface ClueGrants {
  progress: ClueProgress;
  recent: string[];
}
export function newGrants(): ClueGrants {
  return { progress: newClueProgress(), recent: [] };
}
/** A cached view can be revisited locally. A new reveal must start from a view
 * already granted to this player in this round and follow a real camera control. */
export function grantView(saved: ClueGrants, from: Camera, to: Camera): ClueGrants | null {
  if (!validCamera(from) || !validCamera(to)) return null;
  const known = (c: Camera) => sameCamera(c, openingCamera) || saved.recent.includes(cameraKey(c));
  if (!known(from)) return null;
  if (!known(to)) {
    const next =
      from.level === to.level
        ? [
            [-1, 0],
            [1, 0],
            [0, -1],
            [0, 1],
          ].some(([x, y]) => sameCamera(moveCamera({}, from, x, y), to)) ||
          (to.dx === 0 && to.dy === 0)
        : Math.abs(from.level - to.level) === 1 &&
          sameCamera(clampCamera({}, { ...from, level: to.level }), to);
    if (!next) return null;
  }
  const progress = {
    ...saved.progress,
    dx: from.dx,
    dy: from.dy,
    level: from.level,
    visited: [...saved.progress.visited],
  };
  if (!known(to)) changeClue({ frames: [] }, progress, to.dx, to.dy, to.level);
  else {
    progress.dx = to.dx;
    progress.dy = to.dy;
    progress.level = to.level;
  }
  const key = cameraKey(to);
  return { progress, recent: [...saved.recent.filter((previous) => previous !== key).slice(-63), key] };
}

export function encodeOpening(ordinal: number, view: ProtectedView): string {
  return ['crop1', ordinal + 1, view.roundId, view.opening].join('.');
}
export function decodeOpening(value: string): { round: number; view: ProtectedView } | null {
  const m = /^crop1\.(10|[1-9])\.([0-9a-f-]{36})\.([A-Za-z0-9+/]{1,1800}={0,2})$/.exec(value);
  return m ? { round: Number(m[1]), view: { roundId: m[2], opening: m[3] } } : null;
}

/** A length-prefixed JSON receipt and deflated RGBA data share one socket reply. */
export function packClueImage(request: string, progress: ClueProgress, compressed: Uint8Array): ArrayBuffer {
  const header = new TextEncoder().encode(JSON.stringify({ request, progress }));
  const data = new Uint8Array(4 + header.length + compressed.length);
  new DataView(data.buffer).setUint32(0, header.length);
  data.set(header, 4);
  data.set(compressed, 4 + header.length);
  return data.buffer;
}
export function unpackClueImage(data: ArrayBuffer) {
  if (data.byteLength < 8 || data.byteLength > 6 * 1024 * 1024) throw Error('Invalid clue image.');
  const length = new DataView(data).getUint32(0);
  if (length > 16384 || 4 + length >= data.byteLength) throw Error('Invalid clue image.');
  const { request, progress }: { request: string; progress: ClueProgress } = JSON.parse(
    new TextDecoder().decode(new Uint8Array(data, 4, length)),
  );
  if (
    typeof request !== 'string' ||
    !validCamera(progress) ||
    !Array.isArray(progress.visited) ||
    progress.visited.length > 512 ||
    !Number.isInteger(progress.widest) ||
    progress.widest < progress.level ||
    progress.widest > 6 ||
    !Number.isInteger(progress.travelSpent) ||
    progress.travelSpent < 0 ||
    progress.travelSpent > 5000
  )
    throw Error('Invalid clue receipt.');
  return { request, progress: progress as ClueProgress, compressed: new Uint8Array(data, 4 + length) };
}
export async function decodeCluePixels(camera: Camera, bytes: Uint8Array<ArrayBuffer>) {
  const { width, height } = cameraRect(camera);
  const pixels = new Uint8ClampedArray(width * height * 4);
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  let offset = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value.length > pixels.length - offset) {
      await reader.cancel();
      throw Error('Invalid clue image dimensions.');
    }
    pixels.set(value, offset);
    offset += value.length;
  }
  if (offset !== pixels.length) throw Error('Incomplete clue image.');
  return pixels;
}
