//! Project the packed, row-major spawn field onto three planes in order.
//! Roll ordinary enemy tables where biome selection is unambiguous. Keep
//! the original noise calculation wherever a probe can see another color.
use crate::{with_input, with_output};

// At an integer emission point, the next 10-pixel sample differs by
// 1..10. The sample must fit before the last aligned point in this chunk.
#[inline]
fn inside(p: i32, offset: i32) -> bool {
    let phase = p & 511;
    phase <= 500 || phase + 10 - (p + offset).rem_euclid(10) <= 510
}

// The scanner advances to the next 10-pixel sample, at least 5 pixels
// ahead. Local coordinates 0..35 probe the preceding chunk, 36..465
// have no neighbours within 42 pixels of the sample, and 466..505 probe
// the following chunk. At 506 the sample itself leaves the home chunk.
#[inline]
fn uniform_probes(band: &[u8], w: usize, col: usize, row: usize, tx: i32, ty: i32) -> bool {
    if tx > 505 || ty > 505 {
        return false;
    }
    let neighbour = |p: i32| i32::from(p > 465) - i32::from(p < 36);
    let x = (col as i32 + neighbour(tx)).rem_euclid(w as i32) as usize;
    let y = (row as i32 + neighbour(ty)).clamp(0, 47) as usize;
    let home = band[row * w + col];
    // The projected slots distinguish different RGB values, including
    // aliases of the same biome. Check the diagonal as well as both axes.
    band[row * w + x] == home && band[y * w + col] == home && band[y * w + x] == home
}

#[no_mangle]
pub extern "C" fn spawn_projection(
    width: u32,
    count: u32,
    shift: i32,
    flags: u32,
    slots: u32,
    seed: u32,
) -> u32 {
    if !matches!(width, 64 | 70)
        || count > 1_000_000
        || slots == 0
        || slots > 256
        || flags > 7
        || shift.unsigned_abs() > 200_000_000
    {
        return 0;
    }
    let w = width as usize;
    let size = count as usize * 16;
    let bands = w * 48 * 3;
    let map = width as i32;
    let off = map * 256;
    with_input(|data| {
        let end = size + bands + w + slots as usize * 256;
        if data.len() < end || (flags & 4 == 0 && data.len() != end) {
            return 0;
        }
        let (data, extra) = data.split_at(end);
        let Some(tables) = crate::enemies::tables(extra) else {
            return 0;
        };
        let (rows, rest) = data.split_at(size);
        let (biomes, rest) = rest.split_at(bands);
        let (elevators, handlers) = rest.split_at(w);
        with_output(|out| {
            // Three end offsets in words, then row/slot/interior tags. Bit 31
            // signals a species/count word and one f32 offset per creature.
            out.resize(12, 0);
            for (plane, dy) in [-24570, 0, 24570].into_iter().enumerate() {
                for (i, row) in rows.chunks_exact(16).enumerate() {
                    let x = i32::from_le_bytes(row[4..8].try_into().unwrap());
                    let y = i32::from_le_bytes(row[8..12].try_into().unwrap());
                    let f = u32::from_le_bytes(row[12..16].try_into().unwrap());
                    if f > 255 || x.unsigned_abs() > 200_000_000 || y.unsigned_abs() > 200_000_000 {
                        return 0;
                    }
                    let x = x + shift;
                    let y = y + dy;
                    let tx = x & 511;
                    let ty = y & 511;
                    if !inside(x, off)
                        || !inside(y, 7168)
                        || flags & 2 != 0 && (tx >= 507 || ty >= 507)
                    {
                        continue;
                    }
                    let column = ((x >> 9) + map / 2).rem_euclid(map) as usize;
                    let r = (y >> 9) + 14;
                    if plane == 2 && (48..95).contains(&r) && elevators[column] != 0 {
                        continue;
                    }
                    // The older fork uses a strict lower-band threshold.
                    let begin = if r < 0 {
                        48 * w
                    } else if y > 17408 || (y == 17408 && flags & 1 != 0) {
                        96 * w
                    } else {
                        0
                    };
                    let band = &biomes[begin..begin + 48 * w];
                    let callback = band[column + r.rem_euclid(48) as usize * w] as usize;
                    if callback >= slots as usize {
                        return 0;
                    }
                    let handler = handlers[callback * 256 + f as usize];
                    if callback == 0 || handler == 0 {
                        continue;
                    }
                    // Vertical projections must agree at both the wrapped and
                    // clamped rows. The older fork changes bands just after
                    // 17408, so leave that boundary with the JS resolver.
                    let row = r.clamp(0, 47) as usize;
                    let interior = (36..=465).contains(&tx) && (36..=465).contains(&ty);
                    let direct = band[column + row * w] as usize == callback
                        && (interior
                            || (handler >= 2
                                && y != 17408
                                && uniform_probes(band, w, column, row, tx, ty)));
                    let tag = ((i as u32) << 9) | ((callback as u32) << 1) | direct as u32;
                    if direct && handler >= 2 {
                        let Some(table) = tables.get(usize::from(handler - 2)) else {
                            return 0;
                        };
                        if out.len() + 72 > crate::MAX_BYTES {
                            return 0;
                        }
                        if table.emit(seed, x, y, tag, out) {
                            continue;
                        }
                    }
                    out.extend_from_slice(&tag.to_le_bytes());
                }
                let end = (out.len() / 4) as u32;
                out[plane * 4..4 + plane * 4].copy_from_slice(&end.to_le_bytes());
            }
            1
        })
    })
}

#[cfg(test)]
mod tests {
    use super::uniform_probes;

    #[test]
    fn probe_cutoffs_follow_the_integer_scan_point_on_both_axes() {
        for p in 0..512 {
            // The pinned scanner advances 5..14 pixels to a multiple of ten.
            let sample = ((p + 5 + 9) / 10) * 10;
            for direction in [-1, 1] {
                let expected = sample < 512
                    && if direction < 0 {
                        sample >= 42
                    } else {
                        sample <= 470
                    };
                let mut band = [1; 64 * 48];
                let center = 64 * 16 + 10;
                band[(center + direction) as usize] = 2;
                band[(center + direction * 64) as usize] = 2;
                assert_eq!(uniform_probes(&band, 64, 10, 16, p, 100), expected);
                assert_eq!(uniform_probes(&band, 64, 10, 16, 100, p), expected);
            }
        }
    }
}
