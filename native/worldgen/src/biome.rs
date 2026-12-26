//! Biome layout rules shared with the two Telescope generators.
//! The caller supplies the decoded and gamma-corrected RGBA template.
//! Keep the order of all draws, including ranges with only one outcome.
//!
//! Derived from noita-telescope biome_generator.js. MIT License
//! Copyright (c) 2026 Lymm
//!
//! Permission is hereby granted, free of charge, to any person obtaining a copy
//! of this software and associated documentation files (the "Software"), to deal
//! in the Software without restriction, including without limitation the rights
//! to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
//! copies of the Software, and to permit persons to whom the Software is
//! furnished to do so, subject to the following conditions:
//!
//! The above copyright notice and this permission notice shall be included in all
//! copies or substantial portions of the Software.
//!
//! THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//! IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//! FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//! AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//! LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
//! OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
//! SOFTWARE.

use super::{nolla::NollaPrng, with_input, with_output};

const HEIGHT: usize = 48;
const STATIC_WIDTH: usize = 70;
const WIDTH: usize = 64;
const ORB_COLORS: [u32; 11] = [
    0xffc88f5f, 0xffc08082, 0xffffd102, 0xffffd104, 0xffffd108, 0xffffd109, 0xffffd110, 0xffffd103,
    0xffffd105, 0xffffd106, 0xffffd107,
];
const CLASSIC: u32 = 1;
const VM: u32 = 2;

#[inline]
fn roll(rng: &mut NollaPrng, low: i32, high: i32) -> i32 {
    // Next is in (0,1) for every attainable coordinate seed. Perform the
    // truncation on the nonnegative span before adding a signed lower bound.
    low + (f64::from(high + 1 - low) * rng.next_f64()) as i32
}

#[derive(Clone, Copy)]
struct Palette {
    coal: u32,
    collapsed: u32,
    fungal: u32,
    excavation: u32,
    snow: u32,
    hiisi: u32,
    jungle: [u32; 2],
    vault: u32,
    sand: u32,
    wand: u32,
    crypt: u32,
}

fn palette(rng: &mut NollaPrng, ng: u32, nightmare: bool) -> Palette {
    const DEFAULT: [u32; 13] = [
        0xffd56517, 0xffd56517, 0xffe861f0, 0xff124445, 0xff1775d5, 0xff0046ff, 0xffa08400,
        0xff808000, 0xff008000, 0xffe1cd32, 0xff0080a8, 0xff006c42, 0xff786c42,
    ];
    const TOWER: [u32; 10] = [
        0xff3d3e37, 0xff3d3e37, 0xff3d3e3b, 0xff3d3e38, 0xff3d3e39, 0xff3d3e3a, 0xff3d3e3c,
        0xff3d3e3c, 0xff3d3e3d, 0xff3d3e3e,
    ];
    let mut colors = DEFAULT;
    let mut crypt = colors[12];
    if ng > 0 && ng % 3 == 0 {
        // The shuffle uses the regular palette even for a Tower level. Its
        // tenth entry supplies the crypt. Sand and wand retain their defaults.
        for i in (1..colors.len()).rev() {
            colors.swap(i, roll(rng, 0, i as i32) as usize);
        }
        crypt = colors[9];
    } else if ng > 0 && ng % 2 == 0 {
        colors[..9].copy_from_slice(&TOWER[..9]);
        crypt = TOWER[9];
    }
    colors[9] = DEFAULT[9];
    colors[11] = DEFAULT[11];
    if nightmare {
        colors[0] = 0xffd57917;
        colors.swap(0, 3);
    } else if roll(rng, 0, 100) < 35 {
        colors.swap(0, 1);
    }
    for (a, b) in [(2, 3), (4, 5), (6, 7), (9, 2), (11, 9)] {
        if roll(rng, 0, 100) < 35 {
            colors.swap(a, b);
        }
    }
    Palette {
        coal: colors[0],
        collapsed: colors[1],
        fungal: colors[2],
        excavation: colors[3],
        snow: colors[4],
        hiisi: colors[5],
        jungle: [colors[6], colors[7]],
        vault: colors[8],
        sand: colors[9],
        wand: colors[11],
        crypt,
    }
}

