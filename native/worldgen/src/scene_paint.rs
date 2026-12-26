//! World-space material painting. Only the immutable atlas is retained.
//! Paint in RGBA byte order, including RGB under zero alpha: the later
//! edge and liquid passes look at material identity separately from alpha.
use super::{
    pyramid::density,
    scene_bands::{read_bands, select, FIELDS, LIMIT},
    with_input, with_output, RefCell,
};

#[derive(Clone, Copy, Default)]
struct Recipe {
    rgba: u32,
    entry: usize,
}
#[derive(Clone, Copy)]
struct Rect {
    start: usize,
    w: i32,
    h: i32,
}
struct PaintAtlas {
    width: usize,
    pixels: Vec<u8>,
    rects: Vec<Rect>,
    colors: Vec<(u32, Recipe)>,
    perms: [u8; 512],
}

thread_local! {
    static ATLAS: RefCell<Option<PaintAtlas>> = const { RefCell::new(None) };
}

#[inline]
fn word(b: &[u8]) -> u32 {
    u32::from_le_bytes(b[..4].try_into().unwrap())
}
fn recipe(b: &[u8], entries: usize) -> Option<Recipe> {
    let entry = word(&b[4..]) as usize;
    (entry <= entries).then(|| Recipe {
        rgba: word(b),
        entry,
    })
}
#[inline]
fn slot(key: u32, mask: usize) -> usize {
    ((key ^ (key >> 13)).wrapping_mul(0x9e3779b1) >> 16) as usize & mask
}

impl PaintAtlas {
    // Two noise permutations, 1-based atlas rectangles, Wang RGB lookup
    // triples, then tightly packed RGBA. All sizes are checked before reads.
    fn decode(data: &[u8], w: usize, h: usize, entries: usize, n: usize) -> Option<Self> {
        if !(1..=4096).contains(&w)
            || !(1..=4096).contains(&h)
            || entries > 4096
            || n > 4096
            || data.len() != 512 + entries * 8 + n * 12 + w * h * 4
        {
            return None;
        }
        let perms = data[..512].try_into().ok()?;
        let end = 512 + entries * 8;
        let mut rects = Vec::with_capacity(entries);
        for row in data[512..end].chunks_exact(8) {
            let coord = |i: usize| u16::from_le_bytes([row[i], row[i + 1]]) as usize;
            let (x, y, rw, rh) = (coord(0), coord(2), coord(4), coord(6));
            if rw == 0 || rh == 0 || x + rw > w || y + rh > h {
                return None;
            }
            rects.push(Rect {
                start: y * w + x,
                w: rw as i32,
                h: rh as i32,
            });
        }
        let mut colors = vec![(u32::MAX, Recipe::default()); (n * 2).next_power_of_two()];
        let mask = colors.len() - 1;
        for row in data[end..end + n * 12].chunks_exact(12) {
            let key = word(row);
            if key > 0xffffff {
                return None;
            }
            let mut i = slot(key, mask);
            while colors[i].0 != u32::MAX && colors[i].0 != key {
                i = (i + 1) & mask;
            }
            colors[i] = (key, recipe(&row[4..], entries)?);
        }
        Some(Self {
            width: w,
            pixels: data[end + n * 12..].to_vec(),
            rects,
            colors,
            perms,
        })
    }

    #[inline]
    fn color(&self, rgb: u32) -> Option<Recipe> {
        let mask = self.colors.len() - 1;
        let mut i = slot(rgb, mask);
        loop {
            let (key, value) = self.colors[i];
            if key == rgb {
                return Some(value);
            }
            if key == u32::MAX {
                return None;
            }
            i = (i + 1) & mask;
        }
    }

