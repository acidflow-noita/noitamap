//! Resolve material samples for the pyramid ceiling and edge decals. This
//! mirrors Telescope's topology-2 resolver, with the same float32 rounding.
//! The caller still owns biome edges, the material bands, and the RNG draws.
use super::{with_input, with_output};

const TILE: usize = 64;
const AREA: usize = TILE * TILE;
const ROWS: usize = 510;
const TABLE: usize = 512 + AREA * 6;

#[inline]
fn float(bytes: &[u8], i: usize) -> f32 {
    f32::from_le_bytes(bytes[i..i + 4].try_into().unwrap())
}

#[inline]
fn simplex(perm: &[u8], x: f32, y: f32) -> f32 {
    const S: f32 = 0.3660253882408142;
    const T: f32 = 0.21132487058639526;
    let s = (x + y) * S;
    let skew_floor = |v: f32| v as i32 - i32::from(v <= 0.);
    let i = skew_floor(x + s);
    let j = skew_floor(y + s);
    let t = (i + j) as f32 * T;
    let u = x - (i as f32 - t);
    let v = y - (j as f32 - t);
    let a = i32::from(u > v);
    let b = 1 - a;
    let corner = |x: f32, y: f32, col: i32, row: i32| {
        let t = 0.5 - x * x - y * y;
        if t < 0. {
            return 0.;
        }
        let g = perm[perm[row as u8 as usize].wrapping_add(col as u8) as usize] & 7;
        let (a, b) = if g < 4 { (x, y) } else { (y, x) };
        let a = if g & 1 == 0 { a } else { -a };
        let b = b * if g & 2 == 0 { 2. } else { -2. };
        let t = t * t;
        (a + b) * (t * t)
    };
    let c0 = corner(u, v, i, j);
    let c1 = corner(u - a as f32 + T, v - b as f32 + T, i + a, j + b);
    let c2 = corner(u - 1. + T * 2., v - 1. + T * 2., i + 1, j + 1);
    (c1 + c0 + c2) * 40.
}

#[inline]
pub(super) fn lerp(a: f32, b: f32, t: f32) -> f32 {
    (b - a) * t + a
}

#[inline]
pub(super) fn smooth(t: f32) -> f32 {
    (((6. * t - 15.) * t + 10.) * t) * t * t
}

#[inline]
fn noise<const GRADIENT: bool>(perm: &[u8], x: f32, y: f32) -> f32 {
    let dx = x - x.floor();
    let dy = y - y.floor();
    let ix = x.floor() as i32 as u8;
    let iy = y.floor() as i32 as u8;
    let value = |ix: u8, iy: u8, fx: f32, fy: f32| {
        let h = perm[perm[ix as usize].wrapping_add(iy) as usize];
        if GRADIENT {
            const VX: [f32; 8] = [-1., 1., 0., 0., -1., -1., 1., 1.];
            const VY: [f32; 8] = [0., 0., -1., 1., -1., 1., -1., 1.];
            let i = (h & 7) as usize;
            fy * VY[i] + fx * VX[i]
        } else {
            h as f32 / 255.
        }
    };
    let a = lerp(
        value(ix, iy, dx, dy),
        value(ix, iy.wrapping_add(1), dx, dy - 1.),
        smooth(dy),
    );
    let next = ix.wrapping_add(1);
    let b = lerp(
        value(next, iy, dx - 1., dy),
        value(next, iy.wrapping_add(1), dx - 1., dy - 1.),
        smooth(dy),
    );
    let r = lerp(a, b, smooth(dx));
    if GRADIENT {
        r
    } else {
        (r - 0.5) * 2.
    }
}

#[inline]
pub(super) fn lookup(data: &[u8], x: i32, y: i32, scale: f32) -> (f32, f32) {
    let gx = ((x as f64 + 0.5) * 0.1) as f32;
    let gy = ((y as f64 + 0.5) * 0.1) as f32;
    if scale <= 0. {
        return (gx, gy);
    }
    let amp = simplex(
        data,
        (x as f64 * 0.13715) as f32,
        (y as f64 * 0.13717) as f32,
    ) * 0.45
        + 0.1;
    let px = x as f32 * (1. / 9.);
    let py = y as f32 * (1. / 9.);
    let du = noise::<false>(&data[256..], px, py) * (amp * scale);
    let dv = noise::<true>(&data[256..], py, px) * (((1. - amp) * 0.33 + 0.111) * scale);
    (
        du + (gx - gx.floor()) + gx.floor(),
        gy.floor() + (dv + (gy - gy.floor())),
    )
}

