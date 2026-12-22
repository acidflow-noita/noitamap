const { PNG } = require('pngjs');
const { parseGameXml } = require('./game-xml.cjs');

// The mouth and the 20px material stencil have independent anchors. Copy
// the actual directional mouth and retain the stencil for the marker worker.
async function trapFrames(zip) {
  const xml = async (file, name) => parseGameXml(await zip.file(file).async('string'), name);
  const png = async file => PNG.sync.read(await zip.file(file).async('nodebuffer'));
  const out = [];
  for (const type of ['arrow','spit','fire','thunder']) for (const side of ['left','right']) {
    const name = type + 'trap_' + side;
    const root = await xml('data/entities/buildings/' + name + '.xml', 'Entity');
    const nodes = side === 'left' ? root.children : root.children.find(c => c.name === 'Base').children;
    const scene = nodes.find(c => c.name === 'PixelSceneComponent').attrs;
    const sprite = await xml(nodes.find(c => c.name === 'SpriteComponent').attrs.image_file, 'Sprite');
    const face = await png(sprite.attrs.filename), mask = await png(scene.pixel_scene);
    const ox = -Number(scene.offset_x), oy = -Number(scene.offset_y);
    if (mask.width !== 20 || mask.height !== 20) throw Error('Review trap size: ' + name);
    const data = Buffer.alloc(1600), wall = Buffer.alloc(50), occupied = Buffer.alloc(4);
    let accent = -1;
    for (let y = 0; y < 20; y++) for (let x = 0; x < 20; x++) {
      const i = y * 20 + x;
      const u = x - ox + Number(sprite.attrs.offset_x), v = y - oy + Number(sprite.attrs.offset_y);
      if (u >= 0 && v >= 0 && u < face.width && v < face.height) {
        const src = (u + v * face.width) * 4;
        face.data.copy(data, i * 4, src, src + 4);
      }
      if (mask.data[i * 4 + 3]) {
        wall[i >> 3] |= 1 << (i & 7);
        if (mask.data.readUInt32BE(i * 4) === 0x585035ff) accent = i;
        else if (mask.data.readUInt32BE(i * 4) !== 0xffffffff) throw Error('Review trap ink: ' + name);
      }
      if (data[i * 4 + 3] || mask.data[i * 4 + 3]) {
        const k = (y >> 2) * 5 + (x >> 2);
        occupied[k >> 3] |= 1 << (k & 7);
      }
    }
    out.push({ key: 'enemy:' + name, data, width: 20, height: 20, xmlData: { offset_x: ox, offset_y: oy },
      multipart: occupied.toString('base64'), multipartVersion: 5, trap: [wall.toString('base64'), accent] });
  }
  const { MATERIAL_NAMES_BY_ID: names, MATERIAL_FLAT_RGB_BY_ID: rgb, MATERIAL_FLAT_ALPHA_BY_ID: alpha } =
    await import('../lib/noita-telescope-vm/js/engine_resolve/engine_data.js');
  const materials = require('../lib/noita-telescope-vm/data/material_data.json');
  // Include only the materials used by the trap biomes. The marker worker
  // can then sample the same absolute phase without loading a second atlas.
  for (const id of [5,37,38,116,127,135,137,139,140,178,403,405,416,441,465,512]) {
    const file = materials.find(m => m.name === names[id])?.texture;
    const color = id === 512 ? 0x585035 : rgb[id];
    let image;
    if (file) image = await png('data/materials_gfx/' + file);
    else {
      const data = Buffer.alloc(1600);
      for (let i = 0; i < 1600; i += 4) data.writeUInt32BE(((color << 8) | (alpha[id] ?? 255)) >>> 0, i);
      image = { data, width: 20, height: 20 };
    }
    out.push({ key: 'mount:' + id, data: image.data, width: image.width, height: image.height });
  }
  return out;
}
module.exports = { trapFrames };
