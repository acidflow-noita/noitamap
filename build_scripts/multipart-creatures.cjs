// Assemble a single static, anchored frame per creature. The map, card,
// marker worker and offline baker all read this same lossless atlas.
const { PNG } = require('pngjs');
const { parseGameXml } = require('./game-xml.cjs');
const poses = require('../build_data/creature-poses.json');
const { roomPose, rooms } = require('./boss-rooms.cjs');

// Nearest-neighbour inverse mapping preserves the original pixel palette.
// Coordinates are relative to the body or head, never the surrounding canvas.
function compose(id, layers, room) {
  const placements = layers.map(({ part, x = 0, y = 0, angle = 0, scale = 1 }) => {
    const c = Math.cos(angle), s = Math.sin(angle);
    const xs = [], ys = [];
    for (const u of [-part.ox, part.width - part.ox]) {
      for (const v of [-part.oy, part.height - part.oy]) {
        xs.push(x + c * u * scale - s * v);
        ys.push(y + s * u * scale + c * v);
      }
    }
    return { part, x, y, c, s, scale, left: Math.floor(Math.min(...xs)), right: Math.ceil(Math.max(...xs)),
      top: Math.floor(Math.min(...ys)), bottom: Math.ceil(Math.max(...ys)) };
  });
  const left = Math.min(...placements.map(p => p.left)), top = Math.min(...placements.map(p => p.top));
  const width = Math.max(...placements.map(p => p.right)) - left;
  const height = Math.max(...placements.map(p => p.bottom)) - top;
  const data = Buffer.alloc(width * height * 4);
  for (const p of placements) {
    const { part: a, c, s } = p;
    for (let y = p.top; y < p.bottom; y++) for (let x = p.left; x < p.right; x++) {
      const dx = x + .5 - p.x, dy = y + .5 - p.y;
      const u = Math.floor((dx * c + dy * s) / p.scale + a.ox);
      const v = Math.floor(dy * c - dx * s + a.oy);
      if (u < 0 || v < 0 || u >= a.width || v >= a.height) continue;
      const from = (v * a.width + u) * 4, to = ((y - top) * width + x - left) * 4;
      const alpha = a.data[from + 3];
      if (!alpha) continue;
      if (room && a !== room.pedestal && room.hidden(x, y)) continue;
      const back = data[to + 3] * (1 - alpha / 255);
      for (let channel = 0; channel < 3; channel++)
        data[to + channel] = Math.round((a.data[from + channel] * alpha + data[to + channel] * back) / (alpha + back));
      data[to + 3] = Math.round(alpha + back);
    }
  }
  // One bit per 4x4 block lets the picker skip transparent gaps between
  // limbs without decoding the atlas or reading pixels from a GPU canvas.
  const columns = Math.ceil(width / 4);
  const mask = Buffer.alloc(Math.ceil(columns * Math.ceil(height / 4) / 8));
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (!data[(y * width + x) * 4 + 3]) continue;
    const bit = (y >> 2) * columns + (x >> 2);
    mask[bit >> 3] |= 1 << (bit & 7);
  }
  return { key: 'enemy:' + id, data, width, height, multipart: mask.toString('base64'),
    room: room && [room.dx, room.dy],
    xmlData: { offset_x: -left, offset_y: -top } };
}