#[inline]
pub(super) fn density(data: &[u8], x: i32, y: i32, coverage: f32) -> f32 {
    let warp = noise::<false>(
        &data[256..],
        (x as f64 * 0.035) as f32,
        (y as f64 * 0.07) as f32,
    ) * 15.5;
    density_at_warp(data, x, y, coverage, warp)
}

#[inline]
pub(super) fn density_at_warp(data: &[u8], x: i32, y: i32, coverage: f32, warp: f32) -> f32 {
    let t = (coverage - 0.5) * 0.5;
    let n = simplex(
        data,
        (x as f32 + warp) * 0.0489275,
        (y as f32 + warp) * 0.0489275,
    );
    (n * (t * t * 5.35 * 0.95) + coverage).max(0.5)
}

#[inline]
pub(super) fn nearest(value: f32) -> i32 {
    let t = value - value.floor();
    value.floor() as i32 + i32::from((3. - 2. * t) * (t * t) >= 0.5)
}

struct Grid<'a> {
    data: &'a [u8],
    left: i32,
    top: i32,
    count: usize,
}

impl Grid<'_> {
    #[inline]
    fn cov(&self, x: i32, y: i32) -> f32 {
        float(self.data, 512 + (x + y * TILE as i32) as usize * 4)
    }
    #[inline]
    fn mat(&self, x: i32, y: i32) -> i32 {
        let i = 512 + AREA * 4 + (x + y * TILE as i32) as usize * 2;
        u16::from_le_bytes([self.data[i], self.data[i + 1]]) as i32 - 1
    }
    #[inline]
    fn coverage(&self, mode: f32, gx: f32, gy: f32) -> f32 {
        if mode == 0. {
            let x = gx.floor() as i32 - self.left;
            let y = gy.floor() as i32 - self.top;
            let smooth = |t: f32| (3. - 2. * t) * (t * t);
            let fx = smooth(gx - gx.floor());
            let fy = smooth(gy - gy.floor());
            return lerp(
                lerp(self.cov(x, y), self.cov(x + 1, y), fx),
                lerp(self.cov(x, y + 1), self.cov(x + 1, y + 1), fx),
                fy,
            );
        }
        let xp = gx as f64 + 0.5;
        let x = xp.floor() as i32 - self.left;
        let yp = gy as f64 + 0.5;
        let y = yp.floor() as i32 - self.top;
        if self.cov(x, y) > 0.5 {
            return 1.;
        }
        let fx = xp - xp.floor();
        let fy = yp - yp.floor();
        let active = |dx, dy| self.cov(x + dx, y + dy) >= 0.5;
        let hit = if mode == 1. {
            let (fx, fy) = (fx as f32, fy as f32);
            let (nx, ny) = match (fx >= fy, 1. - fx <= fy) {
                (true, true) => (1, 0),
                (true, false) => (0, -1),
                (false, true) => (0, 1),
                (false, false) => (-1, 0),
            };
            let dx = if fx >= 0.5 { 1 } else { -1 };
            let dy = if fy >= 0.5 { 1 } else { -1 };
            active(nx, ny) || (active(dx, dy) && (active(dx, 0) || active(0, dy)))
        } else {
            let m = self.mat(x, y);
            let same = |dx, dy| {
                active(dx, 0)
                    && active(0, dy)
                    && self.mat(x + dx, y) == m
                    && self.mat(x, y + dy) == m
            };
            let dx = if fx >= fy { 1 } else { -1 };
            let d = if 1. - fx >= fy { -1 } else { 1 };
            same(dx, -dx) || same(d, d)
        };
        if hit {
            1.
        } else {
            0.
        }
    }

    #[inline]
    fn params(&self, id: i32) -> (f32, f32, f32) {
        let i = TABLE
            + (if id > 0 && (id as usize) < self.count {
                id as usize
            } else {
                0
            }) * 12;
        (
            float(self.data, i),
            float(self.data, i + 4),
            float(self.data, i + 8),
        )
    }

    // Rows with the same unwarped nearest cell use
    // the same parameters. Bound the entire warped footprint before doing
    // any noise work. A simplex corner contributes at most
    // 40*sqrt(5)*r*(.5-r²)^4 < .824. The three corners are .816 apart,
    // so at least two have r >= .408 and each contributes < .452.
    // Thus |simplex| < 1.8 and |amp| < .911. Gradient noise is <= 1
    // since each interpolated axis has weighted absolute distance
    // t+(1-2t)*smooth(t) <= .5. Including rounding, |du| < .92 and
    // |dv| < .69. At +/- .45 initial phase, nearest stays within 1.
    fn uniform(&self, cx: i32, cy: i32) -> Option<f32> {
        let id = self.mat(cx, cy);
        let (scale, threshold, mode) = self.params(id);
        if !(0.0..=1.).contains(&scale) || !(mode == 0. || mode == 1. || mode == 2.) {
            return None;
        }
        let cov = self.cov(cx, cy);
        if cov != 0. && cov != 1. {
            return None;
        }
        let air = cov < threshold;
        // At threshold .5, three by three uniform zeroes still resolve
        // as air even if every exterior cell is full. Outside weights
        // are <= smooth(.38)+smooth(.15) < .4. For full coverage this
        // proves solidity too, but not density, so require an explicit ID.
        let narrow = mode == 0. && scale > 0.55 && threshold == 0.5 && (air || id > 0);
        // At scale <= .55 even floor/ceil stay within one cell.
        // Modes 1/2 immediately accept a full nearest cell.
        let radius = if (mode == 0. && scale <= 0.55) || (mode != 0. && cov == 1.) {
            1
        } else {
            2
        };
        for y in cy - radius..=cy + radius {
            for x in cx - radius..=cx + radius {
                let edge = (x - cx).abs() > 1 || (y - cy).abs() > 1;
                let value = self.cov(x, y);
                if narrow && edge {
                    if !(0.0..=1.).contains(&value) {
                        return None;
                    }
                } else if value != cov || (!air && !edge && self.mat(x, y) != id) {
                    return None;
                }
            }
        }
        if air {
            Some(0.)
        } else if id > 0 {
            Some(-(id as f32))
        } else if cov > 0. {
            Some(cov)
        } else {
            None
        }
    }

    // Negative means an explicit material, zero is air, and positive values
    // are the exact density to resolve through the original biome bands.
    fn sample<const EDGE: bool>(&self, x: i32, y: i32, center: i32) -> Option<f32> {
        let sx = x + center;
        let sy = y + 7168;
        // At integer world pixels the initial, unwarped coordinate has
        // fractions .05, .15, ... .95. None can round across a half-cell
        // on these maps, even in a parallel world at the capture limit.
        let id = self.mat(
            (sx + 5).div_euclid(10) - self.left,
            (sy + 5).div_euclid(10) - self.top,
        );
        let (scale, threshold, mode) = self.params(id);
        if !(0.0..=if EDGE { 3.5 } else { 1.0 }).contains(&scale)
            || !(mode == 0. || mode == 1. || mode == 2.)
        {
            return None;
        }
        let (gx, gy) = lookup(self.data, sx, sy, scale);
        let cx = nearest(gx) - self.left;
        let cy = nearest(gy) - self.top;
        if !(2..62).contains(&cx) || !(2..62).contains(&cy) {
            return None;
        }
        let cov = self.coverage(mode, gx, gy);
        if cov < threshold {
            return Some(0.);
        }
        let resolved = self.mat(cx, cy);
        if resolved > 0 {
            return Some(-(resolved as f32));
        }
        Some(density(self.data, x, y, cov))
    }
}

