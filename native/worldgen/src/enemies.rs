//! Resolve ordinary, directly projected enemy callbacks in the same pass
//! as the tile scan. Hand special choices back to the original dispatcher.
use crate::nolla::NollaPrng;

struct Choice {
    weight: f64,
    id: i32,
    min: u8,
    max: u8,
}

pub(super) struct Table {
    weight: f64,
    choices: Vec<Choice>,
}

// The byte handler map reserves 0 for inactive and 1 for JS. Later values
// index a list of tables. Each table starts with its length, then groups of
// four little-endian doubles (weight, species ID, minimum, maximum).
pub(super) fn tables(data: &[u8]) -> Option<Vec<Table>> {
    if data.len() % 8 != 0 {
        return None;
    }
    let mut words = data
        .chunks_exact(8)
        .map(|b| f64::from_le_bytes(b.try_into().unwrap()));
    let mut tables = Vec::new();
    while let Some(count) = words.next() {
        if tables.len() >= 254 || count.fract() != 0.0 || !(1.0..=256.0).contains(&count) {
            return None;
        }
        let mut choices = Vec::with_capacity(count as usize);
        let mut total = 0.0;
        for _ in 0..count as usize {
            let (weight, id, min, max) =
                (words.next()?, words.next()?, words.next()?, words.next()?);
            if weight < 0.0
                || !weight.is_finite()
                || !(-1.0..=65535.0).contains(&id)
                || id.fract() != 0.0
                || !(0.0..=16.0).contains(&min)
                || !(min..=16.0).contains(&max)
                || min.fract() != 0.0
                || max.fract() != 0.0
            {
                return None;
            }
            total += weight;
            choices.push(Choice {
                weight,
                id: id as i32,
                min: min as u8,
                max: max as u8,
            });
        }
        if !total.is_finite() {
            return None;
        }
        tables.push(Table {
            weight: total,
            choices,
        });
    }
    Some(tables)
}

// Lua's four-argument ProceduralRandom rounds the sample, product and
// scaled result separately. The two-argument draw for the table stays f64.
fn ranged(seed: u32, x: i32, y: i32, min: f32, max: f32) -> f32 {
    let random = NollaPrng::seeded(seed, x, y).enemy_roll() as f32;
    min + random * (max - min)
}

impl Table {
    pub(super) fn emit(&self, seed: u32, x: i32, y: i32, tag: u32, out: &mut Vec<u8>) -> bool {
        let mut roll = NollaPrng::seeded(seed, x, y).next_f64() * self.weight;
        for choice in &self.choices {
            if roll > choice.weight {
                roll -= choice.weight;
                continue;
            }
            // Negative IDs delegate the complete choice (e.g. a mixed group).
            if choice.id < 0 {
                return false;
            }
            if choice.id == 0 {
                return true;
            }
            let x = x + 5;
            let y = y + 5;
            let count = if choice.min == choice.max {
                choice.min
            } else {
                ranged(seed, x, y, choice.min as f32, choice.max as f32) as u8
            };
            if count == 0 {
                return true;
            }
            // The tag's high bit identifies an inline placement. Both axes
            // use the same f32 offset. JS adds it to the unrounded position.
            out.extend_from_slice(&(tag | 0x8000_0000).to_le_bytes());
            out.extend_from_slice(&((u32::from(count) << 16) | choice.id as u32).to_le_bytes());
            for i in 1..=count {
                let offset = ranged(seed, x + i32::from(i), y, -4.0, 4.0);
                out.extend_from_slice(&offset.to_le_bytes());
            }
            return true;
        }
        true
    }
}
