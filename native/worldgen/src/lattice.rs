//! Convert a Wang region to the two planes sampled by the material shader.
//! Layout is RGB without the four padding rows. Coverage is little-endian
//! float32 followed by unsigned 16-bit (material + 1) for each cell.

use crate::{with_input, with_output, MAX_BYTES};

const BUCKETS: usize = 4096;
const EMPTY: u32 = u32::MAX;
const SPAWN: u16 = u16::MAX;

// There are fewer than 500 material colours. Use linear probing with an
// explicit full-key check. A collision cannot change a material decision.
#[derive(Clone)]
struct Palette {
    keys: [u32; BUCKETS],
    ids: [u16; BUCKETS],
}

impl Palette {
    const fn new() -> Self {
        Self {
            keys: [EMPTY; BUCKETS],
            ids: [0; BUCKETS],
        }
    }
    #[inline(always)]
    fn slot(&self, rgb: u32) -> usize {
        let mut pos = rgb.wrapping_mul(0x9e3779b1) as usize >> 20;
        while self.keys[pos] != EMPTY && self.keys[pos] != rgb {
            pos = (pos + 1) & (BUCKETS - 1);
        }
        pos
    }
}

thread_local! {
    static MATERIALS: std::cell::RefCell<Option<Palette>> = const { std::cell::RefCell::new(None) };
}

#[no_mangle]
pub extern "C" fn material_table() -> u32 {
    with_input(|input| {
        if input.is_empty() || input.len() % 8 != 0 || input.len() > 1024 * 8 {
            return 0;
        }
        let mut palette = Palette::new();
        for pair in input.chunks_exact(8) {
            let rgb = u32::from_le_bytes(pair[0..4].try_into().unwrap());
            let id = u32::from_le_bytes(pair[4..8].try_into().unwrap());
            if rgb > 0xff_ffff || id >= (SPAWN - 1) as u32 {
                return 0;
            }
            let p = palette.slot(rgb);
            palette.keys[p] = rgb;
            palette.ids[p] = id as u16 + 1;
        }
        MATERIALS.with(|m| m.replace(Some(palette)));
        1
    })
}

#[inline(always)]
fn vote(a: u16, b: u16, c: u16, d: u16) -> u16 {
    // The first nonzero value to reach two votes wins any tie. With
    // four voters, a different value cannot subsequently reach three.
    if b != 0 && a == b {
        return b;
    }
    if c != 0 && (a == c || b == c) {
        return c;
    }
    if d != 0 && (a == d || b == d || c == d) {
        return d;
    }
    if a != 0 {
        a
    } else if b != 0 {
        b
    } else if c != 0 {
        c
    } else {
        d
    }
}

fn planes(colors: &Palette, rgb: &[u8], width: usize, out: &mut [u8]) {
    let n = rgb.len() / 3;
    let height = n / width;
    let (coverage, materials) = out.split_at_mut(n * 4);
    // Only explicit materials can vote. Record their positions in
    // one bit per cell, with the last word of each row padded.
    let span = width.div_ceil(32);
    let mut sites = vec![0u32; span * height];
    // Most samples are grayscale. Precompute the exact f32 density once
    // per intensity. Negative entries defer to explicit materials or
    // biome spawns. Black stays empty even if mapped.
    let mut tones = [0.0f32; 256];
    const INV_255: f32 = 1.0 / 255.0;
    for (i, v) in tones.iter_mut().enumerate().skip(1) {
        let id = colors.ids[colors.slot(i as u32 * 0x010101)];
        let g = i as f32 * INV_255;
        *v = if id == 0 { ((g + g) + g) / 3.0 } else { -1.0 };
    }
    for (((row, coverage_row), material_row), marks) in rgb
        .chunks_exact(width * 3)
        .zip(coverage.chunks_exact_mut(width * 4))
        .zip(materials.chunks_exact_mut(width * 2))
        .zip(sites.chunks_exact_mut(span))
    {
        for (x, ((px, cov), value)) in row
            .chunks_exact(3)
            .zip(coverage_row.chunks_exact_mut(4))
            .zip(material_row.chunks_exact_mut(2))
            .enumerate()
        {
            if (px[0] == px[1]) & (px[1] == px[2]) {
                let tone = tones[px[1] as usize];
                if tone >= 0.0 {
                    cov.copy_from_slice(&tone.to_le_bytes());
                    continue;
                }
            }
            let key = u32::from_be_bytes([0, px[0], px[1], px[2]]);
            let id = colors.ids[colors.slot(key)];
            if id == SPAWN {
                continue;
            }
            let v: f32 = if id == 0 {
                // Preserve the game's intermediate rounding at every step.
                let g = px[1] as f32 * INV_255;
                let b = px[2] as f32 * INV_255;
                ((g + b) + b) / 3.0
            } else {
                value.copy_from_slice(&id.to_le_bytes());
                marks[x >> 5] |= 1 << (x & 31);
                if id == 1 {
                    -1.0
                } else {
                    1.0
                }
            };
            cov.copy_from_slice(&v.to_le_bytes());
        }
    }
    // Form the four-neighbour mask of each word. Carry the edge bits
    // into adjacent words and wrap at the actual width, not the padding.
    let left = |x: usize| if x == 0 { width - 1 } else { x - 1 };
    let right = |x: usize| if x + 1 == width { 0 } else { x + 1 };
    let up = |r: usize| if r == 0 { height - 1 } else { r - 1 };
    let down = |r: usize| if r + 1 == height { 0 } else { r + 1 };
    let final_bit = (width - 1) & 31;
    let last = span - 1;
    for (y, row) in sites.chunks_exact(span).enumerate() {
        let origin = y * width;
        let above = up(y);
        let below = down(y);
        for (k, &word) in row.iter().enumerate() {
            let mut targets =
                (word << 1) | (word >> 1) | sites[above * span + k] | sites[below * span + k];
            targets |= if k == 0 {
                row[last] >> final_bit
            } else {
                row[k - 1] >> 31
            };
            if k == last {
                targets = (targets | (row[0] << final_bit)) & (u32::MAX >> (31 - final_bit));
            } else {
                targets |= row[k + 1] << 31;
            }
            targets &= !word;
            while targets != 0 {
                let x = (k << 5) + targets.trailing_zeros() as usize;
                targets &= targets - 1;
                let cell = origin + x;
                // The smallest non-zero density is 1/765. Its high byte
                // is nonzero, and the only zero we store is positive.
                if coverage[cell * 4 + 3] != 0 {
                    continue;
                }
                // Newly voted IDs have zero coverage and must never
                // participate in later votes. This preserves the snapshot
                // without a second region-sized material plane.
                let source = |j: usize| {
                    if coverage[4 * j + 3] == 0 {
                        0
                    } else {
                        u16::from_le_bytes([materials[2 * j], materials[2 * j + 1]])
                    }
                };
                let result = vote(
                    source(origin + left(x)),
                    source(origin + right(x)),
                    source(above * width + x),
                    source(below * width + x),
                );
                materials[cell * 2..cell * 2 + 2].copy_from_slice(&result.to_le_bytes());
            }
        }
    }
}

