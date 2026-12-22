//! Pick already rasterized Lukki limbs against the local Wang field once,
//! before the marker worker publishes its first frame. All positions and
//! masks are in world pixels. Camera state is deliberately absent.
use crate::{lukki_contact, with_input, with_output};

const SLOTS: usize = 20;
const SIDE: usize = 32;
const BODY: usize = 28;
const FOOT: usize = 8; // painted x,y and three pairs of signed shift limits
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
    cells: [u16; SIDE * SIDE],
    world_x: i32,
    world_y: i32,
    center: i32,
    left: i32,
    top: i32,
    x: i32,
    y: i32,
    walls: &'a [u8],
    border: bool,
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
        self.left = (self.world_x + self.center).div_euclid(10) - 15;
        self.top = top as i32;
        self.world_y = y - 7168;
        self.x = 15 * 256 + ((x % 10) * 256 + 133) / 10;
        self.y = 15 * 256 + ((y % 10) * 256 + 133) / 10;
        // The biome boundary can move 42 pixels. Include the adjacent
        // material pixel and rounding when testing the edge of the reach.
        let r = length + 44;
        let mid = (self.world_x + self.center).rem_euclid(width as i32 * 512);
        self.border = ((y - r) >> 9..=(y + r) >> 9).any(|j| {
            ((mid - r) >> 9..=(mid + r) >> 9).any(|i| {
                let chunk = j.clamp(0, 47) * width as i32 + i.rem_euclid(width as i32);
                word(self.walls, chunk as usize * 16 + 4) == -1
            })
        });
        // Include both samples for every interpolation, even when the
        // body lies on the edge of a neighbouring chunk.
        let r = ((length as usize * 115).div_ceil(1000) + 2).min(15);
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
                let chunk = (row * width + col) * 16;
                let stride = word(data, chunk + 4);
                covered |= (1..=8192).contains(&stride);
                let base = word(data, chunk);
                let begin = word(data, chunk + 8) as usize;
                let Some(region) = data.get(begin..word(data, chunk + 12) as usize) else {
                    return false;
                };
                for j in y0..y1 {
                    let dst = &mut self.grid[j * SIDE + x0..j * SIDE + x1];
                    let cells = &mut self.cells[j * SIDE + x0..j * SIDE + x1];
                    if !(1..=8192).contains(&stride) {
                        // Terrain outside a known rock wall has zero Wang
                        // coverage. The displaced boundary is tested separately.
                        dst.fill(if stride == -1 { 0 } else { 255 });
                        cells.fill(if stride == -1 { 0 } else { 0xffff });
                        continue;
                    }
                    let offset = base as i64 + ((j + top) * stride as usize + x0 + left) as i64 * 3;
                    let Some(line) = data
                        .get(offset as usize..)
                        .and_then(|s| s.get(..dst.len() * 3))
                    else {
                        return false;
                    };
                    for (i, (pixel, rgb)) in dst.iter_mut().zip(line.chunks_exact(3)).enumerate() {
                        let color = (rgb[0] as u32) << 16 | (rgb[1] as u32) << 8 | rgb[2] as u32;
                        let cell = lukki_contact::cell(color);
                        cells[i] = if cell == 0 && lukki_contact::seam(left + x0 + i, top + j) {
                            lukki_contact::seam_cell(
                                region,
                                stride as usize,
                                (offset as usize + i * 3).wrapping_sub(begin),
                            )
                        } else {
                            cell
                        };
                        *pixel = if rgb[0] == rgb[1] && rgb[1] == rgb[2] {
                            // Procedural jungle soil begins at 0.7 density.
                            ((rgb[1] as u16 * 5 + 3) / 7) as u8
                        } else {
                            match color {
                                0x708040 | 0xaf8040 | 0x413f24 => 255,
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

    fn rock(&self, dx: i32, dy: i32) -> bool {
        lukki_contact::wall(
            self.walls,
            self.center / 256,
            self.world_x + self.center + dx,
            self.world_y + 7168 + dy,
        )
    }

    #[inline(always)]
    fn blocked(&self, dx: i32, dy: i32, threshold: u32) -> bool {
        if !self.rooms.is_empty() {
            if let Some(solid) = self.cell(pixel(dx), pixel(dy)) {
                return solid;
            }
        }
        if self.border && self.rock(pixel(dx), pixel(dy)) {
            return true;
        }
        // 1/256 of a Wang cell, with the same smoothstep on both axes.
        let x = (self.x + dx) as usize;
        let y = (self.y + dy) as usize;
        if x >= (SIDE - 1) * 256 || y >= (SIDE - 1) * 256 {
            return true;
        }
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

    fn solid(&self, x: i32, y: i32) -> bool {
        if x * x + y * y < self.clearance_squared {
            return false;
        }
        if let Some(value) = self.cell(x, y) {
            return value;
        }
        (self.border && self.rock(x, y))
            || lukki_contact::solid(
                &self.cells,
                self.left,
                self.top,
                self.world_x + x,
                self.world_y + y,
                self.center,
            )
    }

    // Check the bend and both segments after shifting. A grazing foot
    // can land on the far side of a ridge just a few pixels wide.
    fn clear(
        &self,
        (kx, ky): (i32, i32),
        (tx, ty): (i32, i32),
        (dx, dy): (i32, i32),
        length: i32,
    ) -> bool {
        let q = |p: i32| (p * 128 + 2).div_euclid(5);
        let span = (kx - tx).abs().max((ky - ty).abs());
        let step = |a: i32| (a * 3 + span / 2).div_euclid(span);
        let (mx, my) = ((kx + tx) >> 1, (ky + ty) >> 1);
        let (x, y) = (kx - dx, ky - dy);
        let outside = |threshold| self.blocked(q(kx + (x >> 3)), q(ky + (y >> 3)), threshold);
        if length < 80 {
            if outside(104) {
                return false;
            }
        } else if self.blocked(q((kx + dx) >> 1), q((ky + dy) >> 1), 90)
            || (span > 32 && self.blocked(q(mx), q(my), 90))
            || (outside(83) && self.solid(kx + (x >> 4), ky + (y >> 4)))
        {
            return false;
        }
        !self.solid(kx, ky)
            && !self.solid(mx, my)
            && (span <= 5 || !self.solid(tx + step(kx - tx), ty + step(ky - ty)))
    }

    // Match the painted foot to a free pixel bordering solid material.
    // Only accept shifts that keep the base on an opaque body pixel.
    fn attach(
        &self,
        candidates: &[[i32; 4]],
        ends: &[u8],
        direction: &[u8],
        initial: usize,
        length: i32,
    ) -> Option<(usize, i32, i32)> {
        let angle = |at| i16::from_le_bytes([direction[at], direction[at + 1]]) as i32;
        let axes = [(angle(0), angle(2)), (256, 0), (0, 256)];
        let mut tier = initial;
        for _ in 0..2 {
            let &[u, v, _, _] = candidates.get(tier)?;
            let end = |j: usize| ends[tier * FOOT + j] as i8 as i32;
            let (x, y) = (end(0), end(1));
            let buried = self.solid(x, y);
            // Try the ray first, then the wall and floor normals.
            for (i, (ax, ay)) in axes.into_iter().enumerate() {
                let (lo, hi) = (end(2 + i * 2), end(3 + i * 2));
                let at = |d: i32| self.solid(x + ((d * ax + 128) >> 8), y + ((d * ay + 128) >> 8));
                let (mut air, mut rock) = (0, 0);
                if buried {
                    if lo != 0 && !at(lo) {
                        air = lo;
                    } else if i > 0 && hi != 0 && !at(hi) {
                        air = hi;
                    } else {
                        continue;
                    }
                } else if at(hi + 1) {
                    rock = hi + 1;
                } else if i > 0 && at(lo - 1) {
                    rock = lo - 1;
                } else {
                    continue;
                }
                while (air - rock).abs() > 1 {
                    let mid = (air + rock) >> 1;
                    if at(mid) {
                        rock = mid;
                    } else {
                        air = mid;
                    }
                }
                let (dx, dy) = ((air * ax + 128) >> 8, (air * ay + 128) >> 8);
                let (kx, ky) = (pixel(u) + dx, pixel(v) + dy);
                let (tx, ty) = (x + dx, y + dy);
                if !self.clear((kx, ky), (tx, ty), (dx, dy), length) {
                    continue;
                }
                let q = |p: i32| (p * 128 + 2).div_euclid(5);
                if !self.rooms.is_empty()
                    && (self.crosses(q(dx), q(dy), u + q(dx), v + q(dy))
                        || self.crosses(q(kx), q(ky), q(tx), q(ty)))
                {
                    continue;
                }
                return Some((tier, dx, dy));
            }
            tier = if buried {
                tier.checked_sub(1)?
            } else {
                tier + 1
            };
        }
        None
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
        slopes: &[u8],
        tips: &[u8],
        legs: usize,
        result: &mut [u8],
    ) {
        let (codes, offsets) = result.split_at_mut(8);
        let ids = &mut codes[..legs];
        let mut fallback = [0; SLOTS];
        let mut pending = [0; SLOTS];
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
                    fallback[slot] = 1;
                    break;
                }
                if fit == 0 {
                    break;
                }
                fit -= 1;
            }
            ground[slot] = if hit { 2 } else { fallback[slot] };
            pending[slot] = if fallback[slot] == 0 {
                tier.saturating_sub(1)
            } else {
                fit
            };
            options[slot] = (slot * steps + fit) as u8;
        }
        let random = |state: &mut u32| {
            *state = state.wrapping_mul(214013).wrapping_add(2531011);
            ((*state >> 16) & 32767) as i32
        };
        let (mut sx, mut sy, mut used) = (0, 0, 0_u32);
        let half = (length * 128 + 5) / 10;
        let mut leg = 0;
        while leg < ids.len() {
            let checkpoint = state;
            let mut best = SLOTS;
            let mut score = i64::MAX;
            let phase = random(&mut state) * SLOTS as i32;
            let walker = leg < walkers;
            for sample in 0..10 {
                let jitter = random(&mut state) - 16384;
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
                if best == SLOTS
                    || ground[k] > ground[best]
                    || (ground[k] == ground[best] && cost < score)
                {
                    score = cost;
                    best = k;
                }
            }
            // An unsupported limb at full stretch is due for another
            // step. Try the remaining contact directions before settling.
            if best == SLOTS || ground[best] < 2 {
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
            // Resolve only the best trial. Reuse the same jitter on a
            // miss. Each direction is tested at most once per creature.
            let mut id = options[best];
            if ground[best] == 2 {
                let start = best * steps;
                let Some((tier, dx, dy)) = self.attach(
                    &poses[start..start + steps],
                    &tips[start * FOOT..],
                    &slopes[best * 4..],
                    pending[best],
                    length,
                ) else {
                    ground[best] = fallback[best];
                    state = checkpoint;
                    continue;
                };
                id = (start + tier) as u8;
                options[best] = id;
                offsets[leg * 2] = dx as u8;
                offsets[leg * 2 + 1] = dy as u8;
            } else if ground[best] == 0 {
                // In a tight pocket fold the free leg into a neighbouring
                // open sector, without drawing two identical legs.
                'search: for j in 1..SLOTS {
                    let i = if j % 2 == 1 {
                        best + SLOTS - j.div_ceil(2)
                    } else {
                        best + j / 2
                    } % SLOTS;
                    if ground[i] == 0 {
                        continue;
                    }
                    for index in (i * steps..options[i] as usize).rev() {
                        let [x, y, u, v] = poses[index];
                        if ids[..leg].contains(&(index as u8))
                            || self.blocked(x, y, 70)
                            || self.blocked(u, v, 128)
                            || (!self.rooms.is_empty()
                                && (self.crosses(0, 0, x, y) || self.crosses(x, y, u, v)))
                        {
                            continue;
                        }
                        id = index as u8;
                        break 'search;
                    }
                }
                if id == options[best] {
                    // Last resort when no free sector fits. The build
                    // measures the shortest fold inside the spawn pocket.
                    let at = poses.len() * FOOT + best * 2;
                    offsets[leg * 2..leg * 2 + 2].copy_from_slice(&tips[at..at + 2]);
                }
            }
            ids[leg] = id;
            leg += 1;
            used |= 1 << best;
            sx += poses[id as usize][2];
            sy += poses[id as usize][3];
        }
    }
}

// Chunk table [origin, stride, start, end], four joint tables in 1/256-cell
// units, directions and visible tips, body rows [x,y,reach,limb flags,RNG,room list,absolute x],
// room descriptors and bitsets, then shared Wang region bytes.
#[no_mangle]
pub extern "C" fn lukki_poses(width: usize, steps: usize, count: usize) -> u32 {
    if !(1..=128).contains(&width) || !(1..=10).contains(&steps) || !(1..=65536).contains(&count) {
        return 0;
    }
    with_input(|data| {
        with_output(|out| {
            let table = width * 48 * 16;
            let size = steps * SLOTS;
            let directions = table + size * 4 * 8;
            let tips = directions + SLOTS * 4;
            let species_bytes = size * FOOT + SLOTS * 2;
            let start = tips + species_bytes * 6;
            let end = start + count * BODY;
            if data.len() < end
                || data[directions..tips]
                    .chunks_exact(2)
                    .any(|p| i16::from_le_bytes([p[0], p[1]]).unsigned_abs() > 256)
            {
                return 0;
            }
            let mut poses = Vec::with_capacity(size * 4);
            for record in data[table..directions].chunks_exact(8) {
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
                cells: [0xffff; SIDE * SIDE],
                world_x: 0,
                world_y: 0,
                center: (width * 256) as i32,
                left: 0,
                top: 0,
                x: 0,
                y: 0,
                walls: &data[..table],
                border: false,
                rooms: Vec::new(),
                clearance_squared: 0,
            };
            out.clear();
            out.resize(count * 24, 0);
            for (body, ids) in data[start..end]
                .chunks_exact(BODY)
                .zip(out.chunks_exact_mut(24))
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
                let species = spec >> 24;
                window.world_x = word(body, 24);
                window.clearance_squared = ((spec >> 16) as u8 as i32).pow(2);
                if legs > 8
                    || walkers > legs
                    || species >= 6
                    || window.world_x.unsigned_abs() > 100_000_000
                {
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
                        &data[directions..tips],
                        &data[tips + species * species_bytes..tips + (species + 1) * species_bytes],
                        legs,
                        ids,
                    );
                } else {
                    ids[0] = 255;
                }
            }
            1
        })
    })
}
