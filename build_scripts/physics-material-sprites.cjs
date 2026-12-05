const path = require('node:path');
const { PNG } = require('pngjs');
const { parseGameXml, createComponentResolver } = require('./game-xml.cjs');

const REWARDS = 'data/entities/animals/boss_centipede/rewards/';
const PICKUPS = /^data\/entities\/items\/pickup\/(?:goldnugget(?:_[^/]+)?|bloodmoney_[^/]+)\.xml$/;
const STONES = [
  'props/physics_sun_rock', 'props/physics_darksun_rock',
  // These entities reuse nugget shapes with their own materials.
  'items/pickup/sun/sunseed', 'items/pickup/sun/sunstone', 'items/pickup/wandstone',
].map(id => `data/entities/${id}.xml`);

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

/** Pack full-resolution source images and draw each entity with its own material.
 * The returned aliases are applied in order after the sheet has been packed. */
async function appendPhysicsMaterialSprites(zip, sprites, getAtlasKey) {
  const { shadePhysicsShape } = await import('../src/telescope/physics-shape.js');
  const read = (file, type) => {
    const entry = zip.file(file);
    if (!entry) throw new Error(`Missing physics sprite source: ${file}`);
    return entry.async(type);
  };
  const definitions = parseGameXml(await read('data/materials.xml', 'string'), 'Materials');
  const materials = new Map(definitions.children.filter(node => node.name === 'CellData' || node.name === 'CellDataChild')
    .map(node => [node.attrs.name, node]));
  const goldEntities = Object.keys(zip.files).filter(file => PICKUPS.test(file)
    || (file.startsWith(REWARDS) && file.endsWith('.xml') && !file.slice(REWARDS.length).includes('/'))).sort();
  const entities = [...STONES, ...goldEntities];
  const trees = new Map();
  const dependencies = new Set(entities);
  for (const file of dependencies) {
    const tree = parseGameXml(await read(file, 'string'), 'Entity');
    trees.set(file, tree);
    for (const node of tree.children) {
      if (node.name === 'Base' && node.attrs.file) dependencies.add(node.attrs.file);
    }
  }
  const components = createComponentResolver(trees, new Set(['PhysicsImageShapeComponent']));
  const packed = new Map(sprites.map(sprite => [sprite.key, sprite]));
  const images = new Map();
  const aliases = [];
  for (const file of entities) {
    const shapes = components(file);
    if (shapes.length !== 1 || !shapes[0].image_file || !shapes[0].material) {
      throw new Error(`Expected one physics image and material for ${file}`);
    }
    const { image_file: imageFile, material } = shapes[0];
    const source = `physics-source:${imageFile.slice('data/'.length, -4)}`;
    const fileKey = getAtlasKey(imageFile, false);
    let image = images.get(imageFile);
    if (!image) {
      image = PNG.sync.read(await read(imageFile, 'nodebuffer'));
      images.set(imageFile, image);
      // The general scan may have skipped or cropped a wide reward. Only
      // share a rectangle if all original RGBA bytes are already present.
      const existing = packed.get(fileKey);
      if (existing?.width === image.width && existing.height === image.height
        && image.data.every((byte, i) => byte === existing.data[i])) {
        aliases.push({ from: fileKey, to: source });
      } else {
        sprites.push({ key: source, data: image.data, width: image.width, height: image.height });
      }
    }

    const id = path.posix.basename(file, '.xml');
    const key = `enemy:${id}`;
    const graphics = materialGraphics(materials, material);
    const normalMapped = graphics.normal_mapped === '1';
    const physics = { source, material, normalMapped };
    if (normalMapped) {
      if (!/^[\da-f]{8}$/i.test(graphics.color)) throw new Error(`Missing Graphics color for ${material}`);
      const color = Buffer.from(graphics.color.slice(2), 'hex'); // AARRGGBB
      sprites.push({ key, ...shadePhysicsShape(image, color), physics });
    } else {
      aliases.push({ from: source, to: key, physics });
    }
    if (PICKUPS.test(file) || file.startsWith(REWARDS)) {
      aliases.push({ from: key, to: `item:${id}` });
      // Public filename aliases for nugget and idol artwork use the gold
      // entity. The statue PNG is also a pickup, but its artist-painted
      // appearance comes from the ending reward entity.
      if ((id.startsWith('goldnugget') && imageFile.startsWith('data/items_gfx/')) || file.startsWith(REWARDS)) {
        aliases.push({ from: key, to: fileKey });
      }
    }
  }
  return aliases;
}

module.exports = { appendPhysicsMaterialSprites };