    fn paint(
        &self,
        data: &[u8],
        x: i32,
        y: i32,
        w: usize,
        h: usize,
        n: usize,
        out: &mut Vec<u8>,
    ) -> u32 {
        // First 16 bytes: force-air color, solid fill recipe, reserved.
        // A band can apply on only part of a scene. Filter per row, keeping
        // declaration order and double-precision inclusive world-Y bounds.
        let end = 32 + n * FIELDS * 8;
        let offset = end + n * 24;
        if data.len() != offset + w * h * 4 {
            return 0;
        }
        let bg = word(data) & 0xffffff;
        let Some(fill) = recipe(&data[4..], self.rects.len()) else {
            return 0;
        };
        let (min, max, mut bands) = read_bands(&data[16..end], n);
        let mut colors = [Recipe::default(); LIMIT];
        let mut limits = [(0., 0.); LIMIT];
        for (i, b) in data[end..offset].chunks_exact(24).enumerate() {
            let Some(p) = recipe(&b[16..], self.rects.len()) else {
                return 0;
            };
            colors[i] = p;
            bands[i][0] = (i + 1) as f64;
            limits[i] = (
                f64::from_le_bytes(b[..8].try_into().unwrap()),
                f64::from_le_bytes(b[8..16].try_into().unwrap()),
            );
        }
        let source = &data[offset..];
        out.extend_from_slice(source);
        out.resize(source.len() * 2, 0);
        let (pixels, mask) = out.split_at_mut(source.len());
        let mut masked = false;
        let mut active = [[0.; FIELDS]; LIMIT];
        for (j, row) in pixels.chunks_exact_mut(w * 4).enumerate() {
            let wy = y + j as i32;
            let mut count = 0;
            for i in 0..n {
                let (lo, hi) = limits[i];
                if lo <= wy as f64 && wy as f64 <= hi {
                    active[count] = bands[i];
                    count += 1;
                }
            }
            for (i, pixel) in row.chunks_exact_mut(4).enumerate() {
                if pixel[3] == 0 {
                    continue;
                }
                let rgb = word(pixel) & 0xffffff;
                let wx = x + i as i32;
                let rgba = if rgb == 0x420000 {
                    bg // FORCE AIR also erases a previously rendered layer.
                } else {
                    let p = if pixel[0] > 0 && pixel[0] == pixel[1] && pixel[1] == pixel[2] {
                        if n == 0 {
                            fill
                        } else {
                            let d = density(&self.perms, wx, wy, 1.);
                            let id = select(&self.perms, &active[..count], wx, wy, d, min, max);
                            if id == 0 {
                                pixel[3] = 0;
                                mask[(j * w + i) * 4 + 3] = 255;
                                masked = true;
                                continue;
                            }
                            colors[id as usize - 1]
                        }
                    } else if let Some(p) = self.color(rgb) {
                        p
                    } else {
                        continue; // unknown literal RGBA
                    };
                    if p.entry == 0 {
                        p.rgba
                    } else {
                        let r = self.rects[p.entry - 1];
                        let at = r.start
                            + self.width * wy.rem_euclid(r.h) as usize
                            + wx.rem_euclid(r.w) as usize;
                        let texel = word(&self.pixels[at * 4..]);
                        if texel >> 24 == 0 {
                            // A hole in a texture leaves the underlay alone.
                            pixel[3] = 0;
                            continue;
                        }
                        texel
                    }
                };
                let a = (rgba >> 24) as u8;
                pixel[..3].copy_from_slice(&rgba.to_le_bytes()[..3]);
                if a < 255 {
                    pixel[3] = a;
                    mask[(j * w + i) * 4 + 3] = 255;
                    masked = true;
                }
            }
        }
        if masked {
            2
        } else {
            out.truncate(source.len());
            1
        }
    }
}

#[no_mangle]
pub extern "C" fn scene_atlas(w: u32, h: u32, entries: u32, n: u32) -> u32 {
    with_input(|data| {
        let Some(atlas) =
            PaintAtlas::decode(data, w as usize, h as usize, entries as usize, n as usize)
        else {
            return 0;
        };
        ATLAS.with(|cell| *cell.borrow_mut() = Some(atlas));
        1
    })
}

#[no_mangle]
pub extern "C" fn scene_paint(x: i32, y: i32, w: u32, h: u32, n: u32) -> u32 {
    if x.unsigned_abs() > 500000
        || y.unsigned_abs() > 500000
        || n as usize > LIMIT
        || !(1..=4096).contains(&w)
        || !(1..=4096).contains(&h)
        || w * h > 4_194_304
    {
        return 0;
    }
    ATLAS.with(|cell| {
        let held = cell.borrow();
        let Some(atlas) = held.as_ref() else {
            return 0;
        };
        with_input(|data| {
            with_output(|out| atlas.paint(data, x, y, w as usize, h as usize, n as usize, out))
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_atlas_and_packet_before_indexing() {
        let mut data = vec![0; 512 + 8 + 12 + 4];
        assert!(PaintAtlas::decode(&data, 1, 1, 1, 1).is_none());
        data[516] = 1;
        data[518] = 1;
        data[528] = 2; // out-of-range texture
        assert!(PaintAtlas::decode(&data, 1, 1, 1, 1).is_none());
        data[528] = 1;
        let atlas = PaintAtlas::decode(&data, 1, 1, 1, 1).unwrap();
        assert!(PaintAtlas::decode(&data[1..], 1, 1, 1, 1).is_none());
        assert_eq!(atlas.paint(&[0; 35], -1, 0, 1, 1, 0, &mut Vec::new()), 0);
        assert_eq!(scene_paint(0, 0, u32::MAX, 2, 0), 0);
    }

    #[test]
    fn force_air_and_transparent_texels_have_distinct_masks() {
        let mut data = vec![0; 512 + 8 + 12 + 4];
        data[516] = 1;
        data[518] = 1;
        data[520] = 5;
        data[528] = 1;
        let atlas = PaintAtlas::decode(&data, 1, 1, 1, 1).unwrap();
        let mut input = vec![0; 32];
        input.extend_from_slice(&[0, 0, 66, 255, 5, 0, 0, 255]);
        let mut out = Vec::new();
        assert_eq!(atlas.paint(&input, -31, 9, 2, 1, 0, &mut out), 2);
        assert_eq!(out, [0, 0, 0, 0, 5, 0, 0, 0, 0, 0, 0, 255, 0, 0, 0, 0]);
    }
}
