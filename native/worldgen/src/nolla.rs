//! Worker-local coordinate RNG for integer enemy sites. Both browser forks
//! apply the zero-product correction in build_scripts/vite-telescope-browser.ts.
//! Call seeded with world_seed.wrapping_add(ng_plus) and absolute coordinates.

const MODULUS: u32 = 2_147_483_647;

#[derive(Clone, Copy, Debug)]
pub(crate) struct NollaPrng(u32);

/// Both inputs are finite. With i32 coordinates the large-coordinate branch
/// stays below 2^59 and the quadratic branch below 2^49. Truncate toward
/// zero, then take the low word, matching JavaScript's unsigned right shift.
#[inline]
fn word(v: f64) -> u32 {
    (v as i64) as u32
}

#[inline]
fn mix(x: u32, y: u32, seed: u32) -> u32 {
    use core::num::Wrapping as W;
    let (mut a, mut b, mut c) = (W(x), W(y), W(seed));
    a = (a - b - c) ^ (c >> 13);
    b = (b - a - c) ^ (a << 8);
    c = (c - a - b) ^ (b >> 13);
    a = (a - b - c) ^ (c >> 12);
    b = (b - a - c) ^ (a << 16);
    c = (c - a - b) ^ (b >> 5);
    a = (a - b - c) ^ (c >> 3);
    b = (b - a - c) ^ (a << 10);
    ((c - a - b) ^ (b >> 15)).0
}

impl NollaPrng {
    #[inline]
    pub(crate) fn seeded(seed: u32, x: i32, y: i32) -> Self {
        let salt = seed ^ 0x9326_2e6f;
        let x = f64::from(x) + f64::from(salt & 4095);
        let y = f64::from(y) + f64::from((salt >> 12) & 4095);
        let ex = word(x * 134_217_727.0);
        let ey = if y.abs() >= 102_400.0 || x.abs() <= 1.0 {
            word(y * 134_217_727.0)
        } else {
            word(y * (y * 3483.328 + f64::from(ex)))
        };
        // Keep the two FP operations separate and in source order.
        let unit = f64::from(mix(ex, ey, seed)) / 4_294_967_295.0;
        let mut rng = Self((unit * 2_147_483_639.0 + 1.0) as u32);
        for _ in 0..=(seed & 3) {
            rng.advance();
        }
        rng
    }

    #[inline]
    fn advance(&mut self) {
        // Schrage's form of the fork's 16807 step. The intermediate
        // products fit signed 32 bits. Preserve the modulus as a fixed point.
        let hi = self.0 / 127_773;
        let lo = self.0 - hi * 127_773;
        let value = 16_807 * lo as i32 - 2_836 * hi as i32;
        self.0 = if value <= 0 {
            value + MODULUS as i32
        } else {
            value
        } as u32;
    }

    /// Table selection uses the value returned by Next().
    #[inline]
    pub(crate) fn next_f64(&mut self) -> f64 {
        self.advance();
        f64::from(self.0) / f64::from(MODULUS)
    }

    /// Count and offset draws use the separate enemyRoll multiplier.
    /// Apply the original f32 roundings at the caller's range arithmetic.
    #[inline]
    pub(crate) fn enemy_roll(&mut self) -> f64 {
        self.advance();
        f64::from(self.0) * 4.656612875e-10
    }

    #[inline]
    #[cfg(test)]
    pub(crate) fn state(&self) -> u32 {
        self.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // First states from both transformed production worker classes.
    #[test]
    fn coordinate_seed_boundaries() {
        let vectors = [
            // Salted y == 0, including the corrected zero word.
            (0, -3697, -610, 1_961_000_997),
            (0, -3695, -610, 16_807),
            // All four low-bit skip counts.
            (0, 0, 0, 1_455_599_309),
            (1, 0, 0, 275_022_572),
            (2, 0, 0, 1_828_719_726),
            (3, 0, 0, 446_569_069),
            // Both terms of the large-coordinate condition.
            (0, -3696, 101789, 285_343_422),
            (0, -3697, 101789, 649_294_012),
            (0, -3697, 101790, 1_904_738_334),
            (0, -3693, -103010, 1_490_883_801),
            // Large products require f64 rounding prior to truncation.
            (u32::MAX.wrapping_add(28), i32::MAX, i32::MAX, 1_181_616_202),
            (u32::MAX, i32::MIN, i32::MAX, 1_794_381_305),
            (0x7fff_ffff, -35840, -24570, 1_742_657_478),
        ];
        for (seed, x, y, state) in vectors {
            assert_eq!(NollaPrng::seeded(seed, x, y).state(), state);
        }
    }

    #[test]
    fn weight_and_count_scales_have_different_low_bits() {
        let mut table = NollaPrng::seeded(195331, 155, 620);
        let mut count = table;
        assert_eq!(table.next_f64().to_bits(), 0x3fea_4221_1574_8442);
        assert_eq!(count.enemy_roll().to_bits(), 0x3fea_4221_156e_904d);
        assert_eq!(table.state(), 1_762_165_845);
        assert_eq!(count.state(), table.state());
        for _ in 1..8 {
            table.next_f64();
        }
        assert_eq!(table.state(), 1_899_021_175);
    }

    #[test]
    fn fixed_point_stays_at_modulus() {
        let mut rng = NollaPrng(MODULUS);
        assert_eq!(rng.next_f64(), 1.0);
        assert_eq!(rng.state(), MODULUS);
    }
}
