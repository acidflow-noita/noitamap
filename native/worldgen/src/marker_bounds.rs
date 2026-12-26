//! Build a Flatbush v3 rectangle index in exactly the order used by 4.6.2.
//! Adapted from Flatbush, copyright (c) 2022 Vladimir Agafonkin.
//! ISC license in public/licenses/flatbush.txt. Hilbert transformation based
//! on the public-domain algorithm by rawrunprotected.
//!
//! Sort eight bytes per leaf. The 32-byte bounds stay in the original buffer
//! until their final position is known. Parent addresses point to the first
//! child's f64 component, while leaf addresses are the original POI row.

use crate::{with_input, with_output};

const CAPACITY: usize = 16;
const MIN_ITEMS: usize = 16_384;
const MAX_ITEMS: usize = 262_144;
type Rect = [f64; 4];
type Key = (u32, u32);

fn spread(mut v: u32) -> u32 {
    for (step, mask) in [
        (8, 0x00ff00ff),
        (4, 0x0f0f0f0f),
        (2, 0x33333333),
        (1, 0x55555555),
    ] {
        v = (v | v << step) & mask;
    }
    v
}

fn hilbert(x: u32, y: u32) -> u32 {
    let difference = x ^ y;
    let same = 0xffff ^ difference;
    let lower = 0xffff ^ (x | y);
    let right = x & !y;
    let mut a = difference | (same >> 1);
    let mut b = difference ^ (difference >> 1);
    let mut c = lower ^ (lower >> 1) ^ (same & (right >> 1));
    let mut d = right ^ (right >> 1) ^ (difference & (lower >> 1));
    for step in [2, 4, 8] {
        let e = a ^ b;
        (a, b, c, d) = (
            (a & (a >> step)) ^ (b & (b >> step)),
            (a & (b >> step)) ^ (b & (e >> step)),
            c ^ (a & (c >> step)) ^ (b & (d >> step)),
            d ^ (b & (c >> step)) ^ (e & (d >> step)),
        );
    }
    let odd = d ^ (d >> 1) | (0xffff ^ (difference | c ^ (c >> 1)));
    (spread(odd) << 1) | spread(difference)
}

// Match equal-key swaps and stop once a range lies inside a single node.
// Always defer the larger half to bound the stack. Pathological partitions
// have a fixed work budget and can use the library implementation instead.
fn partition(keys: &mut [Key]) -> bool {
    let mut pending = [(0usize, 0usize); 24];
    let mut depth = 0;
    let (mut lo, mut hi) = (0, keys.len() - 1);
    let mut budget = 80 * keys.len();
    loop {
        while lo / CAPACITY != hi / CAPACITY {
            if budget < hi - lo + 1 || depth == pending.len() {
                return false;
            }
            budget -= hi - lo + 1;
            let a = keys[lo].0;
            let b = keys[(lo + hi) >> 1].0;
            let c = keys[hi].0;
            let pivot = a.max(b).min(a.min(b).max(c));
            let (mut i, mut j) = (lo, hi);
            loop {
                while keys[i].0 < pivot {
                    i += 1;
                }
                while keys[j].0 > pivot {
                    j -= 1;
                }
                if i >= j {
                    break;
                }
                keys.swap(i, j);
                i += 1;
                j -= 1;
            }
            if j == hi {
                return false;
            }
            if j - lo < hi - j {
                pending[depth] = (j + 1, hi);
                hi = j;
            } else {
                pending[depth] = (lo, j);
                lo = j + 1;
            }
            depth += 1;
        }
        if depth == 0 {
            break;
        }
        depth -= 1;
        (lo, hi) = pending[depth];
    }
    true
}

#[inline]
fn read(bytes: &[u8]) -> Rect {
    std::array::from_fn(|k| f64::from_le_bytes(bytes[k * 8..k * 8 + 8].try_into().unwrap()))
}

#[inline]
fn write(bytes: &mut [u8], v: Rect) {
    for (dst, f) in bytes.chunks_exact_mut(8).zip(v) {
        dst.copy_from_slice(&f.to_le_bytes());
    }
}

