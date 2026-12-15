import { getCachedSceneBitmapsBulk } from './tile-cache';
import { decodeSceneBitmap } from './scene-bitmap-storage';
import { prepareAssetJobs } from './background-idle';

self.onmessage = async ({ data }: MessageEvent<{ keys: string[]; budget: number }>) => {
  const images: [string, ImageBitmap][] = [];
  try {
    const entries = await getCachedSceneBitmapsBulk(data.keys);
    let remaining = data.budget;
    await prepareAssetJobs([...entries.values()], async ({ key, blob, width, height }) => {
      const size = width * height * 4;
      if (size > remaining) return;
      remaining -= size;
      try {
        const image = await decodeSceneBitmap({ blob, width, height });
        images.push([key, image]);
      } catch { remaining += size; }
    });
    self.postMessage({ images }, { transfer: images.map(([, image]) => image) });
  } catch {
    for (const [, image] of images) image.close();
    self.postMessage({ failed: true });
  }
};
