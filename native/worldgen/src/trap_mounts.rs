//! Batch wall-trap stencils inside one biome. A job supplies the original
//! frame and its local Wang window. Biome transitions, authored rooms and
//! unsupported inputs stay on the scalar path.
use super::{
    pyramid::{density, lerp, lookup},
    scene_bands::{read_bands, select, Band, FIELDS, LIMIT},
    with_input, with_output,
};

const SIDE: usize = 20;
const AREA: usize = SIDE * SIDE;
const PITCH: usize = 7;
const CELLS: usize = PITCH * PITCH;
const STRIDE: usize = 8 + 2 + AREA / 8 + CELLS * 4;
const COVERAGE: [f32; 256] = {
    let mut values = [0.; 256];
    let mut i = 0;
    while i < values.len() {
        let c = i as f32 * (1. / 255.);
        values[i] = (c + c + c) / 3.;
        i += 1;
    }
    values
};

struct Field<'a> {
    noise: &'a [u8],
    bands: &'a [Band],
    min: f64,
    max: f64,
    center: i32,
}
impl Field<'_> {
    #[inline]
    fn material(&self, x: i32, y: i32, c: f32) -> u16 {
        let d = density(self.noise, x, y, c);
        select(self.noise, self.bands, x, y, d, self.min, self.max)
    }

    // Mirror trap-coverage.ts. The top 24 bits carry the original Wang
    // material and the low byte carries coverage, including inherited cells.
    #[inline]
    fn clear(&self, cells: &[u32; CELLS], left: i32, top: i32, x: i32, y: i32) -> Option<bool> {
        let (sx, sy) = (x + self.center, y + 7168);
        let (a, b) = ((sx + 5).div_euclid(10), (sy + 5).div_euclid(10));
        let pos = ((a - left) + (b - top) * 7) as usize;
        let base = cells[pos] >> 8;
        let edge = matches!(base, 0x786c42 | 0x9e8438 | 0x4c4356);
        let thick = base == 0x646c58;
        let wood = base == 0x413f24;
        let high = |v: u32| v as u8 >= 128;
        if edge && high(cells[pos]) {
            let full = |ix: i32| {
                let v = cells[(pos as i32 + ix) as usize];
                high(v) && v >> 8 != 0
            };
            let dx = match sx - 10 * a {
                ..=-3 => -1,
                2.. => 1,
                _ => 0,
            };
            let dy = match sy - 10 * b {
                ..=-4 => -7,
                3.. => 7,
                _ => 0,
            };
            if (dx == 0 || full(dx))
                && (dy == 0 || full(dy))
                && (dx == 0 || dy == 0 || full(dx + dy))
            {
                return Some(false);
            }
        } else if cells[pos] == 0 {
            let row = |k: usize| (cells[k - 1] | cells[k] | cells[k + 1]) as u8;
            if row(pos) | row(pos - 7) | row(pos + 7) == 0 {
                return Some(true);
            }
        }
        let scale = if edge {
            0.33
        } else if thick {
            0.27
        } else if wood {
            0.01
        } else if matches!(base, 0x9b4a3f | 0x787a55) {
            0.
        } else {
            1.
        };
        let (u, v) = lookup(self.noise, sx, sy, scale);
        let (i, j) = ((u + 0.5).floor() as i32, (v + 0.5).floor() as i32);
        let k = (i - left) + (j - top) * 7;
        if !(0..7).contains(&(i - left)) || !(0..7).contains(&(j - top)) {
            return None;
        }
        let nearest = cells[k as usize];
        let c = if edge || thick {
            if !high(nearest) {
                if !(1..6).contains(&(i - left)) || !(1..6).contains(&(j - top)) {
                    return None;
                }
                let near = |offset: i32| cells[(k + offset) as usize];
                let (tx, ty) = ((u as f64 + 0.5) - i as f64, (v as f64 + 0.5) - j as f64);
                if edge {
                    let matches = |offset| {
                        let q = near(offset);
                        high(q) && q >> 8 == nearest >> 8
                    };
                    let dx = if tx >= ty { 1 } else { -1 };
                    let dy = if 1. - tx >= ty { -1 } else { 1 };
                    if !(matches(dx) && matches(-dx * 7) || matches(dy) && matches(dy * 7)) {
                        return Some(true);
                    }
                } else {
                    let step = match (1. - tx <= ty, tx >= ty) {
                        (true, true) => 1,
                        (true, false) => 7,
                        (false, true) => -7,
                        (false, false) => -1,
                    };
                    let h = if tx >= 0.5 { 1 } else { -1 };
                    let t = if ty >= 0.5 { 7 } else { -7 };
                    if !high(near(step)) && (!high(near(h + t)) || !high(near(h) | near(t))) {
                        return Some(true);
                    }
                }
            }
            1.
        } else {
            let (l, m) = (u.floor() as i32 - left, v.floor() as i32 - top);
            if !(0..6).contains(&l) || !(0..6).contains(&m) {
                return None;
            }
            let start = (l + 7 * m) as usize;
            let smooth = |t: f32| (3. - 2. * t) * (t * t);
            let fx = smooth(u - u.floor());
            let at = |q: usize| COVERAGE[cells[q] as u8 as usize];
            let row = |q: usize| lerp(at(q), at(q + 1), fx);
            let cov = lerp(row(start), row(start + 7), smooth(v - v.floor()));
            if cov < if wood { 0.25 } else { 0.5 } {
                return Some(true);
            }
            cov
        };
        Some(nearest >> 8 == 0 && self.material(x, y, c) == 0)
    }
}

