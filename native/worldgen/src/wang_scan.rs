//! Read an already masked layer, including authored static layers. Inputs
//! are a table of marker colours, the active RGB rows and optional Mines
//! connectivity. The output is the worker's native four-word spawn packet.
use crate::{with_input, with_output, MAX_BYTES};

const WHITE: u32 = 0xff_ffff;
const SLOTS: usize = 1024;

fn bucket(color: u32) -> usize {
    // The full atlas and the classic fork each use small per-biome palettes.
    // This multiplier gives distinct slots within each shipped palette. Collisions
    // in custom or future tables still use linear probing and first-match order.
    (color.wrapping_mul(0x9e37_918b) >> 22) as usize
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
        // Put the one-based index in the low byte of the exact RGB key.
        // A zero word denotes a vacant slot. Preserve the first callback.
        let mut lookup = [0u32; SLOTS];
        let mut collisions = false;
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
            while lookup[slot] != 0 && lookup[slot] >> 8 != color {
                collisions = true;
                slot = (slot + 1) & (SLOTS - 1)
            }
            if lookup[slot] == 0 {
                lookup[slot] = (color << 8) | (i as u32 + 1)
            }
        }
        let emit = |pixels: &[u8]| {
            with_output(|out| {
                for (group, block) in pixels.chunks(24).enumerate() {
                    if !gray_marker && block.len() == 24 && grayscale(block) {
                        continue;
                    }
                    for (j, px) in block.chunks_exact(3).enumerate() {
                        let color = u32::from_le_bytes([px[0], px[1], px[2], 0]);
                        let mut slot = bucket(color);
                        // XOR cancels the upper three bytes only for an exact colour.
                        // A valid match then maps to 0..=254. Empty black wraps to MAX.
                        let mut index = (lookup[slot] ^ (color << 8)).wrapping_sub(1);
                        if index >= 255 {
                            if !collisions {
                                continue;
                            }
                            while lookup[slot] != 0 && index >= 255 {
                                slot = (slot + 1) & (SLOTS - 1);
                                index = (lookup[slot] ^ (color << 8)).wrapping_sub(1);
                            }
                            if index >= 255 {
                                continue;
                            }
                        }
                        if out.len() > MAX_BYTES - 16 {
                            return 0;
                        }
                        let i = group * 8 + j;
                        let flag = if contacts != 0 && open[i] != 0 {
                            !biome
                        } else {
                            biome
                        };
                        let row = y + 10 * (i as u32 / width) as i32;
                        let col = x + 10 * (i as u32 % width) as i32;
                        out.extend_from_slice(&flag.to_le_bytes());
                        out.extend_from_slice(&col.to_le_bytes());
                        out.extend_from_slice(&row.to_le_bytes());
                        out.extend_from_slice(&index.to_le_bytes());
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

#[cfg(test)]
mod tests {
    use super::*;

    // Use a linear first-match search as the oracle, independent of the lookup.
    fn check(palette: &[u32], pixels: &[u32], width: usize, contacts: bool) {
        assert_eq!(pixels.len() % width, 0);
        crate::INPUT.with(|input| {
            let mut bytes = input.borrow_mut();
            bytes.clear();
            for color in palette {
                bytes.extend_from_slice(&color.to_le_bytes());
            }
            for pixel in pixels {
                bytes.extend_from_slice(&pixel.to_be_bytes()[1..]);
            }
            if contacts {
                bytes.extend((0..pixels.len()).map(|i| (i % 2 == 0) as u8));
            }
        });
        let height = pixels.len() / width;
        assert_eq!(
            wang_scan(
                width as u32,
                height as u32,
                -733,
                103,
                7,
                palette.len() as u32,
                contacts as u32
            ),
            1
        );

        let mut expected = Vec::new();
        for (i, &color) in pixels.iter().enumerate() {
            if color == 0 || color == WHITE {
                continue;
            }
            if let Some(id) = palette.iter().position(|&entry| entry == color) {
                let flag = if contacts && i % 2 == 0 { !7 } else { 7 };
                expected.extend_from_slice(&[
                    flag,
                    -733 + (i % width) as i32 * 10,
                    103 + (i / width) as i32 * 10,
                    id as i32,
                ]);
            }
        }
        crate::OUTPUT.with(|output| {
            let actual: Vec<i32> = output
                .borrow()
                .chunks_exact(4)
                .map(|word| i32::from_le_bytes(word.try_into().unwrap()))
                .collect();
            assert_eq!(actual, expected);
        });
    }

    #[test]
    fn direct_lookup_preserves_the_last_index_and_partial_blocks() {
        let mut palette = [0; 255];
        palette[0] = WHITE;
        palette[1] = 0x1000001;
        palette[254] = 0x123456;
        let pixels = [
            0, WHITE, 1, 0x123456, 0x123455, 0, 0x123456, WHITE, 0x123456,
        ];
        check(&palette, &pixels, 3, false);
    }

    #[test]
    fn probe_wrap_preserves_duplicates_contacts_and_gray_markers() {
        let colors: Vec<u32> = (1..WHITE)
            .filter(|color| bucket(color.swap_bytes() >> 8) == SLOTS - 1)
            .take(4)
            .collect();
        let gray = 0x7f7f7f;
        let palette = [colors[0], colors[1], colors[1], colors[2], gray, 0, WHITE];
        let pixels = [
            gray, 0, WHITE, gray, 0, WHITE, gray, 0, colors[3], colors[1], colors[2], colors[0],
        ];
        check(&palette, &pixels, 4, true);
    }
}
