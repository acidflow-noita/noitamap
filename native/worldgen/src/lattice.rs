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
    let (coverage, materials) = out.split_at_mut(n * 4);
    let mut source = vec![0_u16; n];
    const INV_255: f32 = 1.0 / 255.0;
    for ((pixel, cov), value) in rgb
        .chunks_exact(3)
        .zip(coverage.chunks_exact_mut(4))
        .zip(&mut source)
    {
        let key = u32::from_be_bytes([0, pixel[0], pixel[1], pixel[2]]);
        if key == 0 {
            continue;
        }
        let id = colors.ids[colors.slot(key)];
        if id == SPAWN {
            continue;
        }
        *value = id;
        let v: f32 = match id {
            0 => {
                // Preserve the game's intermediate rounding at each step.
                let g = pixel[1] as f32 * INV_255;
                let b = pixel[2] as f32 * INV_255;
                ((g + b) + b) / 3.0
            }
            1 => -1.0,
            _ => 1.0,
        };
        cov.copy_from_slice(&v.to_le_bytes());
    }
    // Read only the snapshot above. In-place propagation changes corridors.
    let mut column = 0;
    for (i, dest) in materials.chunks_exact_mut(2).enumerate() {
        let mut value = source[i];
        if value == 0 && coverage[i * 4 + 3] == 0 {
            // The smallest non-zero density is 1/765, so its top byte is
            // nonzero. Zero coverage is always positive zero here.
            let left = if column == 0 { i + width - 1 } else { i - 1 };
            let right = if column + 1 == width {
                i + 1 - width
            } else {
                i + 1
            };
            let above = if i < width { i + n - width } else { i - width };
            let below = if i + width >= n {
                i + width - n
            } else {
                i + width
            };
            value = vote(source[left], source[right], source[above], source[below]);
        }
        dest.copy_from_slice(&value.to_le_bytes());
        column += 1;
        if column == width {
            column = 0;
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
