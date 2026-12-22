//! Pick already rasterized Lukki limbs against the local Wang field once,
//! before the marker worker publishes its first frame. All positions and
//! masks are in world pixels. Camera state is deliberately absent.
use crate::{with_input, with_output};

const SLOTS: usize = 20;
const SIDE: usize = 32;
const BODY: usize = 20;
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
struct Window {
    grid: [u8; SIDE * SIDE],
    x: i32,
    y: i32,
}

impl Window {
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
        let chunk = |v: i32| ((v as usize + 5) / 10 * 10 + 9) >> 9;
        let mid = chunk(y) * width + chunk(x);
        if word(data, mid * 8 + 4) == 0 {
            return false;
        }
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
        true
    }

    #[inline(always)]
    fn blocked(&self, dx: i32, dy: i32, threshold: u32) -> bool {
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
            for leg in candidates {
                if self.blocked(leg[2], leg[3], 128) {
                    break;
                }
                tier += 1;
            }
            let last = candidates[steps - 1];
            let hit = tier < steps || self.blocked(last[2] * 115 / 94, last[3] * 115 / 94, 128);
            let mut fit = tier.saturating_sub(1);
            // For steps of up to 8 px choose the contact itself on soft
            // jungle soil (density 0.70..0.86). Stop short of hard solids.
            if tier > 0 && tier < steps {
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
// units, body rows [x,y,reach,limb and walker counts,RNG] and region bytes.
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
                let walkers = spec >> 8;
                if legs > 8 || walkers > legs {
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
