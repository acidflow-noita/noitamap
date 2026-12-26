//! Read an already masked layer, including authored static layers. Inputs
//! are a table of marker colours, the active RGB rows and optional Mines
//! connectivity. The output is the worker's native four-word spawn packet.
use crate::{with_input, with_output, MAX_BYTES};

const WHITE: u32 = 0xff_ffff;
const SLOTS: usize = 512;
fn bucket(color: u32) -> usize {
    (color.wrapping_mul(0x9e37_79b1) >> 23) as usize
}

// Eight RGB pixels occupy three adjacent 64-bit words. Compare every
// neighbouring byte, ignoring the B→R transition between pixels. This
// detects mixed shades too, including sharp black/white mask boundaries.
#[inline]
pub(super) fn grayscale(block: &[u8]) -> bool {
    let a = u64::from_le_bytes(block[0..8].try_into().unwrap());
    let b = u64::from_le_bytes(block[8..16].try_into().unwrap());
    let c = u64::from_le_bytes(block[16..24].try_into().unwrap());
    let different = ((a ^ ((a >> 8) | (b << 56))) & 0xffff_00ff_ff00_ffff)
        | ((b ^ ((b >> 8) | (c << 56))) & 0xff00_ffff_00ff_ff00)
        | ((c ^ (c >> 8)) & 0x00ff_ff00_ffff_00ff);
    different == 0
}

#[no_mangle]
pub extern "C" fn wang_scan(
    width: u32,
    height: u32,
    x: i32,
    y: i32,
    biome: i32,
    colors: u32,
    contacts: u32,
) -> u32 {
    scan(width, height, x, y, biome, colors, contacts, 0)
}

/// The layout worker has already applied its chunk mask to this region.
/// Only the callback colours and optional mine contacts cross back.
#[no_mangle]
pub extern "C" fn wang_scan_view(
    width: u32,
    height: u32,
    x: i32,
    y: i32,
    biome: i32,
    colors: u32,
    contacts: u32,
    receipt: u32,
) -> u32 {
    if receipt == 0 {
        return 0;
    }
    scan(width, height, x, y, biome, colors, contacts, receipt)
}

fn scan(
    width: u32,
    height: u32,
    x: i32,
    y: i32,
    biome: i32,
    colors: u32,
    contacts: u32,
    receipt: u32,
) -> u32 {
    if !(1..=3584).contains(&width)
        || !(1..=2458).contains(&height)
        || !(1..=255).contains(&colors)
        || biome < 0
        || contacts > 1
        || x.checked_add((width as i32 - 1) * 10).is_none()
        || y.checked_add((height as i32 - 1) * 10).is_none()
    {
        return 0;
    }
    with_input(|input| {
        let bytes = colors as usize * 4;
        let n = (width * height) as usize;
        let rgb = if receipt == 0 { n * 3 } else { 0 };
        if input.len() != bytes + rgb + n * contacts as usize {
            return 0;
        }
        let (entries, body) = input.split_at(bytes);
        let (pixels, open) = body.split_at(rgb);
        // One-based index in the high byte, with the complete RGB in
        // the lower three. Resolve collisions and keep the first match.
        let mut lookup = [0u32; SLOTS];
        let mut gray_marker = false;
        for (i, word) in entries.chunks_exact(4).enumerate() {
            let color = u32::from_le_bytes([word[0], word[1], word[2], word[3]]);
            if color == 0 || color >= WHITE {
                continue;
            }
            gray_marker |= color & 0xffff == color >> 8;
            // Match the byte order of the input buffer once per marker.
            let color = color.swap_bytes() >> 8;
            let mut slot = bucket(color);
            while lookup[slot] != 0 && lookup[slot] & WHITE != color {
                slot = (slot + 1) & (SLOTS - 1)
            }
            if lookup[slot] == 0 {
                lookup[slot] = color | ((i as u32 + 1) << 24)
            }
        }
        let emit = |pixels: &[u8]| {
            with_output(|out| {
                for (group, block) in pixels.chunks(24).enumerate() {
                    if !gray_marker && block.len() == 24 && grayscale(block) {
                        continue;
                    }
                    for (j, px) in block.chunks_exact(3).enumerate() {
                        let i = group * 8 + j;
                        let color = u32::from_le_bytes([px[0], px[1], px[2], 0]);
                        if color == 0 || color == WHITE {
                            continue;
                        }
                        let mut slot = bucket(color);
                        while lookup[slot] != 0 {
                            if lookup[slot] & WHITE == color {
                                if out.len() > MAX_BYTES - 16 {
                                    return 0;
                                }
                                let flag = if contacts != 0 && open[i] != 0 {
                                    !biome
                                } else {
                                    biome
                                };
                                let row = y + 10 * (i as u32 / width) as i32;
                                let col = x + 10 * (i as u32 % width) as i32;
                                let index = (lookup[slot] >> 24) - 1;
                                out.extend_from_slice(&flag.to_le_bytes());
                                out.extend_from_slice(&col.to_le_bytes());
                                out.extend_from_slice(&row.to_le_bytes());
                                out.extend_from_slice(&index.to_le_bytes());
                                break;
                            }
                            slot = (slot + 1) & (SLOTS - 1);
                        }
                    }
                }
                1
            })
        };
        if receipt == 0 {
            emit(pixels)
        } else {
            super::wang::with_current_pixels(receipt, width as usize, height as usize, emit)
        }
    })
}
