//! Batch the chunk lookup on a physical mountain border. The middle of a
//! 512px chunk is farther than the largest displacement, so it is skipped.
//! The caller supplies the browser's exact sin and cos values for each axis.
use super::{lukki_contact::NOISE, scene_bands::edge_noise, with_input, with_output};

const NOISY: u32 = 1 << 24;
const SIZE: usize = 512;
const BYTES: usize = 9 * 8 + 2 * SIZE * 8;

#[inline]
fn side(p: usize) -> i32 {
    match p {
        0..=41 => -1,
        471.. => 1,
        _ => 0,
    }
}

// Resolve against a 3x3 stencil. The first different neighbour decides
// whether to displace, even when a later neighbour would allow noise.
#[inline]
fn displace(c: &[u32; 9], x: i32, y: i32) -> bool {
    if c[4] & NOISY == 0 {
        return false;
    }
    for index in [
        4 + x.min(0),
        4 + y.min(0) * 3,
        4 + x.max(0),
        4 + y.max(0) * 3,
        4 + x + y * 3,
    ] {
        let other = c[index as usize];
        if other != c[4] {
            return other & NOISY != 0;
        }
    }
    false
}

#[no_mangle]
pub extern "C" fn mountain_edges(sx: i32, sy: i32, blend_w: u32, blend_h: u32, stub: u32) -> u32 {
    if sx & 511 != 0
        || sy & 511 != 0
        || sx.unsigned_abs() > 500000
        || !(0..48 * 512).contains(&sy)
        || blend_w > 42
        || blend_h > 512
        || stub > 16384
    {
        return 0;
    }
    with_input(|input| {
        if input.len() != BYTES {
            return 0;
        }
        let mut colors = [0u32; 9];
        let mut owners = [0u32; 9];
        for (i, pair) in input[..72].chunks_exact(8).enumerate() {
            colors[i] = u32::from_le_bytes(pair[..4].try_into().unwrap());
            owners[i] = u32::from_le_bytes(pair[4..].try_into().unwrap());
            if colors[i] >= 2 * NOISY || owners[i] > 16384 {
                return 0;
            }
        }
        let mut axes = [0.; 2 * SIZE];
        for (value, b) in axes.iter_mut().zip(input[72..].chunks_exact(8)) {
            *value = f64::from_le_bytes(b.try_into().unwrap());
            if !(value.abs() <= 30.) {
                return 0;
            }
        }
        let mut noisy = [false; 9];
        for (i, item) in noisy.iter_mut().enumerate() {
            *item = displace(&colors, i as i32 % 3 - 1, i as i32 / 3 - 1);
        }
        with_output(|out| {
            for row in 0..SIZE {
                let y = (sy + row as i32) as f64;
                let v = side(row);
                for (start, end, u) in [(0, 42, -1), (42, 471, 0), (471, 512, 1)] {
                    if v == 0 && u == 0 {
                        continue;
                    }
                    let wobble = noisy[(4 + u + v * 3) as usize];
                    if !wobble
                        && (start >= blend_w as usize || row >= blend_h as usize || stub == 0)
                    {
                        continue;
                    }
                    for col in start..end {
                        let mut i = 4;
                        if wobble {
                            let x = (sx + col as i32) as f64;
                            let delta = edge_noise(&NOISE, x * 0.05, y * 0.05) * 11.;
                            let cx = ((axes[SIZE + row] + delta + x) as i32 >> 9) - (sx >> 9);
                            let cy = ((axes[col] + delta + y) as i32 >> 9) - (sy >> 9);
                            if cx.abs() > 1 || cy.abs() > 1 {
                                return 0;
                            }
                            let resolved = (4 + cx + 3 * cy) as usize;
                            if colors[resolved] & NOISY != 0 {
                                i = resolved;
                            }
                        }
                        let owner = if colors[i] == colors[4]
                            && col < blend_w as usize
                            && row < blend_h as usize
                        {
                            stub
                        } else {
                            owners[i]
                        };
                        if owner > 0 {
                            let pos = (owner - 1) << 18 | (row * SIZE + col) as u32;
                            out.extend_from_slice(&pos.to_le_bytes());
                        }
                    }
                }
            }
            1
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_quiet_left_neighbour_precedes_a_noisy_vertical_neighbour() {
        let mut c = [NOISY | 1; 9];
        c[1] = NOISY | 2;
        c[3] = 3;
        assert!(!displace(&c, -1, -1));
        assert!(displace(&c, 0, -1));
        assert!(!displace(&c, 1, 1));
        assert_eq!(mountain_edges(1, 0, 41, 0, 1), 0);
    }
}
