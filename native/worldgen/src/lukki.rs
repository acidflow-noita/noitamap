//! Pick already rasterized Lukki limbs against the local Wang field once,
//! before the marker worker publishes its first frame. All positions and
//! masks are in world pixels. Camera state is deliberately absent.
use crate::{with_input, with_output};

const SLOTS: usize = 20;
const SIDE: usize = 32;
const BODY: usize = 24;
const WEIGHT: [u16; 256] = {
    let mut table = [0; 256];
    let mut i = 0;
    while i < 256 {
        table[i] = ((i * i * (768 - 2 * i) + 32768) >> 16) as u16;
        i += 1;
    }
    table
};

fn word(data: &[u8], i: usize) -> i32 {
    i32::from_le_bytes(data[i..i + 4].try_into().unwrap())
}

// Local window around one spawn. The jungle palette uses gray for coverage.
// Water and colored spawn triggers are not footholds.
struct Room<'a> {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    solid: &'a [u8],
    clear: Option<&'a [u8]>,
}

fn pixel(value: i32) -> i32 {
    (value * 10 + 128) >> 8
}

struct Window<'a> {
    grid: [u8; SIDE * SIDE],
    x: i32,
    y: i32,
    rooms: Vec<Room<'a>>,
    clearance_squared: i32,
}

impl<'a> Window<'a> {
    fn rooms(&mut self, data: &'a [u8], offset: usize) -> Option<()> {
        self.rooms.clear();
        if offset == 0 {
            return Some(());
        }
        let raw = data.get(offset..)?;
        let n = u32::from_le_bytes(*raw.first_chunk::<4>()?) as usize;
        if n > (raw.len() - 4) / 24 {
            return None;
        }
        for r in raw[4..].chunks_exact(24).take(n) {
            let (x, y) = (word(r, 0), word(r, 4));
            let (width, height) = (word(r, 8), word(r, 12));
            if !(1..=16384).contains(&width)
                || !(1..=16384).contains(&height)
                || x.unsigned_abs() > 32768
                || y.unsigned_abs() > 32768
            {
                return None;
            }
            let bytes = (width * height + 7) as usize / 8;
            let mask = |at: usize| data.get(at..)?.get(..bytes);
            let air = word(r, 20) as usize;
            self.rooms.push(Room {
                x,
                y,
                width,
                height,
                solid: mask(word(r, 16) as usize)?,
                clear: if air == 0 { None } else { Some(mask(air)?) },
            });
        }
        Some(())
    }

    #[inline]
    fn cell(&self, x: i32, y: i32) -> Option<bool> {
        for room in self.rooms.iter().rev() {
            let (u, v) = (x - room.x, y - room.y);
            if u < 0 || v < 0 || u >= room.width || v >= room.height {
                continue;
            }
            let k = (u + v * room.width) as usize;
            let bit = 1 << (k & 7);
            if room.clear.is_some_and(|mask| mask[k >> 3] & bit != 0) {
                return Some(false);
            }
            if room.solid[k >> 3] & bit != 0 {
                // CellEaterComponent removes this pocket before the first
                // contact. Exactly on the circle the material remains solid.
                return Some(x * x + y * y >= self.clearance_squared);
            }
        }
        None
    }

    // Integer line walk with half-pixel ties towards positive infinity,
    // as in the fallback. Check between the knee, foot and reach samples.
    fn crosses(&self, x: i32, y: i32, u: i32, v: i32) -> bool {
        let (mut x, mut y, u, v) = (pixel(x), pixel(y), pixel(u), pixel(v));
        if !self.rooms.iter().any(|m| {
            x.max(u) >= m.x
                && x.min(u) < m.x + m.width
                && y.max(v) >= m.y
                && y.min(v) < m.y + m.height
        }) {
            return false;
        }
        let (dx, dy) = (u - x, v - y);
        let n = dx.abs().max(dy.abs());
        let (mut ex, mut ey) = (n / 2, n / 2);
        for _ in 0..n {
            ex += dx;
            ey += dy;
            if ex >= n {
                ex -= n;
                x += 1;
            } else if ex < 0 {
                ex += n;
                x -= 1;
            }
            if ey >= n {
                ey -= n;
                y += 1;
            } else if ey < 0 {
                ey += n;
                y -= 1;
            }
            if self.cell(x, y) == Some(true) {
                return true;
            }
        }
        false
    }

