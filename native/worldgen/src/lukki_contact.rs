//! Point tests against the original 1:10 Wang samples. The three rainforest
//! biomes share noise, band thresholds and the rare water test. Only their
//! soil and sand names differ. Room stamps take precedence in the caller.
use super::{pyramid, scene_bands};

// PERM_CLASSIC followed by PERM_CUSTOM from engine_resolve/engine_data.js.
pub(super) const NOISE: [u8; 512] = [
    151, 160, 137, 91, 90, 15, 131, 13, 201, 95, 96, 53, 194, 233, 7, 225, 140, 36, 103, 30, 69,
    142, 8, 99, 37, 240, 21, 10, 23, 190, 6, 148, 247, 120, 234, 75, 0, 26, 197, 62, 94, 252, 219,
    203, 117, 35, 11, 32, 57, 177, 33, 88, 237, 149, 56, 87, 174, 20, 125, 136, 171, 168, 68, 175,
    74, 165, 71, 134, 139, 48, 27, 166, 77, 146, 158, 231, 83, 111, 229, 122, 60, 211, 133, 230,
    220, 105, 92, 41, 55, 46, 245, 40, 244, 102, 143, 54, 65, 25, 63, 161, 1, 216, 80, 73, 209, 76,
    132, 187, 208, 89, 18, 169, 200, 196, 135, 130, 116, 188, 159, 86, 164, 100, 109, 198, 173,
    186, 3, 64, 52, 217, 226, 250, 124, 123, 5, 202, 38, 147, 118, 126, 255, 82, 85, 212, 207, 206,
    59, 227, 47, 16, 58, 17, 182, 189, 28, 42, 223, 183, 170, 213, 119, 248, 152, 2, 44, 154, 163,
    70, 221, 153, 101, 155, 167, 43, 172, 9, 129, 22, 39, 253, 19, 98, 108, 110, 79, 113, 224, 232,
    178, 185, 112, 104, 218, 246, 97, 228, 251, 34, 242, 193, 238, 210, 144, 12, 191, 179, 162,
    241, 81, 51, 145, 235, 249, 14, 239, 107, 49, 192, 214, 31, 181, 199, 106, 157, 184, 84, 204,
    176, 115, 121, 50, 45, 127, 4, 150, 254, 138, 236, 205, 93, 222, 114, 67, 29, 24, 72, 243, 141,
    128, 195, 78, 66, 215, 61, 156, 180, 23, 125, 161, 52, 103, 117, 70, 37, 247, 101, 203, 169,
    124, 126, 44, 123, 152, 238, 145, 45, 171, 114, 253, 10, 192, 136, 4, 157, 249, 30, 35, 72,
    175, 63, 77, 90, 181, 16, 96, 111, 133, 104, 75, 162, 93, 56, 66, 240, 8, 50, 84, 229, 49, 210,
    173, 239, 141, 1, 87, 18, 2, 198, 143, 57, 225, 160, 58, 217, 168, 206, 245, 204, 199, 6, 73,
    60, 20, 230, 211, 233, 94, 200, 88, 9, 74, 155, 33, 15, 219, 130, 226, 202, 83, 236, 42, 172,
    165, 218, 55, 222, 46, 107, 98, 154, 109, 67, 196, 178, 127, 158, 13, 243, 65, 79, 166, 248,
    25, 224, 115, 80, 68, 51, 184, 128, 232, 208, 151, 122, 26, 212, 105, 43, 179, 213, 235, 148,
    146, 89, 14, 195, 28, 78, 112, 76, 250, 47, 24, 251, 140, 108, 186, 190, 228, 170, 183, 139,
    39, 188, 244, 246, 132, 48, 119, 144, 180, 138, 134, 193, 82, 182, 120, 121, 86, 220, 209, 3,
    91, 241, 149, 85, 205, 150, 113, 216, 31, 100, 41, 164, 177, 214, 153, 231, 38, 71, 185, 174,
    97, 201, 29, 95, 7, 92, 54, 254, 191, 118, 34, 221, 131, 11, 163, 99, 234, 81, 227, 147, 156,
    176, 17, 142, 69, 12, 110, 62, 27, 255, 0, 194, 59, 116, 242, 252, 19, 21, 187, 53, 207, 129,
    64, 135, 61, 40, 167, 237, 102, 223, 106, 159, 197, 189, 215, 137, 36, 32, 22, 5,
];