#[no_mangle]
pub extern "C" fn material_region(width: u32, height: u32, spawn_count: u32) -> u32 {
    let w = width as usize;
    let h = height as usize;
    if w == 0 || h == 0 || w > 4096 || h > 4096 || w * h > MAX_BYTES / 6 || spawn_count > 1024 {
        return 0;
    }
    let Some(mut palette) = MATERIALS.with(|m| m.borrow().clone()) else {
        return 0;
    };
    with_input(|input| {
        let index = spawn_count as usize * 4;
        if input.len() != index + w * h * 3 {
            return 0;
        }
        let (spawns, rgb) = input.split_at(index);
        for color in spawns.chunks_exact(4) {
            let key = u32::from_le_bytes(color.try_into().unwrap());
            if key > 0xff_ffff {
                return 0;
            }
            let at = palette.slot(key);
            // An explicit material wins over a biome callback.
            if palette.keys[at] == EMPTY {
                palette.keys[at] = key;
                palette.ids[at] = SPAWN;
            }
        }
        with_output(|out| {
            out.resize(w * h * 6, 0);
            planes(&palette, rgb, w, out);
            1
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrap_at_real_edges_and_vote_only_from_original_cells() {
        let mut colors = Palette::new();
        for (rgb, id) in [(0xffffff, 1), (0x123456, 65534), (0x010203, SPAWN)] {
            let i = colors.slot(rgb);
            colors.keys[i] = rgb;
            colors.ids[i] = id;
        }
        for width in [1, 2, 3, 31, 32, 33, 63, 64, 65, 257] {
            for height in [1, 2, 3, 7] {
                let n = width * height;
                let mut rgb = vec![0u8; 3 * n];
                let mut initial = vec![0u16; n];
                for i in 0..n {
                    let color = match i % 17 {
                        0 => {
                            initial[i] = 65534;
                            [0x12, 0x34, 0x56]
                        }
                        3 => {
                            initial[i] = 1;
                            [255, 255, 255]
                        }
                        9 => [1, 2, 3],  // spawn marker
                        16 => [1, 0, 0], // density zero
                        _ => [0, 0, 0],
                    };
                    rgb[3 * i..3 * i + 3].copy_from_slice(&color);
                }
                let mut out = vec![0u8; n * 6];
                planes(&colors, &rgb, width, &mut out);
                for (i, bytes) in out[4 * n..].chunks_exact(2).enumerate() {
                    let mut expected = initial[i];
                    if expected == 0 {
                        let x = i % width;
                        let y = i / width;
                        expected = vote(
                            initial[y * width + (x + width - 1) % width],
                            initial[y * width + (x + 1) % width],
                            initial[((y + height - 1) % height) * width + x],
                            initial[((y + 1) % height) * width + x],
                        );
                    }
                    assert_eq!(
                        u16::from_le_bytes([bytes[0], bytes[1]]),
                        expected,
                        "{width}x{height} cell {i}"
                    );
                }
            }
        }
    }

    #[test]
    fn all_four_way_votes() {
        let ids = [0, 1, 29, 65534, 1337];
        for &a in &ids {
            for &b in &ids {
                for &c in &ids {
                    for &d in &ids {
                        let mut counts = std::collections::HashMap::new();
                        let (mut expected, mut count) = (0, 0);
                        for mat in [a, b, c, d] {
                            if mat != 0 {
                                let n = counts.entry(mat).or_insert(0);
                                *n += 1;
                                if *n > count {
                                    count = *n;
                                    expected = mat;
                                }
                            }
                        }
                        assert_eq!(vote(a, b, c, d), expected);
                    }
                }
            }
        }
    }
}
