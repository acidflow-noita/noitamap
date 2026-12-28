//! Encode the persistent material runs and the two GPU textures during the
//! same ordered scan of the claimed Wang rows. Float samples are opaque words.
//! Empty gaps contribute to run lengths without entering the input buffer.
use crate::{with_input, with_output, OUTPUT};
use std::cell::RefCell;

#[path = "liquid_runs.rs"]
mod liquid_runs;

const SLOTS: usize = 1024;
const HEADER: usize = SLOTS * 6;
const STRIPE: usize = 8;
const COLORS: usize = 256;
const EMPTY: u16 = 0x8000;

// The on-disk dictionary uses open addressing. Its insertion order and run
// splits are part of the wire format, even across rows and chunk boundaries.
struct Encoder<'a> {
    words: [u32; SLOTS],
    ids: [u16; SLOTS],
    used: usize,
    local: Vec<u8>,
    counts: Vec<u8>,
    texture: &'a mut [u8],
    tokens: &'a mut [u8],
    emitted: usize,
    pending: u16,
    repeats: usize,
}

impl Encoder<'_> {
    #[inline]
    fn slot(&mut self, bits: u32, id: u16) -> Option<usize> {
        let mut key = ((bits ^ id as u32).wrapping_mul(0x9e37_79b1) >> 22) as usize;
        while self.words[key] != bits || self.ids[key] != id {
            if self.words[key] == 0 && self.ids[key] == 0 {
                self.used += 1;
                if self.used == SLOTS {
                    return None;
                }
                self.words[key] = bits;
                self.ids[key] = id;
                break;
            }
            key = (key + 1) & (SLOTS - 1);
        }
        Some(key)
    }

    #[inline(always)]
    fn flush(&mut self) -> Option<()> {
        // Most runs fit in a single token. Only repeat the write for
        // runs beyond the format's 15-bit or 5-bit length field.
        let (limit, shift) = if self.pending == EMPTY {
            (32768, 0)
        } else {
            (32, 10)
        };
        let mut left = std::mem::take(&mut self.repeats);
        while left > limit {
            self.push_token(self.pending | (((limit - 1) as u16) << shift))?;
            left -= limit;
        }
        if left != 0 {
            self.push_token(self.pending | (((left - 1) as u16) << shift))?;
        }
        Some(())
    }

    #[inline]
    fn push_token(&mut self, token: u16) -> Option<()> {
        self.tokens
            .get_mut(self.emitted..self.emitted + 2)?
            .copy_from_slice(&token.to_le_bytes());
        self.emitted += 2;
        Some(())
    }

    #[inline]
    fn record(&mut self, key: u16, count: usize) -> Option<()> {
        if count != 0 {
            if self.pending != key {
                self.flush()?;
                self.pending = key;
            }
            self.repeats += count;
        }
        Some(())
    }

    // A stripe holds at most 255 nonempty samples. A wider palette uses
    // the reference encoder. Index zero always denotes (positive zero, air).
    #[inline(always)]
    fn paint(&mut self, mut x: usize, mut pixels: &mut [u8], bits: u32, id: u16) -> Option<()> {
        if bits == 0 && id == 0 {
            return self.record(EMPTY, pixels.len());
        }
        let key = self.slot(bits, id)?;
        self.record(key as u16, pixels.len())?;
        while !pixels.is_empty() {
            let stripe = x / STRIPE;
            let entry = &mut self.local[stripe * SLOTS + key];
            if *entry == 0 {
                let count = self.counts[stripe].checked_add(1)?;
                self.counts[stripe] = count;
                *entry = count;
                let at = (stripe * 2 * COLORS + count as usize) * 4;
                self.texture[at..at + 4].copy_from_slice(&bits.to_le_bytes());
                let at = at + COLORS * 4;
                self.texture[at..at + 4].copy_from_slice(&(id as f32).to_le_bytes());
            }
            let n = pixels.len().min(STRIPE - x % STRIPE);
            // Fixed stores at both ends cover every length in one stripe.
            // They can overlap because both write the same palette index.
            const { assert!(STRIPE <= 8) }
            let color = *entry;
            if n == 1 {
                pixels[0] = color;
            } else if n < 4 {
                pixels[..2].copy_from_slice(&[color; 2]);
                pixels[n - 2..n].copy_from_slice(&[color; 2]);
            } else {
                pixels[..4].copy_from_slice(&[color; 4]);
                pixels[n - 4..n].copy_from_slice(&[color; 4]);
            }
            pixels = &mut pixels[n..];
            x += n;
        }
        Some(())
    }
}

