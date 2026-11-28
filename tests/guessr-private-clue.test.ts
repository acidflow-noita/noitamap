import { describe, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';
import { cameraRect, type Camera } from '../src/guessr/clue-camera';
import { ClueChannel } from '../src/guessr/clue-channel';
import {
  grantView,
  newGrants,
  openingCamera,
  packClueImage,
  type ClueViewRequest,
} from '../src/guessr/private-clue';
import { maximumScore } from '../src/guessr/rules';

function bytes(camera: Camera) {
  const { width, height } = cameraRect(camera);
  return deflateSync(Buffer.alloc(width * height * 4, 17 + camera.level));
}
describe('private clue navigation', () => {
  it('uses four socket messages for four new zooms and reads previously shown pixels locally', async () => {
    const sent: ClueViewRequest[] = [],
      clue = { roundId: crypto.randomUUID(), opening: bytes(openingCamera).toString('base64') };
    let saved = newGrants();
    const channel = new ClueChannel((message) => {
      sent.push(message);
      saved = grantView(saved, message.from, message.camera)!;
      queueMicrotask(
        () => void channel.receive(packClueImage(message.request, saved.progress, bytes(message.camera))),
      );
      return true;
    });
    let from = openingCamera;
    expect((await channel.read(clue, from, from)).pixels.length).toBe(27 * 12 * 4);
    for (let level = 1; level <= 4; level++) {
      const camera = { ...openingCamera, level };
      const view = await channel.read(clue, camera, from);
      expect(view.pixels[0]).toBe(17 + level);
      from = camera;
    }
    const revisited = await channel.read(clue, { ...openingCamera, level: 3 }, from);
    expect(maximumScore(revisited.progress)).toBe(2800);
    expect(sent).toHaveLength(4);
  });
  it('accepts one legal step from a previously seen view and preserves the paid allowance on retry', () => {
    let saved = newGrants();
    const wide = { ...openingCamera, level: 1 },
      east = { dx: 49, dy: 0, level: 1 };
    expect(grantView(saved, openingCamera, { ...openingCamera, level: 6 })).toBeNull();
    expect(grantView(saved, wide, east)).toBeNull();
    saved = grantView(saved, openingCamera, wide)!;
    saved = grantView(saved, wide, east)!;
    expect(maximumScore(saved.progress)).toBe(4500);
    const cursorWithExtraFields = { ...newGrants().progress, ...wide };
    expect(maximumScore(grantView(saved, cursorWithExtraFields, east)!.progress)).toBe(4500);
    expect(grantView(saved, wide, east)!.progress.travelSpent).toBe(100);
    expect(grantView(saved, east, openingCamera)!.progress.widest).toBe(1);
  });
});
