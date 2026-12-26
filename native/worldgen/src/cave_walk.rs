//! First pass of the 512 × 256 surface modifier. The caller supplies
//! the scrambled MINSTD state and receives the exact state for the
//! subsequent passes. Draws use f64 except at the game's f32 conversions.
use crate::with_output;
#[path = "cave_grid.rs"]
mod grid;
const W: i32 = 512;
const H: i32 = 256;
const UNIT: f64 = 4.656612875e-10;

struct Draws(u32);
impl Draws {
    #[inline(always)]
    fn next(&mut self) -> f64 {
        // Fold a 46-bit product modulo 2^31 - 1. A zero remainder
        // retains the modulus as the generator's next state.
        let p = self.0 as u64 * 16807;
        let value = (p as u32 & 0x7fff_ffff) + (p >> 31) as u32;
        self.0 = if value > 0x7fff_ffff {
            value - 0x7fff_ffff
        } else {
            value
        };
        self.0 as f64 * UNIT
    }
    fn f(&mut self) -> f32 {
        self.next() as f32
    }
    fn range(&mut self, a: i32, b: i32) -> i32 {
        a + ((b - a + 1) as f64 * self.next()) as i32
    }
    fn between(&mut self, a: f32, b: f32) -> f32 {
        (b - a) * self.f() + a
    }
    fn roll(&mut self, threshold: f64) -> bool {
        self.next() * 101.0 < threshold
    }
}

fn carve<const TAPER: bool>(grid: &mut [f32], x: i32, y: i32, r: f32, target: f32) {
    if r <= 1.0 {
        if !(0..W).contains(&x) || !(0..H).contains(&y) {
            return;
        }
        let cell = &mut grid[(y * W + x) as usize];
        if target < *cell {
            *cell = target;
        }
        return;
    }
    let size = (r as f64 + 0.5) as i32;
    let squared = r * r;
    let f = y as f32 / 25.0;
    let square = f * f;
    let fourth = square * square;
    let taper = fourth * fourth;
    for dy in (-size).max(-y)..=size.min(H - 1 - y) {
        for dx in (-size).max(-x)..=size.min(W - 1 - x) {
            let distance = (dx * dx + dy * dy) as f32;
            if distance <= squared {
                let mut value = ((squared - distance) / squared) * (target - 1.0) + 1.0;
                if TAPER && y < 25 {
                    value = (value - 1.0) * taper + 1.0;
                }
                let cell = &mut grid[((y + dy) * W + x + dx) as usize];
                if value < *cell {
                    *cell = value;
                }
            }
        }
    }
}

struct Path {
    depth: f32,
    vertical: f32,
    reroll: f32,
    children: i32,
}
impl Path {
    fn walk(
        &mut self,
        rng: &mut Draws,
        grid: &mut [f32],
        x: i32,
        y: i32,
        steps: f32,
        mut direction: f32,
    ) {
        let uneven = rng.roll(50.0);
        let base = (2 + (rng.next() * 4.0) as i32) as f32 / 5.0;
        // Even a child with negative length consumes these draws.
        let start = rng.f() * 0.2 * base;
        let a = (rng.f() * 2.5 + 1.0) * base;
        let b = (rng.f() * 2.5 + 1.0) * base;
        let end = rng.f() * 0.2 * base;
        let (mut fx, mut fy) = (x as f32, y as f32);
        let (mut step, mut ticks) = (0, 0);
        while step as f32 <= steps {
            let (x, y) = (fx as i32, fy as i32);
            if !(0..W).contains(&x) || !(0..H).contains(&y) || self.depth <= 0.0 {
                break;
            }
            let t = step as f32 / steps;
            let depth = if t < 0.2 {
                t / 0.2 * self.depth
            } else if t > 0.6 {
                0.7 - (t - 0.6) / 0.6 * 0.7
            } else {
                self.depth + (t - 0.2) / f32::from_bits(0x3ecc_ccce) * (0.7 - self.depth)
            };
            let radius = if t < 0.3 {
                start + t / 0.3 * (a - start)
            } else if t > 0.6 {
                b + (t - 0.6) / 0.6 * (end - b)
            } else {
                a + (t - 0.3) / 0.3 * (b - a)
            };
            let mut target = (1.0 - depth) + (rng.f() * 0.35 - 0.25);
            if uneven {
                target *= rng.f() * f32::from_bits(0x3ea3_d70b) + 0.35;
            }
            carve::<true>(grid, x, y, radius, target.clamp(0.0, 1.0));
            fy += self.vertical;
            // A spawn consumes one choice and two position draws.
            // Both decisions compare single-precision values. The spawn
            // draw can round up to the threshold before comparison.
            if rng.f() < 0.05 {
                rng.next();
                rng.next();
                rng.next();
            }
            let mut drift = if rng.roll(25.0) { -1.0 } else { 0.0 };
            if rng.roll(25.0) {
                drift += 1.0;
            }
            fx += (rng.between(direction.min(0.0), direction.max(0.0)) + drift).clamp(-1.0, 1.0);
            ticks += 1;
            if ticks > 50 && self.reroll > rng.f() {
                direction = rng.f() * 2.0 - 1.0;
                ticks = 0;
            }
            if self.children > 0 && rng.f() * 100.0 < 2.0 {
                self.children -= 1;
                let length = (rng.f() * 50.0 - 50.0) + (steps - step as f32);
                // Children begin at the current disk, before horizontal drift.
                self.walk(rng, grid, x, y, length, -direction);
            }
            step += 1;
        }
    }
}