    fn read(&mut self, data: &[u8], width: usize, x: i32, y: i32, length: i32) -> bool {
        if !(160..width as i32 * 512 - 160).contains(&x)
            || !(160..48 * 512 - 160).contains(&y)
            || !(1..=120).contains(&length)
        {
            return false;
        }
        let (left, top) = ((x / 10 - 15) as usize, (y / 10 - 15) as usize);
        self.x = 15 * 256 + ((x % 10) * 256 + 133) / 10;
        self.y = 15 * 256 + ((y % 10) * 256 + 133) / 10;
        // Include both samples for every interpolation, even when the
        // body lies on the edge of a neighbouring chunk.
        let r = (length as usize * 115).div_ceil(1000) + 1;
        // A spawn near a seam can have its center across the chunk edge.
        // Retain any covered part of its reach instead of losing the pose.
        let mut covered = !self.rooms.is_empty();
        // A window overlaps at most four chunks. Resolve the owning layer
        // once per rectangle, including the alternating 51/52 cell edges.
        let mut y0 = 15 - r;
        while y0 < 16 + r {
            let row = ((y0 + top) * 10 + 9) >> 9;
            let y1 = (16 + r).min((row + 1) * 512 / 10 - top);
            let mut x0 = 15 - r;
            while x0 < 16 + r {
                let col = ((x0 + left) * 10 + 9) >> 9;
                let x1 = (16 + r).min((col + 1) * 512 / 10 - left);
                let chunk = (row * width + col) * 8;
                let stride = word(data, chunk + 4);
                covered |= (1..=8192).contains(&stride);
                let base = word(data, chunk);
                for j in y0..y1 {
                    let dst = &mut self.grid[j * SIDE + x0..j * SIDE + x1];
                    if !(1..=8192).contains(&stride) {
                        dst.fill(255);
                        continue;
                    }
                    let offset = base as i64 + ((j + top) * stride as usize + x0 + left) as i64 * 3;
                    let Some(line) = data
                        .get(offset as usize..)
                        .and_then(|s| s.get(..dst.len() * 3))
                    else {
                        return false;
                    };
                    for (pixel, rgb) in dst.iter_mut().zip(line.chunks_exact(3)) {
                        *pixel = if rgb[0] == rgb[1] && rgb[1] == rgb[2] {
                            // Procedural jungle soil begins at 0.7 density.
                            ((rgb[1] as u16 * 5 + 3) / 7) as u8
                        } else {
                            match (rgb[0] as u32) << 16 | (rgb[1] as u32) << 8 | rgb[2] as u32 {
                                0x708040 | 0xaf8040 | 0x563e66 | 0x413f24 => 255,
                                _ => 0,
                            }
                        };
                    }
                }
                x0 = x1;
            }
            y0 = y1;
        }
        covered
    }

    #[inline(always)]
    fn blocked(&self, dx: i32, dy: i32, threshold: u32) -> bool {
        if !self.rooms.is_empty() {
            if let Some(solid) = self.cell(pixel(dx), pixel(dy)) {
                return solid;
            }
        }
        // 1/256 of a Wang cell, with the same smoothstep on both axes.
        let x = (self.x + dx) as usize;
        let y = (self.y + dy) as usize;
        let k = (x >> 8) + (y >> 8) * SIDE;
        let at = |i: usize| self.grid[i] as u32;
        let (a, b, c, d) = (at(k), at(k + 1), at(k + SIDE), at(k + SIDE + 1));
        if a | b | c | d == 0 {
            return false;
        }
        let u = WEIGHT[x & 255] as u32;
        let v = WEIGHT[y & 255] as u32;
        (a * (256 - u) + b * u) * (256 - v) + (c * (256 - u) + d * u) * v >= threshold * 65536
    }

