// Assemble a single static, anchored frame per creature. The map, card,
// marker worker and offline baker all read this same lossless atlas.
const { PNG } = require('pngjs');
const { parseGameXml } = require('./game-xml.cjs');
const poses = require('../build_data/creature-poses.json');
const { roomPose, rooms } = require('./boss-rooms.cjs');

// monk_hand_move.lua. Each of the three emitters starts at the previous
// one's position. Noita's vec_lerp gives its first argument the weight.
function monkArmEmitters(rng, seed, frame, hand, side, bodyX, bodyY, x, y) {
  const phase = Math.fround(rng.ProceduralRandom(seed, hand, 0)) * 2 - 1;
  const time = frame + phase * 10000;
  const points = [];
  for (let i = 1; i <= 3; i++) {
    const p = rng.ProceduralRandom(seed, time, hand + i);
    const amount = 1 - Math.abs(p * 2 - 1);
    const dx = Math.sin((bodyX + x + time) * .03) * 8 * amount;
    const dy = Math.sin((bodyY + y + time) * .05734 + 40) * 4 * amount;
    x = side * 4 * p + x * (1 - p) + dx;
    y = -10 * p + y * (1 - p) + dy;
    points.push([x, y]);
  }
  return points;
}

// Nearest-neighbour inverse mapping preserves the original pixel palette.
// Coordinates are relative to the body or head, never the surrounding canvas.
function compose(id, layers, room, radius = 0) {
  const placements = layers.map(({ part, x = 0, y = 0, angle = 0, scale = 1 }) => {
    // Keep vertical links exact. A residual cosine at 90 degrees can
    // floor an edge texel to -1 and leave holes between adjacent links.
    const c = angle === Math.PI / 2 ? 0 : Math.cos(angle), s = Math.sin(angle);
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
  const left = Math.min(...placements.map(p => p.left), radius ? -radius : Infinity);
  const top = Math.min(...placements.map(p => p.top), radius ? -radius : Infinity);
  const width = Math.max(...placements.map(p => p.right), radius || -Infinity) - left;
  const height = Math.max(...placements.map(p => p.bottom), radius || -Infinity) - top;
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
  return maskedFrame(id, data, width, height, -left, -top, room);
}

function maskedFrame(id, data, width, height, ox, oy, room) {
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
    xmlData: { offset_x: ox, offset_y: oy } };
}

function legFrame(id, pieces) {
  const { width, height, data, xmlData } = compose(id, pieces);
  let left = width, right = 0, top = height, bottom = 0;
  for (let i = 0; i < width * height; i++) if (data[i * 4 + 3]) {
    const x = i % width, y = Math.floor(i / width);
    left = Math.min(left, x); top = Math.min(top, y);
    right = Math.max(right, x + 1); bottom = Math.max(bottom, y + 1);
  }
  const w = right - left, h = bottom - top;
  const cropped = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    const start = ((top + y) * width + left) * 4;
    data.copy(cropped, y * w * 4, start, start + w * 4);
  }
  return maskedFrame(id, cropped, w, h, xmlData.offset_x - left, xmlData.offset_y - top);
}

