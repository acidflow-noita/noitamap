//! Build an R8 texture directly in the shared output allocation. The header
//! holds a count and the sorted RGB words used to construct the palette.
//! Black, gray and white have fixed indices 0, 1 and 2.
use crate::{with_input, with_output, MAX_BYTES};
use std::cell::RefCell;

const HEADER: usize = 2048;
const SLOTS: usize = 4096;
const RGB: u32 = 0xffffff;
const fn bucket(c: u32) -> usize {
    (c.wrapping_mul(0x9e37_79b1) >> 20) as usize
}
// Eight RGB samples occupy exactly three words. Only the two fixed
// endpoints can bypass the palette without inspecting individual colours.
#[inline(always)]
fn solid_rgb(block: &[u8]) -> Option<u8> {
    if block.len() != 24 {
        return None;
    }
    let a = u64::from_le_bytes(block[0..8].try_into().unwrap());
    let b = u64::from_le_bytes(block[8..16].try_into().unwrap());
    let c = u64::from_le_bytes(block[16..24].try_into().unwrap());
    if a | b | c == 0 {
        Some(0)
    } else if a & b & c == u64::MAX {
        Some(255)
    } else {
        None
    }
}

struct Atlas {
    width: usize,
    height: usize,
    data: Vec<u8>,
    lookup: [u32; SLOTS],
    colors: Vec<u32>,
    next: u8,
}
thread_local! {
    static ATLAS: RefCell<Atlas> = const { RefCell::new(Atlas {
        width: 0, height: 0, data: Vec::new(), lookup: [0; SLOTS], colors: Vec::new(), next: 3
    }) };
}

#[no_mangle]
pub extern "C" fn atlas_begin(width: u32, height: u32) -> u32 {
    let (w, h) = (width as usize, height as usize);
    ATLAS.with(|a| {
        let mut a = a.borrow_mut();
        a.width = 0;
        if w == 0 || h == 0 || w > 16384 || h > 16384 || w * h > MAX_BYTES - HEADER {
            return 0;
        }
        let size = w * h + HEADER;
        // Borrow the existing allocation until atlas_finish publishes it.
        // This keeps only one world-size texture buffer between requests.
        with_output(|out| {
            if out.capacity() > a.data.capacity() {
                std::mem::swap(out, &mut a.data);
            }
            out.clear();
            1
        });
        a.data.clear();
        if a.data.try_reserve_exact(size).is_err() {
            return 0;
        }
        a.data.resize(size, 0);
        a.width = w;
        a.height = h;
        a.lookup.fill(0);
        a.lookup[bucket(RGB)] = (2 << 24) | RGB;
        a.colors.clear();
        a.next = 3;
        1
    })
}

#[no_mangle]
pub extern "C" fn atlas_layer(x: u32, y: u32, width: u32, height: u32) -> u32 {
    let (x, y, w, h) = (x as usize, y as usize, width as usize, height as usize);
    ATLAS.with(|a| {
        let mut a = a.borrow_mut();
        if x >= a.width || y >= a.height || w == 0 || h == 0 || w > a.width - x || h > a.height - y
        {
            return 0;
        }
        let Atlas {
            width: pitch,
            data,
            lookup,
            colors,
            next,
            ..
        } = &mut *a;
        with_input(|bytes| {
            if bytes.len() != w * h * 3 {
                return 0;
            }
            for (y_offset, src) in bytes.chunks_exact(3 * w).enumerate() {
                let at = HEADER + (y + y_offset) * *pitch + x;
                let row = &mut data[at..at + w];
                let mut column = 0;
                while column < w {
                    if column + 8 <= w {
                        if let Some(rgb) = solid_rgb(&src[3 * column..3 * column + 24]) {
                            row[column..column + 8]
                                .copy_from_slice(&[if rgb == 0 { 0 } else { 2 }; 8]);
                            column += 8;
                            continue;
                        }
                    }
                    let stop = w.min(column + 8);
                    while column < stop {
                        let at = 3 * column;
                        let dst = &mut row[column];
                        column += 1;
                        // Read one RGB triple with one word load. The last
                        // pixel of each row has only three bytes available.
                        let c = if column < w {
                            u32::from_be_bytes(src[at..at + 4].try_into().unwrap()) >> 8
                        } else {
                            u32::from_be_bytes([0, src[at], src[at + 1], src[at + 2]])
                        };
                        let mut i = bucket(c);
                        let mut entry = lookup[i];
                        // The high byte holds the provisional palette index.
                        // Reserve slot zero for black even after a hash collision.
                        while entry & RGB != c {
                            if entry == 0 && i != 0 {
                                // RG and GB coincide exactly for gray.
                                let id = if (c & 0xffff) == (c >> 8) {
                                    1
                                } else if *next == 255 {
                                    // A full 256-entry palette triggers the reference
                                    // lookup's byte wrap. Leave that case to it.
                                    return 0;
                                } else {
                                    let id = *next;
                                    *next += 1;
                                    id
                                };
                                entry = ((id as u32) << 24) | c;
                                lookup[i] = entry;
                                colors.push(entry);
                                break;
                            }
                            i = (i + 1) & (SLOTS - 1);
                            entry = lookup[i];
                        }
                        *dst = (entry >> 24) as u8;
                    }
                }
            }
            1
        })
    })
}

