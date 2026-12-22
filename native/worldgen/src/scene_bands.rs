//! Full-coverage pixel scenes. Keep the same rounding points and band order
//! as engine_resolve/band_select.js. The caller supplies the actual VM tables.
use super::{
    pyramid::{density_at_warp, lerp, lookup, nearest, smooth},
    with_input, with_output,
};

// ComputeMagicValueFromDoubles uses the same permutation as density's
// float32 simplex but different gradients, scale, floor and precision.
#[inline]
fn magic(perm: &[u8], x: f32, y: f32) -> f32 {
    edge_noise(perm, x as f64, y as f64) as f32
}

#[inline]
pub(super) fn edge_noise(perm: &[u8], x: f64, y: f64) -> f64 {
    const S: f64 = 0.3660254037844386;
    const T: f64 = 0.21132486540518713;
    const GRAD: [(f64, f64); 12] = [
        (1., 1.),
        (-1., 1.),
        (1., -1.),
        (-1., -1.),
        (1., 0.),
        (-1., 0.),
        (1., 0.),
        (-1., 0.),
        (0., 1.),
        (0., -1.),
        (0., 1.),
        (0., -1.),
    ];
    let s = (x + y) * S;
    let (i, j) = ((x + s).floor(), (y + s).floor());
    let t = (i + j) * T;
    let (u, v) = (x - (i - t), y - (j - t));
    let (i, j) = (i as i32, j as i32);
    let a = i32::from(u > v);
    let b = 1 - a;
    let corner = |x: f64, y: f64, col: i32, row: i32| {
        let t = 0.5 - x * x - y * y;
        if t < 0. {
            return 0.;
        }
        let h = perm[perm[row as u8 as usize].wrapping_add(col as u8) as usize];
        let (dx, dy) = GRAD[h as usize % 12];
        (dy * y + dx * x) * t * t * t * t
    };
    let c0 = corner(u, v, i, j);
    let c1 = corner(u - a as f64 + T, v - b as f64 + T, i + a, j + b);
    let c2 = corner(u - 1. + T * 2., v - 1. + T * 2., i + 1, j + 1);
    (c1 + c0 + c2) * 70.
}

#[inline]
pub(super) fn polka(x: f32, y: f32, lo: f64, hi: f64, prob: f64, boxed: bool) -> f32 {
    let wrap = |c: f32| c - (c * f32::from_bits(0x3c66c2b4)).floor() * 71.;
    let (cx, cy) = (x.floor(), y.floor());
    let a = wrap(cx) + 26.;
    let b = wrap(cy) + 161.;
    let base = (b * b) * (a * a);
    let hash = |bits| {
        let v = base * f32::from_bits(bits);
        v - v.floor()
    };
    if prob <= hash(0x3a84cd4e) as f64 {
        return 0.;
    }
    let radius = (((hi - lo) as f32 * hash(0x3aa32fcf)) as f64 + lo) as f32;
    if radius <= 0. {
        return 0.;
    }
    let s = 2. / radius;
    let axis = |t, h| {
        let d: f32 = (s - 2.) * h + (t * s - (s - 1.));
        d * d
    };
    let dx = axis(x - cx, hash(0x3a89ce48));
    let dy = axis(y - cy, hash(0x3acbdc41));
    let d = if boxed { dy * dy + dx * dx } else { dy + dx };
    let u = (1. - d).max(0.);
    u * u * u
}

pub(super) const FIELDS: usize = 15;
pub(super) const LIMIT: usize = 8;
pub(super) type Band = [f64; FIELDS];

#[inline]
pub(super) fn select(
    data: &[u8],
    bands: &[Band],
    x: i32,
    y: i32,
    d: f32,
    min: f64,
    max: f64,
) -> u16 {
    if !(min <= d as f64 && d as f64 <= max) {
        return 0;
    }
    let (x, y) = (x as f64, y as f64);
    for &[id, start, end, flags, px, py, sx, sy, ox, oy, lo, hi, prob, rmin, rmax] in bands {
        let flags = flags as u8;
        let value = if flags & 1 != 0 {
            d + magic(data, (x * px) as f32, (y * py) as f32)
        } else {
            d
        };
        if !(start <= value as f64 && (value as f64) < end) {
            continue;
        }
        if flags & 6 != 0 {
            let rx = ((x * sx) as f32 as f64 + ox) as f32;
            let ry = ((y * sy) as f32 as f64 + oy) as f32;
            let accepts = |n: f32| rmin < n as f64 && n as f64 <= rmax;
            // The two rare tests are pure and both must pass. The
            // inexpensive polka hash rules out most perlin calls.
            if flags & 4 != 0 && !accepts(polka(rx, ry, lo, hi, prob, flags & 8 != 0)) {
                continue;
            }
            if flags & 2 != 0 && !accepts(magic(data, rx, ry)) {
                continue;
            }
        }
        return id as u16;
    }
    0
}