// A cell is a gray byte or an explicit material ID above the gray range.
const MATERIAL: u16 = 256;
const WOOD: u16 = MATERIAL + 34;
const WATER: u16 = MATERIAL + 56;
const DARKNESS: u16 = MATERIAL + 70;
const INHERITED: u16 = 1 << 15;
const OUTSIDE: u16 = u16::MAX;

// Rock walls have no Wang samples. At a rainforest boundary the game
// displaces the chunk lookup using physical coordinates, including the
// 8-pixel drift per parallel world in NG+. See chunk_wobble.js.
pub(super) fn wall(table: &[u8], width: i32, sx: i32, sy: i32) -> bool {
    let at = |cx: i32, cy: i32| {
        let chunk = cy.clamp(0, 47) * width + cx.rem_euclid(width);
        let start = chunk as usize * 16 + 4;
        table[start..start + 4] == [255; 4]
    };
    let (cx, cy) = (sx >> 9, sy >> 9);
    let side = |p: i32| match p & 511 {
        0..=41 => -1,
        471..=511 => 1,
        _ => 0,
    };
    let (a, b) = (side(sx), side(sy));
    let hit = at(cx, cy);
    if (a == 0 || at(cx + a, cy) == hit)
        && (b == 0 || at(cx, cy + b) == hit)
        && (a == 0 || b == 0 || at(cx + a, cy + b) == hit)
    {
        return hit;
    }
    let (x, y) = (sx as f64, sy as f64);
    let noise = scene_bands::edge_noise(&NOISE, x * 0.05, y * 0.05) * 11.;
    let u = (y * 0.005).sin() * 30. + noise;
    let v = (x * 0.005).cos() * 30. + noise;
    at((u + x) as i32 >> 9, (v + y) as i32 >> 9)
}

#[inline]
pub(super) fn cell(rgb: u32) -> u16 {
    if rgb == (rgb & 255) * 0x010101 {
        return rgb as u8 as u16;
    }
    match rgb {
        0x708040 => MATERIAL + 334,
        0xaf8040 => MATERIAL + 333,
        0x413f24 => WOOD,
        0x2f554c => WATER,
        0x563e66 => DARKNESS,
        _ => 0, // spawn trigger
    }
}

const COVERAGE: [f32; 256] = {
    let mut table = [0.; 256];
    let mut i = 0;
    while i < table.len() {
        let c = i as f32 * (1. / 255.);
        table[i] = (c + c + c) / 3.;
        i += 1;
    }
    table
};

// Chunk n begins at trunc(n * 512 / 10). These are the first and last
// columns or rows where a four-neighbour vote might cross a region seam.
#[inline]
pub(super) fn seam(x: usize, y: usize) -> bool {
    let edge = |v: usize| !(10..502).contains(&((v * 10 + 9) & 511));
    edge(x) || edge(y)
}

#[inline]
fn vote(a: u16, b: u16, c: u16, d: u16) -> u16 {
    let painted = |v| (MATERIAL..INHERITED).contains(&v);
    if painted(b) && a == b {
        return b;
    }
    if painted(c) && (c == a || c == b) {
        return c;
    }
    if painted(d) && (d == a || d == b || d == c) {
        return d;
    }
    [a, b, c, d].into_iter().find(|&v| painted(v)).unwrap_or(0)
}