async function multipartCreatures(zip) {
  const { directions, extensions, legShape } = await import('../src/telescope/lukki-shape.js');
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
  const variants = [];
  function addLeg(layers, [upper, lower, joint], [kx, ky, ex, ey], contact = false) {
    const segment = (part, x, y, dx, dy, overlap = 1) => layers.push({ part, x, y,
      angle: Math.atan2(dy, dx), scale: (Math.hypot(dx, dy) + overlap) / part.width });
    segment(upper, 0, 0, kx, ky);
    segment(lower, kx, ky, ex - kx, ey - ky, contact ? 0 : 1);
    if (joint) layers.push({ part: joint, x: kx, y: ky });
  }
  const entity = name => xml('data/entities/animals/' + name + '.xml');
  // Relative link endpoints sampled from a hovering Turso and Pikkuturso
  // in the game (frame 84). Only the purple tendrils curl at rest. The
  // attack projectile is separate and does not belong on a spawn marker.
  const curls = {
    tentacler: [
      [[-4,0],[-3,2],[-4,4],[-4,5],[-3,6],[-2,7],[-1,9],[1,10]],
      [[4,3],[3,5],[3,6],[4,8],[4,9],[3,11],[2,12],[0,14]],
      [[0,1],[1,3],[0,5],[-1,6],[-2,8],[-3,10]],
    ],
    tentacler_small: [[[0,-6],[1,-4],[0,-3],[-1,-1],[-2,1],[-3,3]]],
  };
  // Preserve native link order, attachment and rest spacing. Keep
  // repeated roots (two Pit Boss tentacles share the same attachment).
  async function hangingParts(root, paths) {
    const layers = [];
    let count = 0;
    for (const child of components(root, 'Entity')) {
      const base = components(child, 'Base')[0];
      if (!base?.attrs.file) continue;
      const limb = await xml(base.attrs.file);
      const chain = components(limb, 'VerletPhysicsComponent')[0];
      if (!chain) continue;
      const anchor = components(base, 'InheritTransformComponent')[0]?.children[0]?.attrs;
      let x = Number(anchor?.['position.x'] ?? 0);
      let y = Number(anchor?.['position.y'] ?? 0);
      const links = components(limb, 'Base');
      if (links.length + 1 !== Number(chain.attrs.num_points)) throw Error('Incomplete chain ' + base.attrs.file);
      const path = paths?.[count];
      count++;
      if (paths && path?.length !== links.length) throw Error('Missing tentacle pose ' + base.attrs.file);
      for (const [i, link] of links.entries()) {
        const [sprite] = sprites(await xml(link.attrs.file));
        const part = await frame(sprite);
        part.ox = Number(sprite.offset_x ?? 0);
        part.oy = Number(sprite.offset_y ?? part.height / 2);
        if (path) {
          const [u, v] = path[i];
          layers.push({ part, x, y, angle: Math.atan2(v - y, u - x),
            scale: (Math.hypot(u - x, v - y) + 1) / part.width });
          x = u; y = v;
        } else {
          layers.push({ part, x, y, angle: Math.PI / 2 });
          y += Number(chain.attrs.resting_distance);
        }
      }
    }
    return layers.reverse();
  }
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
        const frames = await Promise.all(sprites(limb).map(frame));
        if (!room && !index) {
          const length = Number(joints[0].attrs.length);
          for (let slot = 0; slot < directions; slot++) for (const [tier, reach] of extensions.entries()) {
            const pieces = [];
            addLeg(pieces, frames, legShape(slot, reach, length), true);
            variants.push(legFrame(id + '/' + (slot * extensions.length + tier), pieces));
          }
        }
        addLeg(layers, frames, legs[index++]);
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
    const body = layers.length;
    for (const component of sprites(root)) {
      if (component.additive !== '1') layers.push({ part: await frame(component) });
    }
    if (room) result.push(compose(id, layers, room));
    else {
      const length = Number(joints[0].attrs.length);
      // A single broad-phase rectangle covers every variant. Selecting a
      // different leg never requires rebuilding the spatial index.
      const entry = compose(id, layers, null, length + 3);
      const walkers = children.filter(({ limb }) => components(limb, 'IKLimbWalkerComponent').length).length;
      const eater = components(root, 'CellEaterComponent')[0]?.attrs;
      const clearance = Number(eater?.eat_probability) === 100 ? Number(eater.radius) : 0;
      entry.lukki = [length, index, walkers, clearance];
      result.push(entry);
      variants.push(compose(id + '/body', layers.slice(body)));
    }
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
  // Lift a hovering creature by the extra painted length. Transparent
  // padding does not count. Keep the spawn point and shared link intact.
  function alignFeet(pose, body, limit = Infinity) {
    const runs = [body.ox, body.oy];
    for (let y = 0; y < body.height; y++) {
      const ink = x => body.data[4 * (y * body.width + x) + 3];
      for (let x = 0; x < body.width;) {
        if (!ink(x)) { x++; continue; }
        const start = x++;
        while (x < body.width && ink(x)) x++;
        runs.push(start, y, x - start);
      }
    }
    // Preserve the original foot line unless even the old body
    // extended below its perch. Low ceilings limit how high it can go.
    const last = Math.min(limit, runs.at(-2) - body.oy);
    for (let i = pose.width * pose.height - 1; i >= 0; i--) {
      if (!pose.data[i * 4 + 3]) continue;
      const oy = Math.floor(i / pose.width) - last;
      if (oy > pose.xmlData.offset_y) {
        pose.xmlData.offset_y = oy;
        // Old Daily tiles contain the original body. Erase only its
        // painted pixels before drawing the lifted version.
        pose.priorBody = Buffer.from(runs).toString('base64');
      }
      break;
    }
  }
  // Append new poses after the existing sheet to preserve stable crops.
  for (const path of [
    'boss_pit/boss_pit', 'parallel/tentacles/parallel_tentacles',
    'tentacler', 'tentacler_small', 'acidshooter', 'acidshooter_weak',
    'giantshooter', 'giantshooter_weak', 'lasershooter', 'slimeshooter',
    'slimeshooter_weak', 'slimeshooter_nontoxic', 'boss_limbs/slimeshooter_boss_limbs',
    'special/minipit', 'boss_centipede/boss_centipede_minion',
  ]) {
    const root = await entity(path);
    const id = path.split('/').pop();
    const layers = await hangingParts(root, curls[id]);
    if (!layers.length) throw Error('No tentacles for ' + id);
    // Each variant supplies its own children. Only the body sprite can
    // be inherited. The nontoxic slime uses the ordinary slime artwork.
    const base = components(root, 'Base')[0];
    const sprite = (base && sprites(base)[0]) ?? sprites(root).find(s => s.additive !== '1')
      ?? sprites(components(await xml(base.attrs.file), 'Base')[0])[0];
    const body = await frame(sprite);
    if (id === 'boss_centipede_minion') {
      const shell = components(root, 'PhysicsImageShapeComponent')[0].attrs;
      layers.push({ part: await frame(shell), x: 0, y: 0 });
    }
    // Odd frame sizes have half-pixel hotspots. Draw on the native pixel
    // grid and retain that hotspot when the result is anchored on the map.
    const dx = body.ox % 1, dy = body.oy % 1;
    layers.push({ part: body, x: 0, y: 0 });
    for (const layer of layers) { layer.x += dx; layer.y += dy; }
    const pose = compose(id, layers);
    pose.xmlData.offset_x += dx;
    pose.xmlData.offset_y += dy;
    pose.multipartVersion = id === 'boss_pit' || id === 'parallel_tentacles' ? 2 : 3;
    if (id.startsWith('tentacler') || id.includes('shooter'))
      alignFeet(pose, body, id === 'lasershooter' ? 0 : Infinity);
    variants.push(pose);
  }
  // Keep the body's existing anchor. These attachments are stationary
  // frames of independent entities, with no marker or click box of their own.
  for (const path of ['monk', 'wraith', 'wraith_glowing', 'wraith_storm', 'shaman',
    'darkghost', 'boss_ghost/boss_ghost', 'boss_ghost/boss_ghost_polyp']) {
    const root = await entity(path), id = path.split('/').pop();
    const layers = await hangingParts(root);
    const direct = sprites(root);
    const base = components(root, 'Base')[0];
    const body = (base && sprites(base)[0]) ?? direct[0];
    if (!body) throw Error('No body for ' + id);
    const original = await frame(body);
    layers.push({ part: original });
    if (id === 'monk') {
      // monk_hand_move.lua starts each floating hand 15 px to one side
      // and 20 px above the body. Keep the idle position without the bob.
      const arms = components(root, 'Entity').flatMap(child => components(child, 'Base'))
        .filter(c => c.attrs.file === 'data/entities/misc/monk_arm.xml');
      if (arms.length !== 2) throw Error('Munkki hand count changed');
      // Freeze one grounded reference phase for the entire atlas. Mirror
      // the curve, with a separate particle lifetime on each side.
      const { NollaPrng } = await import('../lib/noita-telescope-vm/js/nolla_prng.js');
      const rng = new NollaPrng(0);
      const fx = components(await xml('data/entities/misc/monk_arm_fx.xml'), 'ParticleEmitterComponent')[0].attrs;
      const min = Number(fx.lifetime_min), max = Number(fx.lifetime_max);
      const seed = 491315506, sampleFrame = 184, handId = 547;
      for (const side of [-1, 1]) {
        const trail = new Map();
        for (let age = 0; age < max * 60; age++) {
          const points = monkArmEmitters(rng, seed, sampleFrame - age, handId, 1, -2559.5, 9193, 15, -20);
          for (const [i, [u, v]] of points.entries()) {
            const emitter = (side > 0 ? 548 : 552) + i;
            const lifetime = min + (max - min) * rng.ProceduralRandom(seed, sampleFrame - age, emitter);
            if (age / 60 >= lifetime) continue;
            const x = side * Math.round(u) - (side < 0 ? 1 : 0), y = Math.round(v);
            const key = x + y * 64;
            const existing = trail.get(key);
            if (existing) { existing.bright = true; continue; }
            // Preserve the gaps visible in the game at one pixel per
            // particle. A stationary wrist otherwise leaves a solid line.
            if ([key-1, key+1, key-64, key+64].some(k => trail.has(k))) continue;
            trail.set(key, { x, y, bright: false });
          }
        }
        for (const { x, y, bright } of trail.values()) {
          // The material is additive in Noita. Store its single-spark
          // green from the capture and the brighter overlapping sparks.
          const data = Buffer.from(bright ? [0x96,0xff,0x46,255] : [0x70,0xb2,0x3e,255]);
          layers.push({ part: { width: 1, height: 1, ox: 0, oy: 0, data }, x, y });
        }
      }
      for (const arm of arms) {
        const hand = await frame(sprites(await xml(arm.attrs.file))[0]);
        const left = components(arm, 'SpriteComponent')[0]?.attrs.special_scale_x === '-1';
        if (left) {
          const pixels = Buffer.alloc(hand.data.length);
          for (let y = 0; y < hand.height; y++) for (let x = 0; x < hand.width; x++) {
            const src = (y * hand.width + x) * 4;
            hand.data.copy(pixels, (y * hand.width + hand.width - 1 - x) * 4, src, src + 4);
          }
          hand.data = pixels;
          hand.ox = hand.width - hand.ox;
        }
        layers.push({ part: hand, x: left ? -15 : 15, y: -20 });
      }
    } else if (id === 'shaman') {
      const anchor = components(root, 'HotspotComponent').find(c => c.attrs.sprite_hotspot_name === 'hand').attrs;
      const lantern = components(root, 'Entity').flatMap(sprites).find(s => s.image_file.endsWith('/shaman_lantern.png'));
      layers.push({ part: await frame(lantern), x: Number(anchor['offset.x']), y: Number(anchor['offset.y']) });
    } else {
      // Separate skull, arm or eye sprites draw above the body.
      for (const component of direct) {
        if (component !== body) layers.push({ part: await frame(component) });
      }
      if (id === 'boss_ghost') {
        const pupil = components(root, 'Entity').flatMap(sprites).find(s => s.image_file.endsWith('/pupil.xml'));
        layers.push({ part: await frame(pupil) });
      }
    }
    const pose = compose(id, layers);
    pose.multipartVersion = 4;
    // The glowing and storm variants spawn with the anchor inside the
    // ledge. Their collision box starts six pixels above that anchor.
    if (id.startsWith('wraith')) {
      const top = Number(components(base, 'CharacterDataComponent')[0].attrs.collision_aabb_min_y);
      alignFeet(pose, original, id === 'wraith' ? 0 : top);
    }
    variants.push(pose);
  }
  // wizard_nullify.lua swaps the helmet for the disabled head below half
  // health. Paint the spawn components once each, back to front.
  const wizard = await entity('boss_wizard/boss_wizard');
  const active = [...sprites(components(wizard, 'Base')[0]), ...sprites(wizard)]
    .filter(sprite => sprite._enabled !== '0')
    .sort((a, b) => Number(b.z_index) - Number(a.z_index));
  const parts = await Promise.all(active.map(frame));
  const mestari = compose('boss_wizard', parts.map(part => ({ part })));
  mestari.multipartVersion = 6;
  variants.push(mestari);
  return result.concat(variants);
}
module.exports = { multipartCreatures, monkArmEmitters };
