const path = require('node:path');
const { PNG } = require('pngjs');
const { parseGameXml } = require('./game-xml.cjs');

const ENTITIES = [
  'props/physics_sun_rock', 'props/physics_darksun_rock',
  'items/pickup/goldnugget', 'items/pickup/goldnugget_10', 'items/pickup/goldnugget_50',
  'items/pickup/goldnugget_200', 'items/pickup/goldnugget_1000',
];

function materialGraphics(materials, name) {
  const lineage = new Set();
  const graphics = {};
  while (name) {
    const material = materials.get(name);
    if (!material || lineage.has(name)) throw new Error(`Invalid physics material inheritance at ${name}`);
    lineage.add(name);
    // Child Graphics can override just color while inheriting normal_mapped.
    const own = material.children.find(node => node.name === 'Graphics');
    for (const [key, value] of Object.entries(own?.attrs ?? {})) graphics[key] ??= value;
    name = material.attrs._parent;
  }
  return graphics;
}

function shadePhysicsShape(image, color) {
  const data = Buffer.from(image.data);
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue;
    // The Regular capture's two scale stones give the same lighting curve.
    // RG encodes a 2D surface normal. For an upright body the light is above
    // it. Back-facing pixels retain 30% of Graphics.color, with no glow added.
    const nx = data[i] - 127.5;
    const ny = data[i + 1] - 127.5;
    const light = 0.3 + 0.7 * Math.max(0, -ny / Math.hypot(nx, ny));
    for (let c = 0; c < 3; c++) data[i + c] = Math.floor(color[c] * light);
  }
  return { data, width: image.width, height: image.height };
}

async function buildPhysicsMaterialSprites(zip) {
  const read = (file, type) => {
    const entry = zip.file(file);
    if (!entry) throw new Error(`Missing physics sprite source: ${file}`);
    return entry.async(type);
  };
  const definitions = parseGameXml(await read('data/materials.xml', 'string'), 'Materials');
  const materials = new Map(definitions.children.filter(node => node.name === 'CellData' || node.name === 'CellDataChild')
    .map(node => [node.attrs.name, node]));
  return Promise.all(ENTITIES.map(async entity => {
    const tree = parseGameXml(await read(`data/entities/${entity}.xml`, 'string'), 'Entity');
    const shape = tree.children.find(node => node.name === 'PhysicsImageShapeComponent')?.attrs;
    if (!shape?.image_file || !shape.material) throw new Error(`Missing physics image shape for ${entity}`);
    const graphics = materialGraphics(materials, shape.material);
    if (graphics.normal_mapped !== '1' || !/^[\da-f]{8}$/i.test(graphics.color)) {
      throw new Error(`Expected a normal-mapped Graphics color for ${entity} (${shape.material})`);
    }
    const color = Buffer.from(graphics.color.slice(2), 'hex'); // Game XML uses AARRGGBB.
    const image = PNG.sync.read(await read(shape.image_file, 'nodebuffer'));
    return { key: `enemy:${path.posix.basename(entity)}`, ...shadePhysicsShape(image, color) };
  }));
}

module.exports = { buildPhysicsMaterialSprites };