pub(super) fn read_bands(bytes: &[u8], n: usize) -> (f64, f64, [Band; LIMIT]) {
    let mut fields = bytes
        .chunks_exact(8)
        .map(|b| f64::from_le_bytes(b.try_into().unwrap()));
    let (min, max) = (fields.next().unwrap(), fields.next().unwrap());
    let mut bands = [[0.; FIELDS]; LIMIT];
    for row in &mut bands[..n] {
        for v in row {
            *v = fields.next().unwrap();
        }
    }
    (min, max, bands)
}

/// Two permutations, density limits, band records (all doubles), then
/// one byte per stencil site. Only code 1 requests a material decision.
#[no_mangle]
pub extern "C" fn scene_bands(
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    count: u32,
    center: i32,
    left: i32,
    top: i32,
    cols: u32,
) -> u32 {
    let (w, h, n) = (width as usize, height as usize, count as usize);
    if !(1..=LIMIT).contains(&n)
        || !(1..=1024).contains(&w)
        || !(1..=1024).contains(&h)
        || x.unsigned_abs() > 500000
        || y.unsigned_abs() > 500000
    {
        return 0;
    }
    with_input(|data| {
        let start = 512 + 8 * (2 + n * FIELDS);
        let end = start + w * h;
        if data.len() < end
            || cols > 128
            || center.unsigned_abs() > 32768
            || left.unsigned_abs() > 60000
            || top.unsigned_abs() > 60000
        {
            return 0;
        }
        let mat = &data[end..];
        let cols = cols as usize;
        if (cols == 0 && !mat.is_empty())
            || (cols != 0 && (mat.is_empty() || mat.len() % (cols * 2) != 0))
        {
            return 0;
        }
        let (min, max, bands) = read_bands(&data[512..start], n);
        // Cache the exact value-noise interpolation in density(). At
        // .035 frequency even a 1024-pixel row spans at most 37 cells.
        let perm = &data[256..512];
        let first = ((x as f64 * 0.035) as f32).floor() as i32;
        let mut horizontal = [(0usize, 0.0); 1024];
        for (i, item) in horizontal[..w].iter_mut().enumerate() {
            let u = ((x + i as i32) as f64 * 0.035) as f32;
            *item = ((u.floor() as i32 - first) as usize, smooth(u - u.floor()));
        }
        let columns = horizontal[w - 1].0 + 2;
        with_output(|out| {
            out.resize(2 * w * h, 0);
            for (j, row) in data[start..end].chunks_exact(w).enumerate() {
                let v = ((y + j as i32) as f64 * 0.07) as f32;
                let iy = v.floor() as i32 as u8;
                let fy = smooth(v - v.floor());
                let mut vertical = [0f32; 38];
                for (k, value) in vertical[..columns].iter_mut().enumerate() {
                    let h = perm[(first + k as i32) as u8 as usize].wrapping_add(iy);
                    *value = lerp(
                        perm[h as usize] as f32 / 255.,
                        perm[h.wrapping_add(1) as usize] as f32 / 255.,
                        fy,
                    );
                }
                for (i, &cell) in row.iter().enumerate() {
                    if cell != 1 {
                        continue;
                    }
                    let (k, fx) = horizontal[i];
                    let warp = ((lerp(vertical[k], vertical[k + 1], fx) - 0.5) * 2.) * 15.5;
                    let (wx, wy) = (x + i as i32, y + j as i32);
                    let mut id = 0;
                    if cols != 0 {
                        let (cx, cy) = lookup(data, wx + center, wy + 7168, 1.);
                        let u = (nearest(cx) - left) as usize;
                        let v = (nearest(cy) - top) as usize;
                        if u >= cols || v >= mat.len() / (cols * 2) {
                            return 0;
                        }
                        let off = (v * cols + u) * 2;
                        id = u16::from_le_bytes([mat[off], mat[off + 1]]).saturating_sub(1);
                    }
                    if id == 0 {
                        let d = density_at_warp(data, wx, wy, 1., warp);
                        id = select(data, &bands[..n], wx, wy, d, min, max);
                    }
                    let k = 2 * (j * w + i);
                    out[k..k + 2].copy_from_slice(&id.to_le_bytes());
                }
            }
            1
        })
    })
}