async function multipartCreatures(zip) {
  const files = new Map(Object.entries(zip.files).map(([name, entry]) => [name.toLowerCase(), entry]));
  const nodes = new Map(), images = new Map();
  function file(name) {
    const entry = files.get(name.toLowerCase());
    if (!entry) throw new Error('Missing multipart sprite input: ' + name);
    return entry;
  }
  async function xml(path, root = 'Entity') {
    if (!nodes.has(path)) nodes.set(path, parseGameXml(await file(path).async('string'), root));
    return nodes.get(path);
  }
  const components = (node, type) => node.children.filter(c => c.name === type);
  const sprites = node => components(node, 'SpriteComponent').map(c => c.attrs)
    .filter(c => c.image_file && !c.image_file.includes('/ui_gfx/') && !c.image_file.includes('/particles/'));

  // Unanimated limb textures are often very wide. Read their complete PNG
  // instead of passing them through the standalone sprite crop heuristic.
  async function frame(component) {
    const path = component.image_file;
    const def = path.endsWith('.xml') ? await xml(path, 'Sprite') : null;
    const png = def?.attrs.filename ?? path;
    if (!images.has(png)) images.set(png, PNG.sync.read(await file(png).async('nodebuffer')));
    const source = images.get(png);
    const animations = def ? components(def, 'RectAnimation').map(c => c.attrs) : [];
    const anim = animations.find(a => a.name === def.attrs.default_animation)
      ?? animations.find(a => a.name === 'stand') ?? animations[0];
    const x = Number(anim?.pos_x ?? 0), y = Number(anim?.pos_y ?? 0);
    const width = Math.min(Number(anim?.frame_width ?? source.width), source.width - x);
    const height = Math.min(Number(anim?.frame_height ?? source.height), source.height - y);
    const data = Buffer.alloc(width * height * 4);
    for (let row = 0; row < height; row++) {
      const start = ((y + row) * source.width + x) * 4;
      source.data.copy(data, row * width * 4, start, start + width * 4);
    }
    return { width, height, data,
      ox: Number(def?.attrs.offset_x ?? component.offset_x ?? width / 2),
      oy: Number(def?.attrs.offset_y ?? component.offset_y ?? height / 2) };
  }
  const result = [];
  const entity = name => xml('data/entities/animals/' + name + '.xml');
  const read = async name => PNG.sync.read(await file(name).async('nodebuffer'));
  for (const id of [...Object.keys(rooms), ...Object.keys(poses)]) {
    const root = await entity((id.startsWith('lukki') ? 'lukki' : id) + '/' + id);
    const layers = [];
    let index = 0;
    const children = [];
    for (const child of components(root, 'Entity')) {
      const base = components(child, 'Base')[0];
      if (base?.attrs.file) children.push({ base, limb: await xml(base.attrs.file) });
    }
    const joints = children.flatMap(({ limb }) => components(limb, 'IKLimbComponent'));
    const room = rooms[id] && await roomPose(id, read, joints.length, Number(joints[0].attrs.length));
    const legs = room?.feet ?? poses[id];
    if (room?.pedestal) layers.push({ part: room.pedestal });
    // [kneeX, kneeY, footX, footY] in entity pixels. Lukki poses use in-game
    // joint samples. Bosses use a spread stance with the feet below the body.
    for (const { base, limb } of children) {
      if (components(limb, 'IKLimbComponent').length) {
        const [kx, ky, ex, ey] = legs[index++];
        const [upper, lower, joint] = await Promise.all(sprites(limb).map(frame));
        const segment = (part, x, y, dx, dy) => layers.push({ part, x, y,
          angle: Math.atan2(dy, dx), scale: (Math.hypot(dx, dy) + 1) / part.width });
        segment(upper, 0, 0, kx, ky);
        segment(lower, kx, ky, ex - kx, ey - ky);
        if (joint) layers.push({ part: joint, x: kx, y: ky });
      }
      const chain = components(limb, 'VerletPhysicsComponent')[0];
      if (!chain) continue;
      const transform = base.children.find(c => c.name === 'InheritTransformComponent')?.children[0]?.attrs;
      let x = Number(transform?.['position.x'] ?? 0), y = Number(transform?.['position.y'] ?? 0);
      const step = Number(chain.attrs.resting_distance);
      const parts = [];
      for (const link of components(limb, 'Base')) {
        const [sprite] = sprites(await xml(link.attrs.file));
        const part = await frame(sprite);
        const angle = Math.PI / 2 + .085 * Math.sin(parts.length * .7 + x * .25);
        parts.push({ part: { ...part, ox: Number(sprite.offset_x || 0), oy: Number(sprite.offset_y ?? part.height / 2) }, x, y, angle });
        x += Math.cos(angle) * step;
        y += Math.sin(angle) * step;
      }
      layers.push(...parts.reverse());
    }
    if (index !== legs.length) throw new Error('Limb count changed for ' + id);
    for (const component of sprites(root)) {
      if (component.additive !== '1') layers.push({ part: await frame(component) });
    }
    result.push(compose(id, layers, room));
  }

  for (const id of ['tank', 'tank_rocket', 'tank_super']) {
    const root = await entity(id);
    const [body] = sprites(components(root, 'Base')[0]);
    const gun = sprites(root).find(c => c._tags === 'gun');
    result.push(compose(id, [{ part: await frame(body) }, { part: await frame(gun),
      x: Number(gun['transform_offset.x'] ?? 0), y: Number(gun['transform_offset.y'] ?? 0) }]));
  }

  // Segment order, spacing and count come from the game. Keep the head on
  // the spawn and let the body trail behind it in a resting curve.
  for (const id of ['boss_dragon', 'worm', 'worm_big', 'worm_end', 'worm_skull', 'worm_tiny', 'meatmaggot', 'eel', 'maggot_tiny']) {
    const root = await entity(id === 'maggot_tiny' ? id + '/' + id : id);
    const path = root.children.find(c => c.attrs.part_distance);
    const distance = Number(path.attrs.part_distance);
    const frames = sprites(root);
    let x = 0, y = 0;
    const layers = [];
    for (let i = 0; i < frames.length; i++) {
      const part = await frame(frames[i]);
      const t = i / (frames.length - 1);
      const angle = id === 'boss_dragon' ? 1.22 * Math.sin(t * Math.PI * 1.14) : .28 * Math.sin(t * Math.PI * 2);
      if (i) { x += distance * Math.cos(angle); y += distance * Math.sin(angle); }
      layers.push({ part, x, y, angle });
    }
    result.push(compose(id, layers.reverse()));
  }
  return result;
}
module.exports = { multipartCreatures };
