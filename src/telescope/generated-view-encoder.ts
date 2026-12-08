self.onmessage = async ({ data: bitmap }: MessageEvent<ImageBitmap>) => {
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const presenter = canvas.getContext('bitmaprenderer');
    if (presenter) presenter.transferFromImageBitmap(bitmap);
    else canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
    self.postMessage(await canvas.convertToBlob({ type: 'image/png' }));
  } catch { self.postMessage(null); }
  finally { bitmap.close(); }
};