fn word(bytes: &[u8]) -> u32 {
    u32::from_le_bytes(bytes[..4].try_into().unwrap())
}

fn encode(
    input: &[u8],
    columns: usize,
    rows: usize,
    spans: usize,
    out: &mut Vec<u8>,
) -> Option<u32> {
    if !(1..=3584).contains(&columns) || !(1..=2457).contains(&rows) {
        return None;
    }
    let cells = columns * rows;
    let stripes = columns.div_ceil(STRIPE);
    let texture_bytes = stripes * 2 * COLORS * 4;
    if texture_bytes >= cells || spans == 0 || spans > cells || input.len() < spans * 8 {
        return None;
    }
    let (ranges, planes) = input.split_at(spans * 8);
    let count = planes.len() / 6;
    if count > cells || count * 6 != planes.len() {
        return None;
    }
    let (coverage, materials) = planes.split_at(count * 4);
    let coverage = coverage.as_chunks::<4>().0;
    let materials = materials.as_chunks::<2>().0;
    // Only the claimed indices travel back to JS. Expand into the final
    // transferable byte texture there using the very same row descriptors.
    let index_bytes = count.next_multiple_of(4);
    let base = HEADER + texture_bytes + index_bytes;
    let capacity = base + 2 * cells.div_ceil(8);
    out.try_reserve_exact(capacity.next_multiple_of(4)).ok()?;
    out.resize(capacity, 0);
    let (dictionary, rest) = out.split_at_mut(HEADER);
    let (texture, rest) = rest.split_at_mut(texture_bytes);
    let (indices, tokens) = rest.split_at_mut(index_bytes);
    let mut encoder = Encoder {
        words: [0; SLOTS],
        ids: [0; SLOTS],
        used: 0,
        local: vec![0; stripes * SLOTS],
        counts: vec![0; stripes],
        texture,
        tokens,
        emitted: 0,
        pending: EMPTY,
        repeats: 0,
    };
    let mut end = 0;
    let mut cursor = 0;
    for range in ranges.chunks_exact(8) {
        let start = word(range) as usize;
        let len = word(&range[4..]) as usize;
        if start < end
            || start >= cells
            || len == 0
            || len > columns - start % columns
            || len > count - cursor
        {
            return None;
        }
        encoder.record(EMPTY, start - end)?;
        end = start + len;
        let stop = cursor + len;
        let mut x = start % columns;
        // Each sample starts the next run or extends the current one.
        // Compare both integer words, including signed zero and NaN bits.
        let mut pos = cursor;
        let mut bits = u32::from_le_bytes(coverage[pos]);
        let mut id = u16::from_le_bytes(materials[pos]);
        for current in cursor + 1..stop {
            let next_bits = u32::from_le_bytes(coverage[current]);
            let next_id = u16::from_le_bytes(materials[current]);
            if (bits != next_bits) | (id != next_id) {
                encoder.paint(x, &mut indices[pos..current], bits, id)?;
                x += current - pos;
                bits = next_bits;
                id = next_id;
                pos = current;
            }
        }
        encoder.paint(x, &mut indices[pos..stop], bits, id)?;
        cursor = stop;
    }
    if cursor != count {
        return None;
    }
    encoder.record(EMPTY, cells - end)?;
    encoder.flush()?;
    let (bits, ids) = dictionary.split_at_mut(4 * SLOTS);
    for (dst, value) in bits.chunks_exact_mut(4).zip(encoder.words) {
        dst.copy_from_slice(&value.to_le_bytes());
    }
    for (dst, value) in ids.chunks_exact_mut(2).zip(encoder.ids) {
        dst.copy_from_slice(&value.to_le_bytes());
    }
    let bytes = encoder.emitted;
    out.truncate(base + bytes);
    Some((bytes / 2) as u32)
}

/// Input is (absolute cell offset, length) u32 per row span, then the
/// packed coverage words and material IDs. Return the number of run tokens.
#[no_mangle]
pub extern "C" fn material_grid(columns: u32, rows: u32, spans: u32) -> u32 {
    with_input(|input| {
        with_output(|out| {
            encode(input, columns as usize, rows as usize, spans as usize, out).unwrap_or(0)
        })
    })
}