struct Painter<'a> {
    grid: &'a mut [[u8; 4]],
    rng: NollaPrng,
    clamp_before_step: bool,
}

impl Painter<'_> {
    #[inline]
    fn paint(&mut self, x: i32, y: i32, color: u32) {
        if (x as usize) < WIDTH && (y as usize) < HEIGHT {
            self.grid[y as usize * WIDTH + x as usize] = color.to_le_bytes();
        }
    }

    // All rectangles consume two extension draws even with a zero margin.
    fn room(&mut self, bounds: [i32; 4], margin: i32, top: u32, bottom: Option<u32>) {
        let [x, y, w, h] = bounds;
        let x0 = x - roll(&mut self.rng, 0, margin);
        let x1 = x + w + roll(&mut self.rng, 0, margin);
        let lower = y + 1;
        let upper = y + h - 2;
        let mut edge = if bottom.is_some() {
            roll(&mut self.rng, lower, upper)
        } else {
            y + h
        };
        for col in x0..x1 {
            for row in y..y + h {
                self.paint(
                    col,
                    row,
                    if row < edge {
                        top
                    } else {
                        bottom.unwrap_or(top)
                    },
                );
            }
            if bottom.is_some() {
                edge = (edge + roll(&mut self.rng, -1, 1)).clamp(lower, upper);
            }
        }
    }

    fn tunnel(&mut self, mut x: i32, mut y: i32, direction: i32, color: u32, jitter: i32) {
        if roll(&mut self.rng, 0, 100) >= 65 {
            return;
        }
        let min = if jitter > 0 {
            y += roll(&mut self.rng, 0, jitter);
            5
        } else {
            4
        };
        let len = roll(&mut self.rng, min, 50);
        for step in 1..=len {
            self.paint(x, y, color);
            let forward = step < 5 || roll(&mut self.rng, 0, 100) < 75;
            x = (x + if forward { direction } else { -direction }).clamp(2, 62);
            self.paint(x, y, color);
            // VM Nightmare also clamps before the step at positive NG levels.
            if self.clamp_before_step {
                y = y.clamp(17, 45);
            }
            if step > 3 {
                y += if roll(&mut self.rng, 0, 100) < 65 {
                    1
                } else {
                    -1
                };
            }
            if !self.clamp_before_step {
                y = y.clamp(17, 45);
            }
            if step > 6 {
                for (dx, dy) in [(-1, 0), (1, 0), (0, -1), (0, 1)] {
                    if roll(&mut self.rng, 0, 100) < 35 {
                        self.paint(x + dx, y + dy, color);
                    }
                }
            }
        }
    }

    fn terrain(&mut self, ng: u32, nightmare: bool) {
        let colors = palette(&mut self.rng, ng, nightmare);
        if ng > 0 && ng % 7 == 0 {
            let old = self.grid[5 * WIDTH + 16];
            let new =
                [0xffcc9944u32, 0xffd6d8e3, 0xff33e311][((ng / 7) % 3) as usize].to_le_bytes();
            for p in self.grid.iter_mut() {
                if *p == old {
                    *p = new;
                }
            }
        }
        for (y, color, jitter) in [
            (15, colors.fungal, 0),
            (18, colors.fungal, 0),
            (20, colors.wand, 5),
            (27, colors.sand, 6),
        ] {
            self.tunnel(27, y, -1, color, jitter);
            self.tunnel(35, y, 1, color, jitter);
        }
        self.room([32, 14, 3, 2], 0, colors.coal, None);
        self.room([28, 15, 4, 1], 1, colors.collapsed, None);
        if nightmare {
            self.room([28, 17, 4, 4], 2, colors.snow, None);
            self.room([28, 22, 7, 4], 3, colors.hiisi, None);
        } else {
            self.room([28, 17, 4, 2], 2, colors.excavation, None);
            self.room([28, 20, 7, 6], 3, colors.snow, Some(colors.hiisi));
        }
        self.room([28, 27, 7, 4], 4, colors.jungle[0], Some(colors.jungle[1]));
        self.room([28, 29, 7, 5], 4, colors.jungle[1], Some(colors.vault));
        if !nightmare {
            self.room([29, 35, 11, 3], 0, colors.crypt, None);
        }
        if ng > 0 && ng % 5 == 0 {
            let left = roll(&mut self.rng, 2, 6);
            let right = roll(&mut self.rng, 1, 4);
            self.room([23, 15, left, 25], 0, 0xff3d3d3d, None);
            self.room([37 - right, 16, right, 22], 0, 0xff3d3d3d, None);
        }
    }

    fn orbs(&mut self, ng: u32, nightmare: bool, out: &mut [u32]) {
        // Keep RNG order even for Hell's forced row at NG+3 or NG+25 and above.
        const FIXED: [(i32, i32); 7] = [
            (51, 11),
            (33, 11),
            (12, 19),
            (51, 19),
            (31, 45),
            (14, 42),
            (52, 45),
        ];
        const RANGES: [(i32, i32, i32, i32); 9] = [
            (10, 18, 5, 2),
            (49, 17, 5, 3),
            (27, 44, 9, 2),
            (12, 40, 6, 3),
            (51, 41, 4, 5),
            (58, 34, 5, 5),
            (40, 21, 9, 11),
            (17, 21, 7, 8),
            (1, 24, 7, 9),
        ];
        for (i, word) in out.iter_mut().enumerate() {
            let (x, y) = if nightmare || i < 2 {
                FIXED[i]
            } else {
                let (x, y, dx, dy) = RANGES[i - 2];
                let col = x + roll(&mut self.rng, 0, dx);
                let row = y + roll(&mut self.rng, 0, dy);
                (
                    col,
                    if i == 4 && (ng == 3 || ng >= 25) {
                        47
                    } else {
                        row
                    },
                )
            };
            self.paint(x, y, ORB_COLORS[i]);
            *word = x as u32 | ((y as u32) << 16);
        }
        self.paint(44, 43, 0xff50eed7);
        self.room([35, 38, 5, 2], 0, 0xff14eed7, None);
        self.paint(37, 40, 0xff14eed7);
        self.paint(38, 40, 0xff14eed7);
    }
}

