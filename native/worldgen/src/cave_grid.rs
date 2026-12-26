//! Deterministic surface modifier stages, in game draw order. The hills
//! and winter "beginning down" pass uses live game state beyond the seed
//! and remains outside both the offline reference and this kernel.
use super::{carve, generate, Draws, H, W};
use crate::{with_input, with_output};
use std::cell::RefCell;

struct FirstPass {
    start: u32,
    end: u32,
    grid: Vec<f32>,
}
thread_local! {
    // Desert and pyramid start alike, as do hills and winter. Keep at most
    // two immutable first passes. Later stamps must have a private surface.
    static FIRST: RefCell<[Option<FirstPass>; 2]> = const { RefCell::new([None, None]) };
}

fn initial(rng: &mut Draws, profile: usize) -> Vec<f32> {
    FIRST.with(|cell| {
        let mut slots = cell.borrow_mut();
        let slot = &mut slots[profile];
        if let Some(saved) = slot {
            if saved.start == rng.0 {
                rng.0 = saved.end;
                return saved.grid.clone();
            }
        }
        let start = rng.0;
        let mut grid = vec![1.; (W * H) as usize];
        if profile == 0 {
            generate(rng, &mut grid, [10, 30], [1, 3], [0, 4]);
        } else {
            generate(rng, &mut grid, [50, 100], [7, 12], [2, 7]);
        }
        *slot = Some(FirstPass {
            start,
            end: rng.0,
            grid: grid.clone(),
        });
        grid
    })
}

// Squared radial falloff blends into the existing value. A radius at most
// one instead takes the minimum of the center and target.
fn stamp(grid: &mut [f32], x: i32, y: i32, r: f32, value: f32) {
    if r <= 1. {
        carve::<false>(grid, x, y, r, value);
        return;
    }
    let r2 = r * r;
    let radius = (r as f64 + 0.5) as i32;
    for dy in (-radius).max(-y)..=radius.min(H - 1 - y) {
        for dx in (-radius).max(-x)..=radius.min(W - 1 - x) {
            let d = (dx * dx + dy * dy) as f32;
            if d <= r2 {
                let t = (r2 - d) / r2;
                let cell = &mut grid[((y + dy) * W + x + dx) as usize];
                *cell += (value - *cell) * (t * t);
            }
        }
    }
}

fn hills(rng: &mut Draws, grid: &mut [f32], max: i32, winter: bool) {
    for _ in 0..rng.range(0, max) {
        let start = (H as f32 * 0.1 * rng.f()) as i32;
        let x = rng.range(5, W - 5);
        let mut radius = rng.between(1., if winter { 10. } else { 5. });
        let mut target = 1.5;
        let mut end = start + rng.range(15, 25);
        if rng.roll(20.) {
            target = rng.between(1.5, 1.75);
            end = start;
        }
        for y in start..=end {
            stamp(grid, x, y, radius, target);
            radius += rng.between(0.5, 1.);
            if rng.roll(50.) {
                target *= rng.between(0.97, 1.);
            }
        }
    }
    let n = if winter {
        rng.range(20, 55)
    } else {
        rng.range(5, 15)
    };
    for _ in 0..n {
        let y = rng.range(25, H - 5);
        let x = rng.range(5, W - 5);
        let target = rng.between(if winter { 1.5 } else { 1. }, 3.);
        let radius = rng.between(1., 10.);
        stamp(grid, x, y, radius, target);
    }
}

fn openings(rng: &mut Draws, grid: &mut [f32]) {
    let dir = if rng.roll(50.) { -1. } else { 1. };
    for (sign, lo, hi) in [(dir, 3.5, 35.), (-dir, 25., 75.)] {
        let mut x = rng.between(lo, hi) * sign + (W / 2) as f32;
        let mut y = 0.0f32;
        let steps = rng.range(120, 200);
        let mut radius = rng.between(1., 4.);
        let mut depth = rng.between(0.1, 0.2);
        let mut drift = rng.between(1.25, 3.5) * sign;
        for _ in 0..steps {
            let target = rng.between(0.75, 1.) * depth;
            let r = rng.between(0.65, 1.) * radius;
            carve::<false>(grid, x as i32, y as i32, r, target);
            y += rng.between(0.95, 1.05);
            depth *= rng.between(0.99, 1.);
            radius = (rng.between(0.5, 1.5) * radius).clamp(0.75, 4.);
            drift = (drift + rng.between(-0.25, 0.25)).clamp(-2.5, 2.5);
            x += drift;
            if rng.roll(5.) {
                // One selection and two placement draws share this stream.
                rng.next();
                rng.next();
                rng.next();
            }
        }
    }
}

/// The input holds triples of structure count bounds and a template flag.
/// Only the draw count for each placement affects the following openings.
#[no_mangle]
pub extern "C" fn cave_grid(state: u32, profile: u32, mountains: u32) -> u32 {
    if !(1..=0x7fff_ffff).contains(&state) || profile > 1 || mountains > 15 {
        return 0;
    }
    with_input(|data| {
        if data.len() > 97 || data.first() != Some(&1) || (data.len() - 1) % 3 != 0 {
            return 0;
        }
        let mut rng = Draws(state);
        let mut grid = initial(&mut rng, profile as usize);
        hills(&mut rng, &mut grid, mountains as i32, profile == 1);
        for record in data[1..].chunks_exact(3) {
            let (lo, hi, template) = (record[0], record[1], record[2]);
            if lo > hi || hi > 48 || template > 1 {
                return 0;
            }
            let count = rng.range(lo as i32, hi as i32);
            for _ in 0..count * (4 + template as i32) {
                rng.next();
            }
        }
        openings(&mut rng, &mut grid);
        with_output(|out| {
            out.reserve(grid.len() * 4);
            for cell in grid {
                out.extend_from_slice(&cell.to_le_bytes());
            }
            rng.0
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn handles_clipped_stamps_and_separates_two_profiles() {
        let mut dots = vec![1.; (W * H) as usize];
        carve::<false>(&mut dots, -1, 0, 0.5, 0.);
        stamp(&mut dots, 0, 0, 0.5, 2.);
        assert_eq!(dots[0], 1.);
        stamp(&mut dots, 0, 0, 2., 2.);
        assert_eq!(dots[0], 2.);
        assert_eq!(dots[1], 1.5625);
        assert_eq!(dots[2], 1.);
        let a = initial(&mut Draws(71), 0);
        let b = initial(&mut Draws(71), 1);
        assert_ne!(a, b);
        assert_eq!(initial(&mut Draws(71), 0), a);
    }
}