// The live builder knows every chunk claim before the first RGB region.
// Keep the sparse planes separate from the temporary region in OUTPUT.
// A new request clears all samples, including partially overwritten chunks.
#[derive(Default)]
struct Grid {
    rows: usize,
    count: usize,
    bytes: Vec<u8>,
    finished: Option<(usize, usize, usize)>,
}

thread_local! {
    static GRID: RefCell<Grid> = RefCell::new(Grid::default());
}

#[no_mangle]
pub extern "C" fn material_grid_begin(rows: u32, count: u32) -> u32 {
    GRID.with(|grid| {
        let mut grid = grid.borrow_mut();
        let (rows, count) = (rows as usize, count as usize);
        grid.rows = 0;
        grid.finished = None;
        grid.bytes.clear();
        if rows == 0 || rows > 35 * 2457 || count < rows || count > 3584 * 2457 {
            return 0;
        }
        let size = rows * 8 + count * 6;
        if grid.bytes.try_reserve_exact(size).is_err() {
            return 0;
        }
        grid.bytes.resize(size, 0);
        grid.rows = rows;
        grid.count = count;
        grid.bytes.as_mut_ptr() as u32
    })
}

// Copy the exact clipped rectangle from the borrowed region before it is
// replaced by the next one. Later claims replace just the intersecting area.
#[no_mangle]
pub extern "C" fn material_grid_copy(
    source_width: u32,
    source_height: u32,
    source: u32,
    dest: u32,
    stride: u32,
    width: u32,
    height: u32,
) -> u32 {
    let (w, h, src) = (
        source_width as usize,
        source_height as usize,
        source as usize,
    );
    let (dst, pitch) = (dest as usize, stride as usize);
    let (cols, rows) = (width as usize, height as usize);
    if w == 0
        || w > 4096
        || h == 0
        || h > 4096
        || src >= w * h
        || cols == 0
        || cols > w - src % w
        || rows == 0
        || rows > h - src / w
        || pitch < cols
        || pitch > 3584
    {
        return 0;
    }
    GRID.with(|grid| {
        let mut grid = grid.borrow_mut();
        if grid.rows == 0 || dst >= grid.count || (rows - 1) * pitch + cols > grid.count - dst {
            return 0;
        }
        let start = grid.rows * 8;
        let count = grid.count;
        let (cov, mat) = grid.bytes[start..].split_at_mut(count * 4);
        OUTPUT.with(|region| {
            let region = region.borrow();
            if region.len() != (w * h * 6).next_multiple_of(4) {
                return 0;
            }
            let (bits, ids) = region.split_at(w * h * 4);
            for y in 0..rows {
                let i = src + y * w;
                let j = dst + y * pitch;
                cov[4 * j..4 * (j + cols)].copy_from_slice(&bits[4 * i..4 * (i + cols)]);
                mat[2 * j..2 * (j + cols)].copy_from_slice(&ids[2 * i..2 * (i + cols)]);
            }
            1
        })
    })
}