    // The ten IKLimbsAnimator trials all cast from the same body. Cache
    // the first contact for each available direction across the entire
    // initial stance. Noita also has separate gravity-directed walkers.
    fn choose(
        &self,
        length: i32,
        walkers: usize,
        mut state: u32,
        poses: &[[i32; 4]],
        ids: &mut [u8],
    ) {
        let mut ground = [0; SLOTS];
        let mut options = [0; SLOTS];
        let steps = poses.len() / SLOTS;
        for (slot, candidates) in poses.chunks_exact(steps).enumerate() {
            let mut tier = 0;
            let (mut x0, mut y0, mut wall) = (0, 0, false);
            for leg in candidates {
                if !self.rooms.is_empty() && self.crosses(x0, y0, leg[2], leg[3]) {
                    wall = true;
                    break;
                }
                if self.blocked(leg[2], leg[3], 128) {
                    break;
                }
                x0 = leg[2];
                y0 = leg[3];
                tier += 1;
            }
            let last = candidates[steps - 1];
            let hit = tier < steps || self.blocked(last[2] * 115 / 94, last[3] * 115 / 94, 128);
            let mut fit = tier.saturating_sub(1);
            // For steps of up to 8 px choose the contact itself on soft
            // jungle soil (density 0.70..0.86). Stop short of hard solids.
            if !wall && tier > 0 && tier < steps {
                let [_, _, ax, ay] = candidates[fit];
                let [_, _, bx, by] = candidates[tier];
                let k = ((self.x + bx) >> 8) as usize + ((self.y + by) >> 8) as usize * SIDE;
                if (bx - ax).pow(2) + (by - ay).pow(2) <= 205 * 205
                    && self.grid[k] != 255
                    && self.grid[k + 1] != 255
                    && self.grid[k + SIDE] != 255
                    && self.grid[k + SIDE + 1] != 255
                    && !self.blocked(bx, by, 157)
                {
                    fit = tier;
                }
            }
            loop {
                let [x, y, u, v] = candidates[fit];
                if !self.blocked(x + (x >> 3), y + (y >> 3), 70)
                    && !self.blocked(x >> 1, y >> 1, 70)
                    && !self.blocked((x + u) >> 1, (y + v) >> 1, 70)
                    && (self.rooms.is_empty()
                        || (!self.crosses(0, 0, x, y) && !self.crosses(x, y, u, v)))
                {
                    ground[slot] = if hit && fit + 2 >= tier { 2 } else { 1 };
                    break;
                }
                if fit == 0 {
                    break;
                }
                fit -= 1;
            }
            options[slot] = (slot * steps + fit) as u8;
        }
        let mut random = || {
            state = state.wrapping_mul(214013).wrapping_add(2531011);
            ((state >> 16) & 32767) as i32
        };
        let (mut sx, mut sy, mut used) = (0, 0, 0_u32);
        let half = (length * 128 + 5) / 10;
        for leg in 0..ids.len() {
            let mut best = SLOTS;
            let mut score = i64::MAX;
            let phase = random() * SLOTS as i32;
            let walker = leg < walkers;
            for sample in 0..10 {
                let jitter = random() - 16384;
                let k = if walker {
                    (SLOTS as i32 / 4 + ((jitter * (sample + 1)) >> 16)) as usize
                } else {
                    let offset =
                        ((phase * 1000 + jitter * 1332 + 16384000).div_euclid(32768000)) as isize;
                    ((offset + sample as isize * 2 + SLOTS as isize) as usize) % SLOTS
                };
                if used & (1 << k) != 0 || ground[k] == 0 {
                    continue;
                }
                let [_, _, u, v] = poses[options[k] as usize];
                if walker {
                    if ground[k] == 2
                        && ids[..leg].iter().all(|&id| {
                            let [_, _, x, y] = poses[id as usize];
                            (u - x) * (u - x) + (v - y) * (v - y) >= 410 * 410
                        })
                    {
                        best = k;
                        break;
                    }
                    if best == SLOTS || ground[k] > ground[best] {
                        best = k;
                    }
                    continue;
                }
                // Minimize inverse squared score. For a stationary body
                // the movement-direction factor is constant. Distances
                // over L/2 cost 0.25, a missed surface costs 0.75.
                let distance = (sx + u) * (sx + u) + (sy + v) * (sy + v);
                let cost = distance as i64
                    * if u * u + v * v > half * half { 16 } else { 1 }
                    * if ground[k] == 2 { 9 } else { 16 };
                if cost < score {
                    score = cost;
                    best = k;
                }
            }
            // An unsupported limb at full stretch is due for another
            // step. Try the remaining contact directions before settling.
            if best == SLOTS || (ground[best] < 2 && options[best] as usize % steps == steps - 1) {
                for j in 0..SLOTS {
                    let i = ((phase >> 15) as usize + j) % SLOTS;
                    if used & (1 << i) == 0 && (best == SLOTS || ground[i] > ground[best]) {
                        best = i;
                        if ground[best] == 2 {
                            break;
                        }
                    }
                }
            }
            let id = options[best];
            ids[leg] = id;
            used |= 1 << best;
            sx += poses[id as usize][2];
            sy += poses[id as usize][3];
        }
    }
}

