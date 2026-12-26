/*!
 * Adapted from noita-telescope-vm/js/gl/engine_resources.js.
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

import { MATERIAL_FLAT_ALPHA_BY_ID, MATERIAL_FLAT_RGB_BY_ID, MATERIAL_NAMES_BY_ID }
  from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { atlasEntryMean, type MaterialAtlas } from './terrain-material-atlas';

const tables = new WeakMap<MaterialAtlas, Uint16Array>();

/** One RGBA16UI texel per engine material id. The first channel packs
 * atlas entry and opacity. Keep this small table separate so scene samplers
 * can load it without the lattice, cave generators or terrain renderer. */
export function buildMatColorTable(atlas: MaterialAtlas) {
  let data = tables.get(atlas);
  if (!data) {
    data = new Uint16Array(512 * 4);
    for (let id = 0; id < MATERIAL_NAMES_BY_ID.length; id++) {
      const name = MATERIAL_NAMES_BY_ID[id], offset = id * 4;
      const entry = (name && atlas.entryByMaterial.get(name)) || 0;
      const color = entry ? atlasEntryMean(atlas, entry) :
        ((MATERIAL_FLAT_ALPHA_BY_ID[id] ?? 255) << 24) | (MATERIAL_FLAT_RGB_BY_ID[id] & 0xffffff);
      data[offset] = entry | ((color >>> 24) << 8);
      data[offset + 1] = (color >>> 16) & 255;
      data[offset + 2] = (color >>> 8) & 255;
      data[offset + 3] = color & 255;
    }
    tables.set(atlas, data);
  }
  // Upload fixtures and worker transfers may consume their buffers.
  return { width: 512, height: 1, data: data.slice() };
}