#[no_mangle]
pub extern "C" fn material_grid_finish(columns: u32, rows: u32) -> u32 {
    GRID.with(|grid| {
        let mut grid = grid.borrow_mut();
        let ranges = std::mem::take(&mut grid.rows);
        let tokens = with_output(|out| {
            encode(&grid.bytes, columns as usize, rows as usize, ranges, out).unwrap_or(0)
        });
        grid.finished = (tokens != 0).then_some((columns as usize, rows as usize, ranges));
        tokens
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clips_claims_in_order_and_rejects_out_of_bounds_regions() {
        material_grid_begin(2, 6);
        GRID.with(|grid| {
            let mut grid = grid.borrow_mut();
            grid.bytes[..16].copy_from_slice(&packet(&[(0, 3), (32, 3)], &[]));
        });
        with_output(|buf| {
            buf.extend_from_slice(&packet(&[], &[(1, 10), (2, 20), (3, 30), (4, 40)]));
            1
        });
        assert_eq!(material_grid_copy(2, 2, 0, 0, 3, 2, 2), 1);
        assert_eq!(material_grid_copy(2, 2, 0, 1, 3, 2, 2), 1);
        assert_eq!(material_grid_copy(2, 2, 1, 1, 3, 2, 2), 0);
        assert_eq!(material_grid_copy(2, 2, 0, 2, 3, 2, 2), 0);
        assert_eq!(material_grid_copy(2, 2, 0, u32::MAX, 3, 2, 2), 0);
        assert_eq!(material_grid_copy(2, 2, 0, 1, 3, 1, u32::MAX), 0);
        GRID.with(|grid| {
            let expected = packet(
                &[(0, 3), (32, 3)],
                &[(1, 10), (1, 10), (2, 20), (3, 30), (3, 30), (4, 40)],
            );
            assert_eq!(grid.borrow().bytes, expected);
        });
        assert_ne!(material_grid_finish(32, 1024), 0);
        assert_eq!(material_grid_copy(2, 2, 0, 0, 3, 2, 2), 0);
        assert_eq!(material_grid_finish(32, 1024), 0);
        material_grid_begin(2, 6);
        GRID.with(|grid| assert!(grid.borrow().bytes.iter().all(|&b| b == 0)));
    }

    fn packet(ranges: &[(u32, u32)], pairs: &[(u32, u16)]) -> Vec<u8> {
        let mut bytes = Vec::new();
        for &(start, len) in ranges {
            bytes.extend_from_slice(&start.to_le_bytes());
            bytes.extend_from_slice(&len.to_le_bytes());
        }
        for &(bits, _) in pairs {
            bytes.extend_from_slice(&bits.to_le_bytes());
        }
        for &(_, id) in pairs {
            bytes.extend_from_slice(&id.to_le_bytes());
        }
        bytes
    }

    #[test]
    fn preserves_runs_across_chunks_rows_and_sparse_gaps() {
        let mut out = Vec::new();
        let bits = 0x7fa12345u32;
        let id = 0xffffu16;
        let input = packet(&[(32768, 8), (32776, 24), (32800, 1)], &[(bits, id); 33]);
        let n = encode(&input, 32, 2048, 3, &mut out);
        assert_eq!(n, Some(4));
        let slot = ((bits ^ id as u32).wrapping_mul(0x9e37_79b1) >> 22) as usize;
        assert_eq!(word(&out[slot * 4..]), bits);
        let first = HEADER + 4 * COLORS * 8;
        assert_eq!(out[first..first + 33], [1; 33]);
        for stripe in 0..4 {
            let offset = HEADER + stripe * COLORS * 8 + 4;
            assert_eq!(word(&out[offset..]), bits);
            assert_eq!(word(&out[offset + 4 * COLORS..]), (id as f32).to_bits());
        }
        let tokens: Vec<_> = out[first + 36..]
            .chunks_exact(2)
            .map(|bytes| u16::from_le_bytes(bytes.try_into().unwrap()))
            .collect();
        assert_eq!(
            tokens,
            [0xffff, (31 << 10) | slot as u16, slot as u16, EMPTY | 32734]
        );
    }

    #[test]
    fn rejects_invalid_ranges_and_mismatched_planes() {
        for ranges in [
            [(0, 0), (0, 2)],
            [(0, 1), (0, 1)],
            [(8, 1), (4, 1)],
            [(31, 2), (33, 1)],
            [(0, 1), (32768, 1)],
            [(0, 1), (1, u32::MAX)],
        ] {
            let input = packet(&ranges, &[(0, 0); 2]);
            assert!(encode(&input, 32, 1024, 2, &mut Vec::new()).is_none());
        }
        let input = packet(&[(0, 1)], &[(0, 0); 2]);
        assert!(encode(&input, 32, 1024, 1, &mut Vec::new()).is_none());
        assert!(encode(&input[..19], 32, 1024, 1, &mut Vec::new()).is_none());
        assert!(encode(&input, 0, 1024, 1, &mut Vec::new()).is_none());
        assert_eq!(material_grid(u32::MAX, u32::MAX, u32::MAX), 0);
    }

    #[test]
    fn declines_a_stripe_with_more_than_255_pairs() {
        let ranges: Vec<_> = (0..32).map(|row| (row * 8, 8)).collect();
        let pairs: Vec<_> = (1..=256).map(|id| (0, id)).collect();
        let input = packet(&ranges, &pairs);
        assert!(encode(&input, 8, 1024, 32, &mut Vec::new()).is_none());
    }
}
