import { paintMarkerSprite } from './marker-paint';

let sheet: ImageBitmap;
let commands: Float64Array;
type MarkerPlan = { width: number; height: number; matrix: [number, number, number, number, number, number] };

function render({ width, height, matrix }: MarkerPlan) {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d')!;
  context.setTransform(...matrix);
  context.imageSmoothingEnabled = false;
  for (let i = 0; i < commands.length; i += 7) {
    const w = commands[i + 2], h = commands[i + 3];
    paintMarkerSprite(context, sheet, commands[i], commands[i + 1], w, h,
      commands[i + 4], commands[i + 5], w, h, !!commands[i + 6]);
  }
  return canvas.transferToImageBitmap();
}

self.onmessage = ({ data }) => {
  try {
    if (data.sheet) { sheet = data.sheet; commands = data.commands; return; }
    const image = render(data.view);
    const world = data.world && render(data.world);
    self.postMessage({ image, world }, { transfer: world ? [image, world] : [image] });
  } catch (error) { self.postMessage({ error: String(error) }); }
};