#[no_mangle]
pub extern "C" fn atlas_finish() -> u32 {
    ATLAS.with(|a| {
        let mut a = a.borrow_mut();
        if a.width == 0 {
            return 0;
        }
        a.width = 0;
        let Atlas { data, colors, .. } = &mut *a;
        // Renumber direct colours in ascending RGB order. At most 254
        // grays and 252 direct colours fit before the fallback above.
        let mut translation = [0u8; 256];
        translation[1] = 1;
        translation[2] = 2;
        let mut index = 3;
        colors.sort_unstable_by_key(|entry| entry & RGB);
        data[..4].copy_from_slice(&(colors.len() as u32).to_le_bytes());
        for (color, dst) in colors.iter().zip(data[4..HEADER].chunks_exact_mut(4)) {
            let id = (color >> 24) as usize;
            if id >= 3 {
                translation[id] = index;
                index += 1;
            }
            dst.copy_from_slice(&(color & RGB).to_le_bytes());
        }
        // A byte in 0..=2 is already final. Test eight at a time.
        // Any high bit or both low bits set means at least one
        // direct colour needs the sorted palette translation.
        let (groups, remainder) = data[HEADER..].as_chunks_mut::<8>();
        for group in groups {
            let bits = u64::from_le_bytes(*group);
            if (bits & 0xfcfc_fcfc_fcfc_fcfc) | (bits & (bits >> 1) & 0x0101_0101_0101_0101) == 0 {
                continue;
            }
            for x in group {
                *x = translation[*x as usize];
            }
        }
        for pixel in remainder {
            *pixel = translation[*pixel as usize];
        }
        with_output(|out| {
            std::mem::swap(out, data);
            1
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn layer(x: u32, pixels: &[[u8; 3]]) {
        crate::INPUT.with(|input| *input.borrow_mut() = pixels.as_flattened().to_vec());
        assert_eq!(atlas_layer(x, 0, pixels.len() as u32, 1), 1);
    }

    #[test]
    fn remaps_direct_colours_in_mixed_blocks_and_the_tail() {
        assert_eq!(atlas_begin(27, 1), 1);
        layer(0, &[[255; 3]; 24]);
        layer(8, &[[0; 3]; 8]);
        // The first colour has provisional index 3, but sorts second.
        layer(
            16,
            &[
                [9, 1, 1],
                [6; 3],
                [0; 3],
                [255; 3],
                [6; 3],
                [6; 3],
                [6; 3],
                [6; 3],
                [1, 1, 2],
                [6; 3],
                [9, 1, 1],
            ],
        );
        assert_eq!(atlas_finish(), 1);
        crate::OUTPUT.with(|output| {
            let data = output.borrow();
            let texels = &data[HEADER..HEADER + 27];
            assert_eq!(texels[..8], [2; 8]);
            assert_eq!(texels[8..16], [0; 8]);
            assert_eq!(texels[16..], [4, 1, 0, 2, 1, 1, 1, 1, 3, 1, 4]);
        });
    }
}
