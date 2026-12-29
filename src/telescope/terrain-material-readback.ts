/*!
 * Adapted from noita-telescope-vm/js/gl/terrain_renderer.js.
 * MIT License
 *
 * Copyright (c) 2026 Lymm
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import type { LiquidMaterialRect } from './liquid-material-query';

type Draw = (rect: LiquidMaterialRect, x: number, y: number, index: number) => void;

/** Submit the complete query while the caller's vertical plane and liquid
 * uniforms are active. Only buffer copies cross an asynchronous boundary.
 * A separate pack buffer per request keeps concurrent planes independent. */
export function readTerrainMaterials(gl: WebGL2RenderingContext, rects: readonly LiquidMaterialRect[], draw: Draw,
  current: () => boolean, pending: Set<() => void>): Promise<Uint8Array[] | null> {
  const unavailable = () => Promise.resolve(null);
  if (!rects.length || !current()) return unavailable();
  const { w, h } = rects[0], count = rects.length;
  // Stack tiles vertically. Each strip is contiguous in both the framebuffer
  // and the pack buffer, so we only cross the GPU boundary once per strip.
  const rows = count <= 2 ? 1 : Math.min(count, 8);
  const width = Math.ceil(count / rows) * w, height = rows * h;
  const limit = gl.getParameter(gl.MAX_TEXTURE_SIZE), bytes = w * h * 4;
  if (w < 1 || h < 1 || width > limit || height > limit || rects.some(rect => rect.w !== w || rect.h !== h
    || ![rect.x0, rect.y0, rect.w, rect.h].every(Number.isSafeInteger))) return unavailable();

  const drawTarget = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING);
  const readTarget = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
  const priorBuffer = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING);
  const framebuffer = gl.createFramebuffer(), color = gl.createTexture(), pack = gl.createBuffer();
  let fence: WebGLSync | null = null;
  try {
    if (!framebuffer || !color || !pack) return unavailable();
    gl.bindTexture(gl.TEXTURE_2D, color);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return unavailable();
    for (let i = 0; i < count; i++) draw(rects[i], Math.floor(i / rows) * w, i % rows * h, i);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, count * bytes, gl.STREAM_READ);
    for (let i = 0; i < count; i += rows) {
      gl.readPixels(i / rows * w, 0, w, Math.min(rows, count - i) * h, gl.RGBA, gl.UNSIGNED_BYTE, i * bytes);
    }
    if (gl.getError() !== gl.NO_ERROR) return unavailable();
    fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!fence) return unavailable();
    gl.flush();
  } catch (error) {
    if (fence) gl.deleteSync(fence);
    fence = null;
    throw error;
  } finally {
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, priorBuffer);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawTarget);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readTarget);
    gl.deleteFramebuffer(framebuffer);
    gl.deleteTexture(color);
    if (!fence) gl.deleteBuffer(pack);
  }

  const sync = fence;
  return new Promise(resolve => {
    const start = performance.now(), out: Uint8Array[] = [];
    let timer: ReturnType<typeof setTimeout>;
    const finish = (result: Uint8Array[] | null) => {
      if (!pending.delete(cancel)) return;
      clearTimeout(timer);
      if (!gl.isContextLost()) {
        gl.deleteSync(sync);
        gl.deleteBuffer(pack);
      }
      resolve(result);
    };
    const cancel = () => finish(null);
    const poll = () => {
      if (!current() || gl.isContextLost() || performance.now() - start > 30000) return cancel();
      try {
        const state = gl.clientWaitSync(sync, 0, 0);
        if (state === gl.TIMEOUT_EXPIRED) {
          timer = setTimeout(poll, 3);
          return;
        }
        if (state !== gl.ALREADY_SIGNALED && state !== gl.CONDITION_SATISFIED) return cancel();
        const previous = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
        try {
          while (out.length < count) {
            const n = Math.min(rows, count - out.length);
            const strip = new Uint8Array(n * bytes);
            gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, out.length * bytes, strip);
            for (let i = 0; i < n; i++) out.push(strip.subarray(i * bytes, (i + 1) * bytes));
          }
        } finally {
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, previous);
        }
        if (gl.getError() !== gl.NO_ERROR || !current()) return cancel();
        finish(out);
      } catch { cancel(); }
    };
    pending.add(cancel);
    timer = setTimeout(poll, 2);
  });
}