/// Input is one 70x48 RGBA plane for regular NG0, 64x48 otherwise.
/// Output consists of opaque ARGB u32 planes (map, heaven, hell) followed
/// by 0, 7 or 11 packed chunk positions ordered as in the reference.
#[no_mangle]
pub extern "C" fn biome_layout(seed: u32, ng: u32, mode: u32) -> u32 {
    with_output(|out| {
        with_input(|input| {
            let plain = mode == 0 && ng == 0;
            let nightmare = mode != 0 && ng == 0;
            let width = if plain { STATIC_WIDTH } else { WIDTH };
            let cells = width * HEIGHT;
            let count = if plain {
                0
            } else if nightmare {
                7
            } else {
                11
            };
            if mode > VM
                || input.len() != cells * 4
                || out.try_reserve_exact((3 * cells + count) * 4).is_err()
            {
                return 0;
            }
            // Work in the output plane directly. Each BGRA quadruplet is an
            // opaque ARGB word on the little-endian WebAssembly target.
            out.resize(input.len(), 0);
            let grid = out.as_chunks_mut::<4>().0;
            for (dst, &[r, g, b, _]) in grid.iter_mut().zip(input.as_chunks::<4>().0) {
                *dst = [b, g, r, 255];
            }
            let mut orbs = [0u32; 11];
            if !plain {
                let mut painter = Painter {
                    grid,
                    rng: NollaPrng::seeded(seed.wrapping_add(ng), 4573, 4621),
                    clamp_before_step: mode == VM || (mode == CLASSIC && nightmare),
                };
                painter.terrain(ng, nightmare);
                painter.orbs(ng, nightmare, &mut orbs[..count]);
            }
            for row in [0, HEIGHT - 1] {
                let start = row * width * 4;
                for _ in 0..HEIGHT {
                    out.extend_from_within(start..start + width * 4);
                }
            }
            for orb in &orbs[..count] {
                out.extend_from_slice(&orb.to_le_bytes());
            }
            1
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{INPUT, OUTPUT};

    fn layout(seed: u32, ng: u32, mode: u32) -> Vec<u32> {
        let width = if mode == 0 && ng == 0 {
            STATIC_WIDTH
        } else {
            WIDTH
        };
        INPUT.with(|cell| *cell.borrow_mut() = vec![0; 4 * width * HEIGHT]);
        assert_eq!(biome_layout(seed, ng, mode), 1);
        OUTPUT.with(|cell| {
            cell.borrow()
                .as_chunks::<4>()
                .0
                .iter()
                .copied()
                .map(u32::from_le_bytes)
                .collect()
        })
    }

    #[test]
    fn signed_random_steps_match_the_browser_prng() {
        let mut rng = NollaPrng::seeded(0, 4573, 4621);
        assert_eq!(rng.state(), 1_101_380_395);
        assert_eq!(roll(&mut rng, 0, 0), 0);
        // The zero-width margin consumed the first draw. Rounding toward
        // zero after adding -1 would lose a third of the upward moves.
        let sequence: [i32; 11] = std::array::from_fn(|_| roll(&mut rng, -1, 1));
        assert_eq!(sequence, [-1, -1, 0, 0, -1, 1, -1, 1, 1, 0, -1]);
    }

    #[test]
    fn fork_specific_cave_limits_and_vertical_repetition() {
        let n = WIDTH * HEIGHT;
        let standard = layout(3, 1, 0);
        let legacy = layout(3, 1, CLASSIC);
        let vm = layout(3, 1, VM);
        assert_eq!(legacy, standard);
        assert_eq!(vm[15 * WIDTH + 41], 0xffe861f0);
        assert_eq!(vm[47 * WIDTH + 8], 0xffe1cd32);
        assert_eq!(legacy[15 * WIDTH + 41], 0xff000000);
        assert_eq!(legacy[47 * WIDTH + 8], 0xff000000);
        assert_eq!(vm[3 * n..], legacy[3 * n..]);
        for row in vm[2 * n..3 * n].chunks_exact(WIDTH) {
            assert_eq!(row, &vm[n - WIDTH..n]);
        }
        let fixed = layout(3, 0, VM);
        assert_eq!(fixed, layout(3, 0, CLASSIC));
        assert_eq!(fixed.len(), 3 * n + 7);
        assert_eq!(fixed[3 * n + 4], 31 | (45 << 16));
    }

    #[test]
    fn wrapped_seed_forced_hell_row_and_protected_cells() {
        let n = WIDTH * HEIGHT;
        let result = layout(u32::MAX, 3, 0);
        let positions = [
            (51, 11),
            (33, 11),
            (10, 18),
            (51, 20),
            (33, 47),
            (16, 42),
            (55, 41),
            (59, 37),
            (48, 26),
            (23, 25),
            (2, 27),
        ];
        assert_eq!(result.len(), 3 * n + positions.len());
        for (i, (x, y)) in positions.into_iter().enumerate() {
            assert_eq!(result[3 * n + i], (x | y << 16) as u32);
            assert_eq!(result[y * WIDTH + x], ORB_COLORS[i]);
        }
        assert_eq!(result[43 * WIDTH + 44], 0xff50eed7);
        assert_eq!(result[40 * WIDTH + 38], 0xff14eed7);
        assert_eq!(result[3 * n - WIDTH + 33], ORB_COLORS[4]);
    }

    #[test]
    fn decline_bad_input_and_clear_previous_output() {
        assert!(!layout(0, 0, 0).is_empty());
        assert_eq!(biome_layout(0, 1, 0), 0);
        assert_eq!(crate::output_len(), 0);
        for n in [0, WIDTH * HEIGHT * 4 - 1, WIDTH * HEIGHT * 4 + 1] {
            INPUT.with(|cell| *cell.borrow_mut() = vec![0; n]);
            assert_eq!(biome_layout(0, 1, 0), 0);
        }
        assert!(!layout(0, 1, 0).is_empty());
        assert_eq!(biome_layout(0, 1, 3), 0);
        assert_eq!(crate::output_len(), 0);
    }
}
