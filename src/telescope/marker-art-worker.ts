import { paintMarkerSprite, prepareMarkerSurface } from './marker-paint';

let sheet: ImageBitmap | OffscreenCanvas;
let lost = false;
let commands: Float64Array;
type MarkerPlan = { width: number; height: number; matrix: [number, number, number, number, number, number] };

function render({ width, height, matrix }: MarkerPlan) {
  const canvas = new OffscreenCanvas(width, height);
  // Accelerated Canvas can sample neighbouring atlas entries even with
  // smoothing disabled when a marker covers less than one device pixel.
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  context.setTransform(...matrix);
  context.imageSmoothingEnabled = false;
  const inverse = new DOMMatrix(matrix).inverse();
  const corners = [[0, 0], [width, 0], [0, height], [width, height]].map(([x, y]) => inverse.transformPoint({ x, y }));
  const left = Math.min(...corners.map(p => p.x)), right = Math.max(...corners.map(p => p.x));
  const top = Math.min(...corners.map(p => p.y)), bottom = Math.max(...corners.map(p => p.y));
  for (let i = 0; i < commands.length; i += 7) {
    const w = commands[i + 2], h = commands[i + 3], x = commands[i + 4], y = commands[i + 5];
    const rotated = !!commands[i + 6], pad = rotated ? Math.abs(w - h) / 2 : 0;
    if (x + w + pad < left || x - pad > right || y + h + pad < top || y - pad > bottom) continue;
    paintMarkerSprite(context, sheet, commands[i], commands[i + 1], w, h, x, y, w, h, rotated);
  }
  return canvas.transferToImageBitmap();
}

self.onmessage = ({ data }) => {
  try {
    if (data.commands) {
      if (data.sheet) {
        sheet = prepareMarkerSurface(data.sheet);
        lost = false;
        if ('getContext' in sheet) sheet.addEventListener('contextlost', () => { lost = true; }, { once: true });
      }
      if (!sheet) throw Error('Missing marker sheet');
      commands = data.commands;
      return;
    }
    if (lost || ('getContext' in sheet && sheet.getContext('2d')?.isContextLost?.()))
      throw Error('Marker surface lost');
    const image = render(data.view);
    const world = data.world && render(data.world);
    self.postMessage({ image, world }, { transfer: world ? [image, world] : [image] });
  } catch (error) { self.postMessage({ error: String(error) }); }
};
