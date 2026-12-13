//! Read an already masked layer, including authored static layers. Inputs
//! are a table of marker colours, the active RGB rows and optional Mines
//! connectivity. The output is the worker's native four-word spawn packet.
use crate::{with_input, with_output, MAX_BYTES};

const WHITE: u32 = 0xff_ffff;
const SLOTS: usize = 512;
fn bucket(color: u32) -> usize {
    (color.wrapping_mul(0x9e37_79b1) >> 23) as usize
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
        if input.len() != bytes + n * (3 + contacts as usize) {
            return 0;
        }
        let (entries, body) = input.split_at(bytes);
        let (pixels, open) = body.split_at(n * 3);
        // One-based index in the high byte, with the complete RGB in
        // the lower three. Resolve collisions and keep the first match.
        let mut lookup = [0u32; SLOTS];
        for (i, word) in entries.chunks_exact(4).enumerate() {
            let color = u32::from_le_bytes([word[0], word[1], word[2], word[3]]);
            if color == 0 || color >= WHITE {
                continue;
            }
            let mut slot = bucket(color);
            while lookup[slot] != 0 && lookup[slot] & WHITE != color {
                slot = (slot + 1) & (SLOTS - 1)
            }
            if lookup[slot] == 0 {
                lookup[slot] = color | ((i as u32 + 1) << 24)
            }
        }
        with_output(|out| {
            for (i, px) in pixels.chunks_exact(3).enumerate() {
                let color = u32::from_be_bytes([0, px[0], px[1], px[2]]);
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
            1
        })
    })
}
