//! Build the scene index for the viewport's unsigned integer texture.
//! Keep coordinates in f64 until writing the GPU metadata. Count references
//! first, then fill consecutive ranges in the original scene order.
use crate::{with_input, with_output};

const ROWS: usize = 48;
const OWNER_BYTES: usize = 3 * ROWS * 70 * 2;
const HEADER: usize = 6;
const STRIDE: usize = 6 * 8;

fn number(row: &[u8], i: usize) -> f64 {
    f64::from_le_bytes(row[i * 8..][..8].try_into().unwrap())
}

fn build(
    input: &[u8],
    masks: usize,
    planes: usize,
    bounds: [f64; 4],
    world_top: i32,
) -> Option<Vec<u32>> {
    if masks == 0
        || masks > 65536
        || planes == 0
        || planes > 4096
        || input.len() != masks * STRIDE + OWNER_BYTES + planes * 4
        || world_top.unsigned_abs() > 1_000_000
        || world_top % 512 != 0
    {
        return None;
    }
    let (rects, rest) = input.split_at(masks * STRIDE);
    let (owners, lengths) = rest.split_at(OWNER_BYTES);
    let [mut left, mut top, mut right, mut bottom] = bounds;
    if bounds
        .iter()
        .any(|v| !v.is_finite() || v.abs() > 1_000_000.0)
        || right <= left
        || bottom <= top
    {
        return None;
    }
    for row in rects.chunks_exact(STRIDE) {
        let (x, y, w, h) = (
            number(row, 0),
            number(row, 1),
            number(row, 2),
            number(row, 3),
        );
        if !(x.abs() <= 1_000_000.0
            && y.abs() <= 1_000_000.0
            && w >= 1.0
            && h >= 1.0
            && w <= 32768.0
            && h <= 32768.0
            && w == w.floor()
            && h == h.floor())
        {
            return None;
        }
        left = left.min(x);
        top = top.min(y);
        right = right.max(x + w);
        bottom = bottom.max(y + h);
    }
    // Regular's centre is an integer chunk (35). The vertical grid is
    // also chunk-aligned. Preserve the reference path near floating ties.
    left = ((left + 35.0 * 512.0) / 512.0).floor() * 512.0 - 35.0 * 512.0;
    top = ((top - world_top as f64) / 512.0).floor() * 512.0 + world_top as f64;
    let cols = ((right - left) / 512.0).ceil() as usize;
    let rows = ((bottom - top) / 512.0).ceil() as usize;
    if cols == 0 || rows == 0 || cols * rows > 262144 {
        return None;
    }
    let records = cols * rows * 4;
    let bits = records + masks * 8;
    let mut out = vec![0u32; HEADER + bits];
    let mut regions = Vec::with_capacity(masks);
    let mut total = 0;
    let mut words = 0;
    // Equal bytes from different views must remain distinct. Plane IDs
    // in the transfer already encode identity, including the absent air plane.
    let mut pairs = vec![Vec::new(); planes];
    let mut order = Vec::new();
    let length = |i: usize| u32::from_le_bytes(lengths[i * 4..][..4].try_into().unwrap()) as usize;
    for (i, row) in rects.chunks_exact(STRIDE).enumerate() {
        let (x, y, w, h) = (
            number(row, 0),
            number(row, 1),
            number(row, 2),
            number(row, 3),
        );
        let id = number(row, 4) as usize;
        let air = number(row, 5) as i32;
        if id >= planes
            || air < -1
            || air >= planes as i32
            || id as f64 != number(row, 4)
            || air as f64 != number(row, 5)
        {
            return None;
        }
        let bytes = length(id).max(if air < 0 { 0 } else { length(air as usize) });
        if bytes > 16 * 1024 * 1024 {
            return None;
        }
        let size = (bytes + 3) / 4;
        let offset = match pairs[id].iter().find(|&&(a, _)| a == air) {
            Some(&(_, at)) => at,
            None => {
                let at = words;
                words += size;
                if words > 4 * 1024 * 1024 {
                    return None;
                }
                pairs[id].push((air, at));
                order.push([id as u32, air as u32]);
                at
            }
        };
        let r = HEADER + records + i * 8;
        out[r..r + 6].copy_from_slice(&[
            (x as f32).to_bits(),
            (y as f32).to_bits(),
            w as u32,
            h as u32,
            (bits + offset) as u32,
            size as u32,
        ]);
        let x0 = ((x - left) / 512.0).floor() as usize;
        let y0 = ((y - top) / 512.0).floor() as usize;
        let x1 = (((x + w - left) / 512.0).ceil() as usize).min(cols);
        let y1 = (((y + h - top) / 512.0).ceil() as usize).min(rows);
        if x0 >= x1 || y0 >= y1 {
            return None;
        }
        total += (x1 - x0) * (y1 - y0);
        if total > 1_048_576 {
            return None;
        }
        regions.push((x0, x1, y0, y1));
        for cy in y0..y1 {
            for cx in x0..x1 {
                out[HEADER + (cy * cols + cx) * 4 + 2] += 1;
            }
        }

        // Include the exact far edge and a one-pixel guard in the
        // conservative 8 × 4 subgrid. The lookup lists stay half-open.
        let a = ((x - left - 1.0) / 64.0).floor() as usize;
        let b = (((x + w - left + 1.0) / 64.0).floor() as usize).min(cols * 8 - 1);
        let c = ((y - top - 1.0) / 128.0).floor() as usize;
        let d = (((y + h - top + 1.0) / 128.0).floor() as usize).min(rows * 4 - 1);
        for sy in c..=d {
            for sx in a..=b {
                out[HEADER + ((sy / 4) * cols + sx / 8) * 4 + 3] |= 1 << ((sy % 4) * 8 + sx % 8);
            }
        }
    }
    let mut cursor = 0;
    for y in 0..rows {
        let row = (top as i32 - world_top) / 512 + y as i32 + ROWS as i32;
        for x in 0..cols {
            let cx = (left as i32 / 512 + x as i32 + 35).rem_euclid(70);
            let offset = HEADER + (y * cols + x) * 4;
            if (0..(3 * ROWS) as i32).contains(&row) {
                // Int16 ownership is a sign test on little-endian input.
                out[offset] = (owners[(row as usize * 70 + cx as usize) * 2 + 1] < 128) as u32;
            }
            out[offset + 1] = cursor;
            cursor += out[offset + 2];
        }
    }
    out.resize(HEADER + bits + total, 0);
    for (i, (x0, x1, y0, y1)) in regions.into_iter().enumerate() {
        for y in y0..y1 {
            for x in x0..x1 {
                let slot = HEADER + (y * cols + x) * 4 + 1;
                let index = out[slot] as usize;
                out[HEADER + bits + index] = (records + i * 8) as u32;
                out[slot] += 1;
            }
        }
    }
    for cell in out[HEADER..HEADER + records].chunks_exact_mut(4) {
        cell[1] = (bits + words) as u32 + cell[1] - cell[2];
    }
    out[..HEADER].copy_from_slice(&[
        left as i32 as u32,
        top as i32 as u32,
        cols as u32,
        rows as u32,
        words as u32,
        total as u32,
    ]);
    for pair in order {
        out.extend_from_slice(&pair);
    }
    Some(out)
}

#[no_mangle]
pub extern "C" fn clip_grid(
    masks: u32,
    planes: u32,
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
    world_top: i32,
) -> u32 {
    with_input(|input| {
        with_output(|bytes| {
            let Some(result) = build(
                input,
                masks as usize,
                planes as usize,
                [left, top, right, bottom],
                world_top,
            ) else {
                return 0;
            };
            bytes.reserve(result.len() * 4);
            for word in result {
                bytes.extend_from_slice(&word.to_le_bytes());
            }
            1
        })
    })
}