// Chunk table [RGB origin, row stride], four joint tables in 1/256-cell
// units, body rows [x,y,reach,limb and walker counts,RNG,room list],
// room descriptors and bitsets, then shared Wang region bytes.
#[no_mangle]
pub extern "C" fn lukki_poses(width: usize, steps: usize, count: usize) -> u32 {
    if !(1..=128).contains(&width) || !(1..=10).contains(&steps) || !(1..=65536).contains(&count) {
        return 0;
    }
    with_input(|data| {
        with_output(|out| {
            let table = width * 48 * 8;
            let size = steps * SLOTS;
            let start = table + size * 4 * 8;
            let end = start + count * BODY;
            if data.len() < end {
                return 0;
            }
            let mut poses = Vec::with_capacity(size * 4);
            for record in data[table..start].chunks_exact(8) {
                let mut pose = [0; 4];
                for (value, bytes) in pose.iter_mut().zip(record.chunks_exact(2)) {
                    *value = i16::from_le_bytes(bytes.try_into().unwrap()) as i32;
                    if value.abs() > 3100 {
                        return 0;
                    }
                }
                poses.push(pose);
            }
            let mut window = Window {
                grid: [0; SIDE * SIDE],
                x: 0,
                y: 0,
                rooms: Vec::new(),
                clearance_squared: 0,
            };
            out.resize(count * 8, 255);
            for (body, ids) in data[start..end]
                .chunks_exact(BODY)
                .zip(out.chunks_exact_mut(8))
            {
                let length = word(body, 8);
                let kind = match length {
                    14 => 0,
                    40 => 1,
                    80 => 2,
                    120 => 3,
                    _ => return 0,
                };
                let spec = word(body, 12) as usize;
                let legs = spec & 255;
                let walkers = (spec >> 8) & 255;
                window.clearance_squared = ((spec >> 16) as u8 as i32).pow(2);
                if legs > 8 || walkers > legs {
                    return 0;
                }
                if window.rooms(data, word(body, 20) as usize).is_none() {
                    return 0;
                }
                if window.read(data, width, word(body, 0), word(body, 4), length) {
                    window.choose(
                        length,
                        walkers,
                        word(body, 16) as u32,
                        &poses[kind * size..(kind + 1) * size],
                        &mut ids[..legs],
                    );
                }
            }
            1
        })
    })
}