/// Input order: both 256-byte permutations, 64x64 coverage (f32), the
/// matching material IDs (u16), per-material scale/threshold/mode triples
/// (f32), and absolute candidate columns (i32). Each result is one f32
/// in scanline order, so the caller can retain native row-ordered draws.
#[no_mangle]
pub extern "C" fn pyramid_samples(x0: i32, y0: i32, center: i32, count: u32, columns: u32) -> u32 {
    let cols = columns as usize;
    let count = count as usize;
    if !(1..=64).contains(&cols)
        || !(1..=1024).contains(&count)
        || !matches!(center, 16384 | 17920)
        || !(-53760..53760).contains(&x0)
        || !(-7168..17408).contains(&y0)
    {
        return 0;
    }
    with_input(|data| {
        let start = TABLE + 12 * count;
        if data.len() != start + cols * 4 {
            return 0;
        }
        let grid = Grid {
            data,
            left: (x0 + center).div_euclid(10) - 6,
            top: (y0 + 7168).div_euclid(10) - 6,
            count,
        };
        with_output(|out| {
            out.resize(cols * ROWS * 4, 0);
            for col in 0..cols {
                let at = start + 4 * col;
                let x = i32::from_le_bytes(data[at..at + 4].try_into().unwrap());
                if !(x0..x0 + 512).contains(&x) {
                    return 0;
                }
                let cx = (x + center + 5).div_euclid(10) - grid.left;
                let mut first = 0;
                while first < ROWS {
                    let sy = y0 + 7168 + first as i32 + 5;
                    let cy = sy / 10 - grid.top;
                    let end = (first + 10 - (sy % 10) as usize).min(ROWS);
                    let uniform = grid.uniform(cx, cy);
                    for row in first..end {
                        let y = y0 + row as i32;
                        let value = match uniform {
                            Some(v) if v > 0. => density(data, x, y, v),
                            Some(v) => v,
                            None => match grid.sample::<false>(x, y, center) {
                                Some(v) => v,
                                None => return 0,
                            },
                        };
                        let i = 4 * (col + row * cols);
                        out[i..i + 4].copy_from_slice(&value.to_le_bytes());
                    }
                    first = end;
                }
            }
            1
        })
    })
}