// A blank sample at a boundary inherits from its own toroidal source,
// before any neighbouring chunk is copied into the global lattice.
#[inline]
pub(super) fn seam_cell(region: &[u8], width: usize, offset: usize) -> u16 {
    let row = width * 3;
    if row == 0
        || offset < row * 4
        || offset % 3 != 0
        || offset >= region.len()
        || region.len() % row != 0
    {
        return OUTSIDE;
    }
    let data = &region[4 * row..];
    let p = offset - 4 * row;
    let x = p % row;
    let read =
        |i: usize| cell((data[i] as u32) << 16 | (data[i + 1] as u32) << 8 | data[i + 2] as u32);
    let left = if x == 0 { p + row - 3 } else { p - 3 };
    let right = if x + 3 == row { p + 3 - row } else { p + 3 };
    let up = if p < row {
        p + data.len() - row
    } else {
        p - row
    };
    let down = if p + row >= data.len() {
        p + row - data.len()
    } else {
        p + row
    };
    INHERITED | vote(read(left), read(right), read(up), read(down))
}

#[inline]
fn coverage(v: u16) -> f32 {
    if v < MATERIAL {
        COVERAGE[v as usize]
    } else if v < INHERITED || v == OUTSIDE {
        1.
    } else {
        0.
    }
}

// Blank samples take the first material to win the four-neighbour vote.
// Reading the original cells makes the result independent of query order.
#[inline]
fn material(grid: &[u16; 1024], x: i32, y: i32) -> u16 {
    if (x | y) < 0 || x >= 32 || y >= 32 {
        return OUTSIDE;
    }
    let k = (x + y * 32) as usize;
    let v = grid[k];
    if v >= INHERITED && v != OUTSIDE {
        return v & !INHERITED;
    }
    if v != 0 || x == 0 || x == 31 || y == 0 || y == 31 {
        return v;
    }
    vote(grid[k - 1], grid[k + 1], grid[k - 32], grid[k + 32])
}

/// The window origin is the unwrapped grid coordinate. Warping and density
/// both use the absolute parallel-world phase, even on 64-chunk maps.
#[inline]
pub(super) fn solid(grid: &[u16; 1024], left: i32, top: i32, x: i32, y: i32, center: i32) -> bool {
    let (sx, sy) = (x + center, y + 7168);
    let (nx, ny) = (
        (sx + 5).div_euclid(10) - left,
        (sy + 5).div_euclid(10) - top,
    );
    // The bound in pyramid::uniform proves a 3x3 blank neighbourhood
    // stays below the air threshold after warping. Skip its noise calls.
    if (1..31).contains(&nx) && (1..31).contains(&ny) {
        let p = (nx + 32 * ny) as usize;
        let row = |k: usize| grid[k - 1] | grid[k] | grid[k + 1];
        if (row(p) | row(p - 32) | row(p + 32)) == 0 {
            return false;
        }
    }
    let base = material(grid, nx, ny);
    if base == OUTSIDE {
        return true;
    }
    let (scale, threshold) = if base == WOOD {
        (0.01, 0.25)
    } else {
        (1., 0.5)
    };
    let (u, v) = pyramid::lookup(&NOISE, sx, sy, scale);
    let i = u.floor() as i32 - left;
    let j = v.floor() as i32 - top;
    if (i | j) < 0 || i >= 31 || j >= 31 {
        return true;
    }
    let k = (i + j * 32) as usize;
    let smooth = |t: f32| (3. - 2. * t) * (t * t);
    let fx = smooth(u - u.floor());
    let fy = smooth(v - v.floor());
    let row = |k: usize| pyramid::lerp(coverage(grid[k]), coverage(grid[k + 1]), fx);
    let cov = pyramid::lerp(row(k), row(k + 32), fy);
    if cov < threshold {
        return false;
    }
    let m = material(grid, i + i32::from(fx >= 0.5), j + i32::from(fy >= 0.5));
    if m >= MATERIAL {
        return m != WATER && m != DARKNESS;
    }

    // Lush soil starts at 0.7. The water band precedes sand at 0.86.
    let d = pyramid::density(&NOISE, x, y, cov) as f64;
    if !(0.7..1.65).contains(&d) {
        return false;
    }
    if !(0.86..1.2).contains(&d) {
        return true;
    }
    let water = scene_bands::polka(
        (x as f64 * 0.0214286) as f32,
        (y as f64 * 0.0214286) as f32,
        0.0428571,
        0.864286,
        0.157143,
        true,
    );
    water as f64 <= 0.371429
}
