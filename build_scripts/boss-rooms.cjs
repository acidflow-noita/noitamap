const { PNG } = require('pngjs');

// Local coordinates in each room's material PNG. The inventory uses historical
// display points. Keep those POI IDs, including in old published seed files.
// The active creatures move in-game. For the still map, choose a stance within
// reach of the same surface and solve each leg against the collision pixels.
const rooms = {
  boss_centipede: { file: 'spliced/boss_arena', pin: [2020, 738], spawn: 0x00ff00,
    solid: [0x606c5a, 0x003345], reach: [15, 48] },
  boss_robot: { file: 'roboroom', pin: [163, 371], spawn: 0x31d0b4,
    solid: [0x9b4a3f], reach: [40, 148] },
  boss_meat: { file: 'meatroom', pin: [259, 256], spawn: 0x31d0b4,
    solid: [0x9a5149], reach: [26, 66], standY: 389 },
  boss_limbs: { file: 'pyramid/boss_limbs', pin: [258, 256], spawn: 0x905ecc,
    solid: [0x786c42, 0x353923, 0xaaf06e], reach: [6, 43], standY: 182 },
};

function rgb(image, x, y) {
  return image.data.readUInt32BE((y * image.width + x) * 4) >>> 8;
}

async function roomPose(id, read, count, length) {
  const config = rooms[id];
  const mask = await read('data/biome_impl/' + config.file + '.png');
  // A spawn pixel is an entity instruction, never solid terrain.
  const [mx, my] = config.pin;
  let spawn;
  for (let y = my - 128; y <= my + 128; y++) for (let x = mx - 128; x <= mx + 128; x++) {
    if (rgb(mask, x, y) === config.spawn) spawn = [x, y];
  }
  if (!spawn) throw new Error('Missing boss spawn in ' + config.file);
  const cx = spawn[0], cy = config.standY ?? spawn[1];
  const solid = (x, y) => config.solid.includes(rgb(mask, cx + x, cy + y));
  const floor = new Map();
  function ground(x) {
    if (floor.has(x)) return floor.get(x);
    let y = 0;
    while (cy + y < mask.height && !solid(x, y)) y++;
    floor.set(x, y);
    return y;
  }

  const feet = [];
  for (const side of [-1, 1]) {
    const candidates = [];
    for (let d = config.reach[0]; d <= config.reach[1]; d++) {
      const x = d * side, y = ground(x) - 1;
      if (cy + y + 1 < mask.height && y > 0 && Math.hypot(x, y) <= length)
        candidates.push([x, y]);
    }
    const n = count / 2;
    if (candidates.length < n) throw new Error('No foot support in ' + config.file);
    for (let i = 0; i < n; i++) {
      const [x, y] = candidates[Math.round(i * (candidates.length - 1) / (n - 1))];
      // Two equal links. The boss folds its knees outward and telescopes
      // the two sprites to the joint positions. Keep a clear gap at center.
      const distance = Math.hypot(x, y);
      const bend = Math.min(length / 4, Math.sqrt(length ** 2 - distance ** 2) / 2);
      const kx = x / 2 + side * bend * y / distance;
      const ky = y / 2 - side * bend * x / distance;
      feet.push([kx, ky, x, y]);
    }
  }
  return {
    feet, dx: cx - config.pin[0], dy: cy - config.pin[1],
    // Kolmi's tail passes behind the entire platform, even below its bottom edge.
    hidden: (x, y) => solid(x, y) || (id === 'boss_centipede' && y >= ground(x)),
    pedestal: id === 'boss_limbs' && await pyramidPedestal(mask, cx, cy, read),
  };
}

// The empty-world capture omits the raised slab and its inscription. Use the
// original silhouette, the two material textures and the authored decal.
async function pyramidPedestal(mask, cx, cy, read) {
  const [brick, rock, decal] = await Promise.all(['materials_gfx/templebrick.png',
    'materials_gfx/rock.png', 'biome_impl/pyramid/reward_visual.png'].map(path => read('data/' + path)));
  const base = new PNG({ width: mask.width, height: mask.height });
  for (let y = 0; y < mask.height; y++) for (let x = 0; x < mask.width; x++) {
    const color = rgb(mask, x, y);
    if (![0x786c42, 0x353923, 0xaaf06e].includes(color)) continue;
    const mat = color === 0x353923 ? rock : brick;
    const target = (y * mask.width + x) * 4;
    const source = (((y - 1024) % mat.height + mat.height) % mat.height * mat.width + (x + 9726) % mat.width) * 4;
    if (decal.data[target + 3]) decal.data.copy(base.data, target, target, target + 4);
    else mat.data.copy(base.data, target, source, source + 4);
  }
  // Return the occupied area without adding the room's empty 512px frame.
  const part = new PNG({width: 180, height: 67});
  PNG.bitblt(base, part, 162, 245, part.width, part.height, 0, 0);
  return { data: part.data, width: part.width, height: part.height, ox: cx - 162, oy: cy - 245 };
}

module.exports = { roomPose, rooms };