// The worker shares a 64x64 sample window between its 32px cache blocks.
// The pyramid path conservatively declines unusual warp scales. The larger
// local margin here also covers the three table entries above scale one.
const BLOCK: usize = 32;
#[no_mangle]
pub extern "C" fn edge_samples(
    x: i32,
    y: i32,
    center: i32,
    left: i32,
    top: i32,
    params: u32,
) -> u32 {
    let count = params as usize;
    if !(1..=1024).contains(&count)
        || !matches!(center, 16384 | 17920)
        || x.unsigned_abs() > 500000
        || y.unsigned_abs() > 500000
        || left.unsigned_abs() > 60000
        || top.unsigned_abs() > 60000
    {
        return 0;
    }
    // Verify the initial unwarped lookup of every cell fits the window.
    // Grid::sample separately checks the final warped coordinate.
    let dx = (x + center + 5).div_euclid(10) - left;
    let dy = (y + 7168 + 5).div_euclid(10) - top;
    if !(2..58).contains(&dx) || !(2..58).contains(&dy) {
        return 0;
    }
    with_input(|data| {
        if data.len() != TABLE + count * 12 {
            return 0;
        }
        let grid = Grid {
            data,
            left,
            top,
            count,
        };
        with_output(|out| {
            out.resize(BLOCK * BLOCK * 4, 0);
            // Each unwarped lattice cell supplies up to 10x10 pixels.
            // Reuse the pyramid footprint proof once per such rectangle.
            // At a window edge, retain sample's post-warp range check.
            let mut row = 0;
            while row < BLOCK {
                let sy = y + 7168 + 5 + row as i32;
                let cy = sy.div_euclid(10) - top;
                let bottom = BLOCK.min(row + 10 - sy.rem_euclid(10) as usize);
                let mut col = 0;
                while col < BLOCK {
                    let sx = x + center + 5 + col as i32;
                    let cx = sx.div_euclid(10) - left;
                    let right = BLOCK.min(col + 10 - sx.rem_euclid(10) as usize);
                    let uniform = if (3..61).contains(&cx) && (3..61).contains(&cy) {
                        grid.uniform(cx, cy)
                    } else {
                        None
                    };
                    for j in row..bottom {
                        let start = (j * BLOCK + col) * 4;
                        let end = (j * BLOCK + right) * 4;
                        let bytes = &mut out[start..end];
                        match uniform {
                            Some(value) if value <= 0. => {
                                let word = value.to_le_bytes();
                                for dst in bytes.chunks_exact_mut(4) {
                                    dst.copy_from_slice(&word);
                                }
                            }
                            _ => {
                                for (k, dst) in bytes.chunks_exact_mut(4).enumerate() {
                                    let wx = x + (col + k) as i32;
                                    let wy = y + j as i32;
                                    let material = match uniform {
                                        Some(cov) => density(data, wx, wy, cov),
                                        None => match grid.sample::<true>(wx, wy, center) {
                                            Some(v) => v,
                                            None => return 0,
                                        },
                                    };
                                    dst.copy_from_slice(&material.to_le_bytes());
                                }
                            }
                        }
                    }
                    col = right;
                }
                row = bottom;
            }
            1
        })
    })
}