#[inline]
fn include(rect: &mut Rect, other: Rect) {
    if other[0] < rect[0] {
        rect[0] = other[0];
    }
    if other[1] < rect[1] {
        rect[1] = other[1];
    }
    if other[2] > rect[2] {
        rect[2] = other[2];
    }
    if other[3] > rect[3] {
        rect[3] = other[3];
    }
}

fn build(bytes: &[u8], dest: &mut Vec<u8>) -> u32 {
    let n = bytes.len() / 32;
    if bytes.len() != n * 32 || !(MIN_ITEMS..=MAX_ITEMS).contains(&n) {
        return 0;
    }
    let mut extent = [
        f64::INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
    ];
    for raw in bytes.chunks_exact(32) {
        let rect = read(raw);
        if rect[0] > rect[2] || rect[1] > rect[3] || !rect.iter().all(|f| f.abs() < 1.0e10) {
            return 0;
        }
        include(&mut extent, rect);
    }
    let [left, top, right, bottom] = extent;
    let origin_x = left - 50.0;
    let origin_y = top - 50.0;
    let min_x = left - origin_x;
    let min_y = top - origin_y;
    let width = right - origin_x - min_x;
    let height = bottom - origin_y - min_y;
    let sx = 65535.0 / if width == 0.0 { 1.0 } else { width };
    let sy = 65535.0 / if height == 0.0 { 1.0 } else { height };
    let mut keys = Vec::new();
    if keys.try_reserve_exact(n).is_err() {
        return 0;
    }
    for (row, raw) in bytes.chunks_exact(32).enumerate() {
        let [x1, y1, x2, y2] = read(raw);
        let x = sx * (((x1 - origin_x) + (x2 - origin_x)) * 0.5 - min_x);
        let y = sy * (((y1 - origin_y) + (y2 - origin_y)) * 0.5 - min_y);
        keys.push((hilbert(x as u32, y as u32), row as u32));
    }
    if !partition(&mut keys) {
        return 0;
    }
    let (mut nodes, mut count) = (n, n);
    while count > 1 {
        count = count.div_ceil(CAPACITY);
        nodes += count;
    }
    let size = 40 + nodes * 36;
    if dest.try_reserve_exact(size).is_err() {
        return 0;
    }
    dest.resize(size, 0);
    let (header, body) = dest.split_at_mut(40);
    write(
        header,
        [
            origin_x,
            origin_y,
            right + 50.0 - origin_x,
            bottom + 50.0 - origin_y,
        ],
    );
    header[32..36].copy_from_slice(&[0xfb, 0x38, CAPACITY as u8, 0]);
    header[36..].copy_from_slice(&(n as u32).to_le_bytes());
    let (boxes, indices) = body.split_at_mut(nodes * 32);
    for ((out, slot), (_, row)) in boxes
        .chunks_exact_mut(32)
        .zip(indices.chunks_exact_mut(4))
        .zip(keys)
    {
        let [x1, y1, x2, y2] = read(&bytes[row as usize * 32..]);
        write(
            out,
            [x1 - origin_x, y1 - origin_y, x2 - origin_x, y2 - origin_y],
        );
        slot.copy_from_slice(&row.to_le_bytes());
    }
    let (mut start, mut end) = (0, n);
    while end - start > 1 {
        let mut next = end;
        for child in (start..end).step_by(CAPACITY) {
            let mut rect = read(&boxes[child * 32..]);
            for other in child + 1..(child + CAPACITY).min(end) {
                include(&mut rect, read(&boxes[other * 32..]));
            }
            write(&mut boxes[next * 32..][..32], rect);
            indices[next * 4..][..4].copy_from_slice(&((child * 4) as u32).to_le_bytes());
            next += 1;
        }
        (start, end) = (end, next);
    }
    u32::from(end == nodes)
}

#[no_mangle]
pub extern "C" fn marker_bounds() -> u32 {
    with_output(|out| with_input(|bytes| build(bytes, out)))
}
