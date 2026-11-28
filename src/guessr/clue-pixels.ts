import { cameraRect, intersection, planView, type Camera, type PreparedFrame } from './clue-camera';

/** The offline Daily opening and live socket renderer use identical native
 * coordinates, overlaps and alpha bytes. Only the resulting rectangle leaves the server. */
export async function cropCluePixels(
  frames: PreparedFrame[],
  camera: Camera,
  load: (
    frame: PreparedFrame,
  ) => Promise<{ width: number; height: number; data: Uint8Array | Uint8ClampedArray }>,
) {
  const rect = cameraRect(camera),
    pixels = new Uint8Array(rect.width * rect.height * 4);
  for (const frame of planView({ frames }, rect)) {
    const cut = intersection(frame, rect)!;
    const image = await load(frame);
    if (
      image.width !== frame.width ||
      image.height !== frame.height ||
      image.data.length !== image.width * image.height * 4
    )
      throw Error('Invalid prepared clue pixels.');
    for (let y = 0; y < cut.height; y++) {
      const from = ((cut.y - frame.y + y) * image.width + cut.x - frame.x) * 4;
      const to = ((cut.y - rect.y + y) * rect.width + cut.x - rect.x) * 4;
      pixels.set(image.data.subarray(from, from + cut.width * 4), to);
    }
  }
  return pixels;
}
