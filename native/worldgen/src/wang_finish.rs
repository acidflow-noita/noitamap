//! Complete only an accepted Wang candidate. No calls here affect
//! corner placement or advance the stream used on the next retry.
use super::{rgb_at, Overlay, Stream, Work, HEADER_ROWS, MODULUS, RANDOM_WALL, RANDOM_WALL_RGB};

// Mark before pushing, so each cell is visited at most once. No further
// randomness is consumed while walking a connected colour component.
fn fill(image: &mut [u8], width: usize, queue: &mut Vec<u32>, start: usize, from: u32, to: u32) {
    if from == to || rgb_at(image, start) != from {
        return;
    }
    let cells = image.len() / 3;
    let bytes = to.to_be_bytes();
    queue.clear();
    queue.push(start as u32);
    image[3 * start..3 * start + 3].copy_from_slice(&bytes[1..]);
    while let Some(i) = queue.pop() {
        let i = i as usize;
        let mut visit = |next: usize| {
            if rgb_at(image, next) == from {
                image[next * 3..next * 3 + 3].copy_from_slice(&bytes[1..]);
                queue.push(next as u32);
            }
        };
        if i + width < cells {
            visit(i + width)
        }
        if i >= width {
            visit(i - width)
        }
        let col = i % width;
        if col > 0 {
            visit(i - 1)
        }
        if col + 1 < width {
            visit(i + 1)
        }
    }
}

impl Work {
    pub(super) fn finish(
        &mut self,
        w: usize,
        h: usize,
        seed: u32,
        ng: u32,
        has_random_walls: bool,
        entrance: Option<&Overlay>,
        palette: &[u8],
    ) -> bool {
        // Room bounds are inclusive. Boundary markers may have no interior.
        for &[_, left, top, right, bottom] in &self.rooms {
            if left > right || top > bottom {
                continue;
            }
            for y in top..=bottom {
                let begin = 3 * (y as usize * w + left as usize);
                let length = 3 * (right - left + 1) as usize;
                self.pixels[begin..begin + length].fill(0);
            }
        }
        if let Some(mask) = entrance {
            mask.apply(self, w, h, true)
        }
        // No operation before this pass adds the random wall marker.
        // Most templates never contain it, so neither scan is necessary.
        if has_random_walls {
            for &xy in &self.path {
                let index = (xy >> 16) as usize * w + (xy & 65535) as usize;
                fill(&mut self.pixels, w, &mut self.queue, index, RANDOM_WALL, 0);
            }
            // The wall/air coin flip is keyed to the original world seed,
            // including in NG+. Its scan starts on row four, but connected
            // cells can run back into the top padding.
            let mut coin = Stream::seeded(seed as u64);
            for i in HEADER_ROWS * w..w * h {
                if self.pixels[3 * i] != RANDOM_WALL_RGB[0]
                    || rgb_at(&self.pixels, i) != RANDOM_WALL
                {
                    continue;
                }
                coin.advance();
                let color = if coin.0 <= MODULUS / 2 { 0xffffff } else { 0 };
                fill(&mut self.pixels, w, &mut self.queue, i, RANDOM_WALL, color);
            }
        }
        // The optional replacement colours use the complete width,
        // unlike the repeating corner grid. Each rule resets its stream.
        if !palette.is_empty() {
            if palette.len() % 4 != 0 || palette.len() > 4096 {
                return false;
            }
            let value = |i: usize| {
                u32::from_le_bytes([palette[i], palette[i + 1], palette[i + 2], palette[i + 3]])
            };
            let mut pos = 0;
            while pos < palette.len() {
                if pos + 8 > palette.len() {
                    return false;
                }
                let from = value(pos);
                let n = value(pos + 4) as usize;
                pos += 8;
                if n == 0 || n > (palette.len() - pos) / 4 {
                    return false;
                }
                let total = seed as u64 + ng as u64;
                let mut rng = Stream::seeded(total);
                for _ in 0..=w % 11 + (total % 12) as usize {
                    rng.advance()
                }
                for i in HEADER_ROWS * w..w * h {
                    if rgb_at(&self.pixels, i) != from {
                        continue;
                    }
                    rng.advance();
                    let index = ((rng.0 as f64 / MODULUS as f64) * n as f64) as usize;
                    // The fixed state draws exactly one. The reference
                    // coerces this missing array element to black.
                    let target = if index < n { value(pos + index * 4) } else { 0 };
                    fill(&mut self.pixels, w, &mut self.queue, i, from, target);
                }
                pos += 4 * n;
            }
        }
        true
    }

    pub(super) fn repeat(&mut self, w: usize, h: usize) {
        if w > 1024 {
            for row in HEADER_ROWS..h.min(HEADER_ROWS + 1024) {
                let source = row * w * 3;
                for x in (1024..w).step_by(1024) {
                    let count = (w - x).min(1024) * 3;
                    self.pixels
                        .copy_within(source..source + count, source + x * 3);
                }
            }
        }
        for row in (HEADER_ROWS + 1024..h).step_by(1024) {
            let source = HEADER_ROWS * w * 3;
            let count = (h - row).min(1024) * w * 3;
            self.pixels.copy_within(source..source + count, row * w * 3);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clear_path_can_reach_padding_but_cannot_wrap_rows() {
        let mut pixels = vec![0; 6 * 3 * 3];
        for i in [11, 12, 15] {
            pixels[3 * i..3 * i + 3].copy_from_slice(&[0xc0, 0xff, 0xee]);
        }
        fill(&mut pixels, 3, &mut Vec::new(), 15, RANDOM_WALL, 0);
        assert_eq!(rgb_at(&pixels, 11), RANDOM_WALL);
        assert_eq!(rgb_at(&pixels, 12), 0);
        assert_eq!(rgb_at(&pixels, 15), 0);
    }

    #[test]
    fn repeat_copies_only_the_active_field_across_both_axes() {
        let (w, h) = (2050, 1030);
        let mut work = Work::default();
        work.pixels.resize(3 * w * h, 0);
        work.pixels[0] = 17;
        work.pixels[3 * (HEADER_ROWS * w + 1)] = 42;
        work.repeat(w, h);
        assert_eq!(work.pixels[0], 17);
        assert_eq!(work.pixels[3 * 1024], 0);
        for y in [4, 1028] {
            for x in [1, 1025, 2049] {
                assert_eq!(work.pixels[3 * (w * y + x)], 42);
            }
        }
    }
}