// Input: two permutations, regular scene band table, then 256-byte records
// [left, top, accent cell, 50-byte stencil, 7x7 packed samples]. Output is a
// native material ID per frame cell. No contact or clipping survives a call.
#[no_mangle]
pub extern "C" fn trap_mounts(center: i32, bands: u32, count: u32) -> u32 {
    let (n, count) = (bands as usize, count as usize);
    if !(1..=LIMIT).contains(&n) || !(1..=8192).contains(&count) || !matches!(center, 16384 | 17920)
    {
        return 0;
    }
    with_input(|data| {
        let start = 512 + 8 * (2 + FIELDS * n);
        if data.len() != start + STRIDE * count {
            return 0;
        }
        let (min, max, bands) = read_bands(&data[512..start], n);
        let field = Field {
            noise: &data[..512],
            bands: &bands[..n],
            min,
            max,
            center,
        };
        with_output(|out| {
            out.resize(count * AREA * 2, 0);
            for (job, dst) in data[start..]
                .chunks_exact(STRIDE)
                .zip(out.chunks_exact_mut(AREA * 2))
            {
                let x = i32::from_le_bytes(job[..4].try_into().unwrap());
                let y = i32::from_le_bytes(job[4..8].try_into().unwrap());
                if x.unsigned_abs() > 500000 || y.unsigned_abs() > 500000 {
                    return 0;
                }
                let accent = u16::from_le_bytes([job[8], job[9]]) as usize;
                let left = (x + center + 5).div_euclid(10) - 2;
                let top = (y + 7168 + 5).div_euclid(10) - 2;
                let mut cells = [0u32; CELLS];
                for (value, bytes) in cells.iter_mut().zip(job[60..].chunks_exact(4)) {
                    *value = u32::from_le_bytes(bytes.try_into().unwrap());
                }
                for (k, &mask) in job[10..60].iter().enumerate() {
                    let mut bits = mask;
                    while bits != 0 {
                        let p = k * 8 + bits.trailing_zeros() as usize;
                        bits &= bits - 1;
                        let (wx, wy) = (x + (p % SIDE) as i32, y + (p / SIDE) as i32);
                        match field.clear(&cells, left, top, wx, wy) {
                            Some(true) => {
                                let id = if p == accent {
                                    512
                                } else {
                                    field.material(wx, wy, 1.)
                                };
                                dst[p * 2..p * 2 + 2].copy_from_slice(&id.to_le_bytes());
                            }
                            Some(false) => {}
                            None => return 0,
                        }
                    }
                }
            }
            1
        })
    })
}