fn generate(
    rng: &mut Draws,
    grid: &mut [f32],
    caves: [i32; 2],
    entries: [i32; 2],
    extra: [i32; 2],
) {
    let count = rng.range(caves[0], caves[1]);
    let surface = rng.range(entries[0], entries[1]);
    let mut opened = 0;
    let mut previous = None;
    for i in 0..count {
        let mut depth = rng.between(0.2, 1.0);
        let (x, y) = if let Some((x, y)) = previous.take() {
            (
                x + rng.between(W as f32 * -0.01, W as f32 * 0.01) as i32,
                y + rng.between(H as f32 * 0.05, H as f32 * 0.25) as i32,
            )
        } else {
            let y = rng.between(H as f32 * 0.07, H as f32 * 0.33) as i32;
            let x = rng.between(5.0, (W - 5) as f32) as i32;
            if opened >= surface {
                (x, y)
            } else {
                // Spread uses a float division, the anchor an integer division.
                let spread = W as f32 / surface as f32 * 0.45;
                let x = (W / surface * i
                    + rng.between(-spread, spread) as i32
                    + rng.between(-spread, spread) as i32)
                    .clamp(5, W - 5);
                let y = (rng.next() * 6.0) as i32;
                depth *= match (rng.next() * 3.0) as i32 {
                    0 => rng.between(0.1, 0.5),
                    1 => rng.between(0.75, 1.0),
                    _ => rng.between(1.07, 1.2),
                };
                opened += 1;
                previous = Some((x, y));
                (x, y)
            }
        };
        rng.next();
        let remaining = (H - y) as f32;
        let mut length = rng.between(remaining * 0.15, remaining * 0.96);
        let direction = rng.f() * 2.0 - 1.0;
        let mut vertical = rng.f() * 0.4 + 0.1;
        if rng.roll(33.0) {
            vertical += 0.5;
        }
        let mut reroll = rng.f();
        let mut children = rng.range(0, 2);
        if rng.roll(10.0) {
            children += (rng.next() * 8.0) as i32;
        }
        if previous.is_some() {
            length = rng.between(remaining * 0.45, remaining * 0.96);
            rng.next();
            children += rng.range(extra[0], extra[1]);
            if rng.roll(20.0) {
                // Noita subtracts a truncated negative draw, adding 2..6 children.
                children += 2 + (rng.next() * 5.0) as i32;
            }
        }
        if rng.roll(50.0) {
            reroll = 0.0;
        }
        if rng.roll(50.0) {
            reroll *= reroll;
        }
        let mut path = Path {
            depth,
            vertical,
            reroll,
            children,
        };
        path.walk(rng, grid, x, y, length / vertical, direction * direction);
    }
}

#[no_mangle]
pub extern "C" fn cave_walk(state: u32, profile: u32) -> u32 {
    if !(1..=0x7fff_ffff).contains(&state) {
        return 0;
    }
    let mut rng = Draws(state);
    let mut grid = vec![1.0f32; (W * H) as usize];
    match profile {
        0 => generate(&mut rng, &mut grid, [10, 30], [1, 3], [0, 4]),
        1 => generate(&mut rng, &mut grid, [50, 100], [7, 12], [2, 7]),
        _ => return 0,
    }
    with_output(|out| {
        out.reserve(grid.len() * 4);
        for v in grid {
            out.extend_from_slice(&v.to_le_bytes());
        }
        rng.0
    })
}
