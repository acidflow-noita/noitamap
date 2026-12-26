//! Locate liquid/air runs while the claimed rows are still resident.
//! Both cursors move forward in absolute cell order. No dense lattice,
//! per-cell division or world-sized intermediate allocation is needed.
use super::{with_input, with_output, word, GRID};

#[inline]
fn inspect(
    grid: &[u8],
    (width, height, spans): (usize, usize, usize),
    ids: &[u8],
    out: &mut Vec<u8>,
) -> Option<u32> {
    if ids.len() != 65536 || spans == 0 || grid.len() < spans * 8 || width == 0 {
        return None;
    }
    let (ranges, data) = grid.split_at(spans * 8);
    let (coverage, materials) = data.split_at(data.len() / 6 * 4);
    let coverage = coverage.as_chunks::<4>().0;
    let materials = materials.as_chunks::<2>().0;
    let ranges = ranges.as_chunks::<8>().0;
    let mut upper = 0;
    let mut packed = 0usize;
    let mut cursor = 0usize;
    let mut previous_end = 0;
    for span in ranges {
        let start = word(span) as usize;
        let len = word(&span[4..]) as usize;
        if start < previous_end
            || start >= width * height
            || len == 0
            || len > width - start % width
            || len > coverage.len() - cursor
            || len > materials.len() - cursor
        {
            return None;
        }
        previous_end = start + len;
        let stop = cursor + len;
        if start >= width {
            let mut i = cursor;
            let mut left = 0;
            let mut current = None;
            while i < stop {
                let code = u16::from_le_bytes(materials[i]);
                if ids[code as usize] == 0 && current.is_none() {
                    i += 1;
                    continue;
                }
                let mut candidate = None;
                if ids[code as usize] != 0 && f32::from_le_bytes(coverage[i]) >= 0.5 {
                    let above = start - width + (i - cursor);
                    let mut weight = 0.;
                    let mut material = 0;
                    while let Some(row) = ranges.get(upper) {
                        let first = word(row) as usize;
                        if first > above {
                            break;
                        }
                        let count = word(&row[4..]) as usize;
                        if above - first < count {
                            let j = packed + (above - first);
                            weight = f32::from_le_bytes(*coverage.get(j)?);
                            material = u16::from_le_bytes(*materials.get(j)?);
                            break;
                        }
                        packed += count;
                        upper += 1;
                    }
                    if weight < 0.5 && (material <= 1 || material == code) {
                        candidate = Some((code, weight));
                    }
                }
                if candidate != current {
                    if let Some((id, weight)) = current {
                        emit(out, start + (left - cursor), i - left, id, weight)?;
                    }
                    current = candidate;
                    left = i;
                }
                i += 1;
            }
            if let Some((id, weight)) = current {
                emit(out, start + (left - cursor), stop - left, id, weight)?;
            }
        }
        cursor = stop;
    }
    if cursor != coverage.len() || cursor != materials.len() {
        return None;
    }
    Some(1 + (out.len() / 16) as u32)
}

fn emit(out: &mut Vec<u8>, start: usize, len: usize, code: u16, above: f32) -> Option<()> {
    if len < 2 {
        return Some(());
    }
    if out.len() >= 1024 * 1024 {
        return None;
    }
    out.extend_from_slice(&(start as u32).to_le_bytes());
    out.extend_from_slice(&(len as u32).to_le_bytes());
    out.extend_from_slice(&(code as u32).to_le_bytes());
    out.extend_from_slice(&above.to_le_bytes());
    Some(())
}

/// One optional read immediately after a successful material_grid_finish.
/// Return the record count plus one so an empty set is distinct from failure.
#[no_mangle]
pub extern "C" fn liquid_runs() -> u32 {
    GRID.with(|cell| {
        let mut grid = cell.borrow_mut();
        let Some(dimensions) = grid.finished.take() else {
            return 0;
        };
        with_input(|ids| with_output(|out| inspect(&grid.bytes, dimensions, ids, out).unwrap_or(0)))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn honors_sparse_gaps_explicit_air_and_single_droplets() {
        let mut grid = Vec::new();
        for v in [1u32, 2, 4, 1, 8, 8, 24, 4] {
            grid.extend_from_slice(&v.to_le_bytes());
        }
        for v in [
            -1f32, -1., 1., 1., 1., 1., 0.75, 1., 1., 1., 1., 1., 1., 1., 1.,
        ] {
            grid.extend_from_slice(&v.to_le_bytes());
        }
        for v in [1u16, 1, 8, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 0, 3] {
            grid.extend_from_slice(&v.to_le_bytes());
        }
        let mut out = vec![];
        let mut ids = vec![0; 65536];
        ids[3] = 1;
        assert_eq!(inspect(&grid, (8, 4, 4), &ids, &mut out), Some(4));
        let values: Vec<_> = out.chunks_exact(4).map(word).collect();
        assert_eq!(
            values,
            [9, 2, 3, (-1f32).to_bits(), 13, 3, 3, 0, 24, 2, 3, 0]
        );
        assert!(inspect(&grid, (8, 4, 4), &ids[..20], &mut out).is_none());
        grid[8] = 0;
        assert!(inspect(&grid, (8, 4, 4), &ids, &mut out).is_none());
    }
}
