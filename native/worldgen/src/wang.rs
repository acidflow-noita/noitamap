//! Corner Wang regions in the map's 10-pixel grid. A template and the
//! entrance overlay are registered once per worker. Only the final accepted
//! region is copied across the Wasm boundary, including all placement data.
use crate::{with_input, with_output};
use std::cell::RefCell;

#[path = "wang_finish.rs"]
mod finish;

const HEADER_ROWS: usize = 4;
const RANDOM_WALL: u32 = 0xc0ffee;
const RANDOM_WALL_RGB: [u8; 3] = {
    let [_, red, green, blue] = RANDOM_WALL.to_be_bytes();
    [red, green, blue]
};
const CHECK_ROUTE: u32 = 1;
const BLOCK_ROOMS: u32 = 2;
const MINE: u32 = 4;
const NIGHTMARE: u32 = 8;
const FINISH: u32 = 16;
const COLORS: u32 = 32;
const MAX_RETRIES: u32 = 99;
const MODULUS: u32 = 0x7fff_ffff;

#[derive(Clone, Copy)]
struct Stream(u32);

impl Stream {
    fn seeded(total: u64) -> Self {
        let mut state = Self(if total >= MODULUS as u64 {
            (total / 2) as u32
        } else {
            total as u32
        });
        state.advance();
        state
    }

    fn for_region(seed: u32, ng_plus: u32, width: usize, advance: u32) -> Self {
        let total = seed as u64 + ng_plus as u64;
        let mut s = Self::seeded(total);
        let draws = (width.min(1024) % 11) as u32 + (total % 12) as u32 + advance;
        for _ in 0..draws {
            s.advance();
        }
        s
    }

    #[inline]
    fn advance(&mut self) {
        // 2^31 is congruent to 1 modulo 2^31-1. The two halves of this
        // product sum to less than twice the modulus for every u32 seed.
        let product = self.0 as u64 * 16807;
        let reduced = (product as u32 & MODULUS) + (product >> 31) as u32;
        self.0 = match reduced {
            0 => MODULUS,
            n if n > MODULUS => n - MODULUS,
            n => n,
        };
    }

    #[inline]
    fn draw(&mut self) -> u32 {
        self.advance();
        // Preserve the two separate floating-point rounding steps of NextU.
        (self.0 as f64 * 4.656612875e-10 * 2147483645.0) as u32
    }

    fn attempt(mut self) -> Self {
        self.0 = self.draw();
        self.advance();
        self
    }
}

// Tile order is mixed radix. The first three corner colours select a
// column, then comes the variation, then the opposite three corners.
// Computing the exact rank avoids repeated linear searches in the atlas.
struct Tiles {
    rgb: Vec<u8>,
    routes: Vec<Step>,
    has_random_walls: bool,
    width: usize,
    height: usize,
    counts: [usize; 6],
    variants: usize,
}

impl Tiles {
    fn parse(
        source: &[u8],
        pitch: usize,
        top: usize,
        w: usize,
        h: usize,
        counts: [usize; 6],
        repeat_x: usize,
        repeat_y: usize,
    ) -> Option<Self> {
        let cols = counts[..3]
            .iter()
            .product::<usize>()
            .checked_mul(repeat_x)?;
        let rows = counts[3..]
            .iter()
            .product::<usize>()
            .checked_mul(repeat_y)?;
        let total = cols.checked_mul(rows)?;
        if total == 0
            || total > 0x4000
            || cols * (w + 3) > pitch
            || top + rows * (h + 3) > source.len() / (pitch * 4)
        {
            return None;
        }
        let bytes = total * w * h * 3;
        if bytes > 8 * 1024 * 1024 {
            return None;
        }
        let mut rgb = vec![0; bytes];
        let mut has_random_walls = false;
        let mut dest = rgb.chunks_exact_mut(3 * w);
        for row in 0..rows {
            for col in 0..cols {
                let start = (top + row * (h + 3) + 1) * pitch + col * (w + 3) + 1;
                for y in 0..h {
                    let offset = (start + y * pitch) * 4;
                    let pixels = source[offset..offset + 4 * w].chunks_exact(4);
                    for (src, dst) in pixels.zip(dest.next()?.chunks_exact_mut(3)) {
                        has_random_walls |= src[..3] == RANDOM_WALL_RGB;
                        dst.copy_from_slice(&src[..3]);
                    }
                }
            }
        }
        Some(Self {
            rgb,
            routes: Vec::new(),
            has_random_walls,
            width: w,
            height: h,
            counts,
            variants: repeat_x * repeat_y,
        })
    }

    // Populate only atlases that need a route. A later world can use
    // the same registered atlas for a region of a different shape. The
    // immutable copy costs one byte per three registered RGB bytes.
    fn prepare_routes(&mut self) {
        if self.routes.is_empty() {
            self.routes = self
                .rgb
                .as_chunks::<3>()
                .0
                .iter()
                .map(|&[r, g, b]| {
                    if matches!(u32::from_be_bytes([0, r, g, b]), 0 | RANDOM_WALL) {
                        Step::Open
                    } else {
                        Step::Blocked
                    }
                })
                .collect();
        }
    }

    fn count(&self) -> usize {
        self.rgb.len() / (self.width * self.height * 3)
    }

    #[inline]
    fn choose(&self, grid: &[u8], next: usize, other: usize, rng: &mut Stream) -> usize {
        let [a, b, c, d, e, _] = self.counts;
        let triple = |offset: usize, m: usize, n: usize| {
            grid[offset] as usize
                + m * (grid[offset + next] as usize + n * grid[offset + 2 * next] as usize)
        };
        let variant = rng.draw() as usize % self.variants;
        triple(0, a, b) + a * b * c * (variant + self.variants * triple(other, d, e))
    }

    fn draw(
        &self,
        id: usize,
        x: i32,
        y: i32,
        pitch: usize,
        output: &mut [u8],
        routes: &mut [Step],
    ) {
        let w = pitch.min(1024);
        let h = (output.len() / (3 * pitch)).min(1024 + HEADER_ROWS);
        let left = x.max(0) as usize;
        let right = (x + self.width as i32).max(0) as usize;
        if left >= right.min(w) {
            return;
        }
        let bytes = (right.min(w) - left) * 3;
        let top = y.max(0) as usize;
        let bottom = ((y + self.height as i32).max(0) as usize).min(h);
        let tx = left as i32 - x;
        let mut source =
            ((id * self.height + (top as i32 - y) as usize) * self.width + tx as usize) * 3;
        let mut dest = (top * pitch + left) * 3;
        // Keep the RGB and predecessor planes aligned at clipped edges.
        // Room reservations and entrance edits update both before search.
        let mut at = (top + 1) * (pitch + 2) + left + 1;
        for _ in top..bottom {
            if !routes.is_empty() {
                let off = source / 3;
                routes[at..at + bytes / 3].copy_from_slice(&self.routes[off..off + bytes / 3]);
                at += pitch + 2;
            }
            output[dest..dest + bytes].copy_from_slice(&self.rgb[source..source + bytes]);
            dest += pitch * 3;
            source += self.width * 3;
        }
    }
}

struct Template {
    side: usize,
    palette: [u32; 4],
    horizontal: Tiles,
    vertical: Tiles,
}

impl Template {
    fn parse(input: &[u8], width: usize, height: usize) -> Option<Self> {
        if !valid_rgba(input, width, height) || width < 3 {
            return None;
        }
        // The last eight RGB channels of the top row carry the atlas layout.
        let header = |i: usize| {
            let k = width * 3 - 1 - i;
            (input[4 * (k / 3) + k % 3] ^ (55 * i) as u8) as usize
        };
        let [a, b, c, d, rx, ry, s, kind] = std::array::from_fn(header);
        if kind != 0xc0 || !(4..=100).contains(&s) || [a, b, c, d, rx, ry].contains(&0) {
            return None;
        }
        let horizontal = Tiles::parse(input, width, 2, s * 2, s, [b, c, d, a, b, c], rx, ry)?;
        let top = 4 + (s + 3) * a * b * c * ry;
        let vertical = Tiles::parse(input, width, top, s, s * 2, [a, d, c, b, a, d], ry, rx)?;
        Some(Self {
            side: s,
            palette: [a as u32, b as u32, c as u32, d as u32],
            horizontal,
            vertical,
        })
    }

    fn corners(&self, rng: &mut Stream, cols: usize, rows: usize, grid: &mut Vec<u8>) {
        grid.resize(cols * rows, 0);
        for (y, row) in grid.chunks_exact_mut(cols).enumerate() {
            for (x, cell) in row.iter_mut().enumerate() {
                let phase = (x + 5 - (y & 3)) & 3;
                *cell = (rng.draw() % self.palette[phase]) as u8;
            }
        }
        // Disrupt both orientations of a repeating diagonal. The first
        // edit changes the second test, and both consume the same stream.
        for y in 0..rows - 3 {
            for x in 0..cols - 3 {
                let i = y * cols + x;
                let phase = (x + 5 - (y & 3)) & 3;
                let same = |n: usize| grid[n] == grid[n + cols + 1];
                if !same(i) || !same(i + 1) || !same(i + cols) || !same(i + cols + 1) {
                    continue;
                }
                let a = self.palette[phase];
                let b = self.palette[(phase + 1) & 3];
                let at = i + cols + 1;
                if a > 1 && same(i + 2 * cols) && same(i + 2 * cols + 1) {
                    grid[at] = ((grid[at] as u32 + 1 + rng.draw() % (a - 1)) % a) as u8;
                } else if b > 1 && same(i + 2) && same(i + 2 + cols) {
                    grid[at + 1] = ((grid[at + 1] as u32 + 1 + rng.draw() % (b - 1)) % b) as u8;
                }
            }
        }
    }

    fn draw(&self, rng: &mut Stream, width: usize, height: usize, work: &mut Work, route: bool) {
        let cols = width.min(1024) / self.side + 6;
        let rows = height.min(1028) / self.side + 6;
        self.corners(rng, cols, rows, &mut work.grid);
        let grid = &work.grid;
        work.ids.resize(rows * cols, 0);
        work.ids.fill(0);
        work.pixels.resize(width * height * 3, 0);
        work.pixels.fill(0);
        work.parents.clear();
        if route {
            // A one-cell border surrounds the full grid. Blank cells beyond
            // the atlas drawing window remain open, like the zeroed RGB plane.
            work.parents.resize((width + 2) * (height + 2), Step::Open);
        }
        let visible_cols = width.min(1024).div_ceil(self.side);
        let visible_rows = height.min(1028).div_ceil(self.side);
        let side = self.side as i32;
        // Each row starts with a vertical domino phase. The horizontal
        // domino three cells to its left is selected first, even when
        // clipped all the way off the image.
        for row in -1..visible_rows as i32 {
            let origin = (row + 2) as usize * cols;
            for x in (((row + 3) & 3) as usize..visible_cols + 3).step_by(4) {
                if row >= 0 && x >= 1 {
                    let id = self
                        .horizontal
                        .choose(&grid[origin + x - 1..], 1, cols, rng);
                    let p = row as usize * cols + x;
                    if x >= 3 {
                        work.ids[p - 3] = id as u32;
                    }
                    if x >= 2 {
                        work.ids[p - 2] = id as u32 | 0x8000;
                    }
                    self.horizontal.draw(
                        id,
                        (x as i32 - 3) * side,
                        row * side,
                        width,
                        &mut work.pixels,
                        &mut work.parents,
                    );
                }
                if x < visible_cols {
                    let id = self.vertical.choose(&grid[origin + x + 2..], cols, 1, rng);
                    let p = (row + 1) as usize * cols + x;
                    if row >= 0 {
                        work.ids[p - cols] = id as u32 | 0x4000;
                    }
                    work.ids[p] = id as u32 | 0xc000;
                    self.vertical.draw(
                        id,
                        x as i32 * side,
                        row * side,
                        width,
                        &mut work.pixels,
                        &mut work.parents,
                    );
                }
            }
        }
    }
}

// One byte stores each predecessor direction, unvisited space or a wall.
#[derive(Clone, Copy, PartialEq)]
enum Step {
    Open,
    Blocked,
    Start,
    Above,
    Right,
    Left,
    Below,
}

#[derive(Default)]
struct Work {
    pixels: Vec<u8>,
    grid: Vec<u8>,
    ids: Vec<u32>,
    rooms: Vec<[u32; 5]>,
    path: Vec<u32>,
    parents: Vec<Step>,
    queue: Vec<u32>,
    starts: Vec<usize>,
    exits: Vec<usize>,
}

#[inline]
fn rgb_at(image: &[u8], index: usize) -> u32 {
    let offset = index * 3;
    (image[offset] as u32) << 16 | (image[offset + 1] as u32) << 8 | image[offset + 2] as u32
}

#[inline]
fn open(image: &[u8], index: usize) -> bool {
    matches!(rgb_at(image, index), 0 | RANDOM_WALL)
}

// One candidate at the midpoint of each contiguous opening.
fn openings(image: &[u8], row: usize, w: usize, found: &mut Vec<usize>) {
    found.clear();
    let mut col = 0;
    while col < w {
        if open(image, row * w + col) {
            let left = col;
            while col < w && open(image, row * w + col) {
                col += 1;
            }
            found.push((left + col) / 2);
        } else {
            col += 1;
        }
    }
}

impl Work {
    // Scene reservations can cross one of the active edges. The source
    // reader treats missing bytes as black; keep even degenerate records.
    fn reserve_rooms(&mut self, w: usize, h: usize, colors: &[u32]) -> bool {
        let cells = w * h;
        // Most tiles consist of black, white and other greys. Skip a
        // whole block only when none of those pixels can start a room.
        // Mixed blocks remain sequential, since a reservation can paint
        // over a later marker before it is reached.
        let gray = colors.iter().any(|&rgb| rgb & 0xffff == rgb >> 8);
        for first in (HEADER_ROWS * w..cells).step_by(8) {
            let end = (first + 8).min(cells);
            if !gray
                && end - first == 8
                && super::wang_scan::grayscale(&self.pixels[3 * first..3 * end])
            {
                continue;
            }
            for i in first..end {
                let color = rgb_at(&self.pixels, i);
                if color == 0 || color == 0xffffff || !colors.contains(&color) {
                    continue;
                }
                let left = i % w + 1;
                let top = i / w + 1;
                let empty =
                    |p: usize| p >= cells || matches!(rgb_at(&self.pixels, p), 0 | 0x323232);
                let mut right = left;
                while right < w && empty(top * w + right) {
                    right += 1
                }
                let mut bottom = top;
                while bottom < h && empty(bottom * w + left) {
                    bottom += 1
                }
                let right = right.min(w) - 1;
                let bottom = bottom.min(h) - 1;
                if right > left && bottom > top {
                    for y in top..=bottom {
                        if !self.parents.is_empty() {
                            let start = (y + 1) * (w + 2) + 1;
                            self.parents[start + left..start + right + 1].fill(Step::Blocked);
                        }
                        let span = &mut self.pixels[3 * (y * w + left)..3 * (y * w + right + 1)];
                        for px in span.chunks_exact_mut(3) {
                            px.copy_from_slice(&[255, 1, 255]);
                        }
                    }
                }
                if self.rooms.len() >= 65536 {
                    return false;
                }
                self.rooms
                    .push([color, left as u32, top as u32, right as u32, bottom as u32]);
            }
        }
        true
    }

    fn find_path(&mut self, w: usize, h: usize, forced: Option<usize>) -> bool {
        if let Some(x) = forced {
            if x >= w {
                return false;
            }
            self.starts.clear();
            self.starts.push(x);
        } else {
            openings(&self.pixels, HEADER_ROWS, w, &mut self.starts);
        }
        if self.starts.is_empty() {
            return false;
        }
        openings(&self.pixels, h - 1, w, &mut self.exits);
        if self.exits.is_empty() {
            return false;
        }
        use Step::*;
        // A closed rim makes all four neighbour probes valid. Keep the
        // four template padding rows outside the route, as in openings().
        let stride = w + 2;
        let rows = h - HEADER_ROWS;
        let first = stride + 1;
        let last = rows * stride + 1;
        let seen = &mut self.parents[HEADER_ROWS * stride..];
        seen[..stride].fill(Blocked);
        seen[(rows + 1) * stride..].fill(Blocked);
        for row in seen[stride..(rows + 1) * stride].chunks_exact_mut(stride) {
            row[0] = Blocked;
            row[w + 1] = Blocked;
        }
        // A forced entrance may start on a solid pixel.
        if let Some(x) = forced {
            seen[first + x] = Open;
        }
        let queue = &mut self.queue;
        let target = last + self.exits[0];
        for &x in &self.starts {
            let root = first + x;
            if seen[root] != Open {
                continue;
            }
            queue.clear();
            queue.push(root as u32);
            seen[root] = Start;
            let mut next = 0;
            while next < queue.len() && seen[target] == Open {
                let i = queue[next] as usize;
                next += 1;
                let mut visit = |cell: usize, previous: Step| {
                    if seen[cell] == Open {
                        seen[cell] = previous;
                        queue.push(cell as u32);
                    }
                };
                // Preserve the tie order for paths and left-to-right exits.
                visit(i + stride, Above);
                visit(i - 1, Right);
                visit(i + 1, Left);
                visit(i - stride, Below);
            }
            for &end in &self.exits {
                let mut cell = last + end;
                if seen[cell] == Open {
                    continue;
                }
                loop {
                    let y = cell / stride - 1 + HEADER_ROWS;
                    let x = cell % stride - 1;
                    self.path.push(((y as u32) << 16) | x as u32);
                    cell = match seen[cell] {
                        Above => cell - stride,
                        Right => cell + 1,
                        Left => cell - 1,
                        Below => cell + stride,
                        Start => break,
                        _ => unreachable!(),
                    };
                }
                self.path.reverse();
                return true;
            }
            // This connected component has no exit, so it can stay marked.
        }
        false
    }
}

struct Overlay {
    width: usize,
    height: usize,
    codes: Vec<u8>,
}
impl Overlay {
    fn apply(&self, work: &mut Work, w: usize, h: usize, restore: bool) {
        for y in 0..self.height.min(h - HEADER_ROWS) {
            for x in 0..self.width.min(w) {
                let code = self.codes[y * self.width + x];
                if code < 2 {
                    let i = ((HEADER_ROWS + y) * w + x) * 3;
                    work.pixels[i..i + 3].fill(if restore { 0 } else { code });
                    if !restore && !work.parents.is_empty() {
                        work.parents[(HEADER_ROWS + y + 1) * (w + 2) + x + 1] =
                            if code == 0 { Step::Open } else { Step::Blocked };
                    }
                }
            }
        }
    }
}

#[derive(Default)]
struct World {
    templates: Vec<Template>,
    bytes: usize,
    overlay: Option<Overlay>,
    reserved: Vec<u32>,
    work: Work,
    generation: u32,
    active: Option<(u32, usize, usize)>,
}
thread_local! {
    static WORLD: RefCell<World> = RefCell::new(World::default());
}

fn valid_rgba(input: &[u8], width: usize, height: usize) -> bool {
    (1..=4096).contains(&width) && (1..=4096).contains(&height) && input.len() == width * height * 4
}

/// A positive handle belongs to this worker only. Unsupported atlases
/// return zero so the caller can use the existing generator unchanged.
#[no_mangle]
pub extern "C" fn wang_template(width: u32, height: u32) -> u32 {
    with_input(|input| {
        let Some(template) = Template::parse(input, width as usize, height as usize) else {
            return 0;
        };
        WORLD.with(|state| {
            let mut s = state.borrow_mut();
            let bytes = template.horizontal.rgb.len() + template.vertical.rgb.len();
            if s.templates.len() >= 128 || s.bytes + bytes > 16 * 1024 * 1024 {
                return 0;
            }
            s.templates.push(template);
            s.bytes += bytes;
            s.templates.len() as u32
        })
    })
}

#[no_mangle]
pub extern "C" fn wang_mines_overlay(width: u32, height: u32) -> u32 {
    with_input(|input| {
        if !valid_rgba(input, width as usize, height as usize) {
            return 0;
        }
        // Two editable classes: forced air and a temporary closed cell.
        let codes = input
            .chunks_exact(4)
            .map(|pixel| match pixel {
                [_, _, _, 0] | [255, 255, 255, _] => 2,
                [0, 0, 66, _] => 0,
                _ => 1,
            })
            .collect();
        WORLD.with(|state| {
            state.borrow_mut().overlay = Some(Overlay {
                width: width as usize,
                height: height as usize,
                codes,
            });
        });
        1
    })
}

/// Register the fork's actual BLOCKED_COLORS, one little-endian u32 per
/// marker. No copy of those scene configuration tables is compiled here.
#[no_mangle]
pub extern "C" fn wang_room_colors() -> u32 {
    with_input(|input| {
        if input.is_empty() || input.len() % 4 != 0 || input.len() > 1024 {
            return 0;
        }
        let colors = input
            .chunks_exact(4)
            .map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
            .collect();
        WORLD.with(|state| state.borrow_mut().reserved = colors);
        1
    })
}

/// A request covers one entire region. The dimensions are the raw Wang
/// image including its four top rows. An optional finishing pass applies
/// scene clearing, grouped colours and repeats on the accepted image.
#[no_mangle]
pub extern "C" fn wang_region(
    handle: u32,
    width: u32,
    height: u32,
    seed: u32,
    ng: u32,
    extra_rerolls: u32,
    flags: u32,
    start_x: i32,
    start_len: u32,
) -> u32 {
    region(
        handle,
        width,
        height,
        seed,
        ng,
        extra_rerolls,
        flags,
        start_x,
        start_len,
        false,
    )
}

/// Return a receipt and the address of the RGB plane instead of appending
/// a second copy of that plane to the metadata. A borrowed view expires
/// at the next region. The client copies the bytes before returning to JS.
#[no_mangle]
pub extern "C" fn wang_region_view(
    handle: u32,
    width: u32,
    height: u32,
    seed: u32,
    ng: u32,
    extra_rerolls: u32,
    flags: u32,
    start_x: i32,
    start_len: u32,
) -> u32 {
    region(
        handle,
        width,
        height,
        seed,
        ng,
        extra_rerolls,
        flags,
        start_x,
        start_len,
        true,
    )
}

/// A scan can use the last masked plane only once. Match both dimensions
/// and the generation so equal-size adjacent regions cannot alias.
pub(super) fn with_current_pixels(
    receipt: u32,
    width: usize,
    height: usize,
    visit: impl FnOnce(&[u8]) -> u32,
) -> u32 {
    WORLD.with(|state| {
        let mut world = state.borrow_mut();
        if world.active != Some((receipt, width, height)) {
            return 0;
        }
        world.active = None;
        visit(&world.work.pixels[HEADER_ROWS * width * 3..])
    })
}

fn region(
    handle: u32,
    width: u32,
    height: u32,
    seed: u32,
    ng: u32,
    extra_rerolls: u32,
    flags: u32,
    start_x: i32,
    start_len: u32,
    view: bool,
) -> u32 {
    let (w, h) = (width as usize, height as usize);
    if handle == 0
        || !(1..=3584).contains(&w)
        || !(5..=2462).contains(&h)
        || flags > 63
        || (flags & COLORS != 0 && flags & FINISH == 0)
        || start_x < -1
        || start_x > 65535
        || start_len > 65535
        || extra_rerolls > 65535
        || (flags & CHECK_ROUTE != 0 && h > 209)
    {
        return 0;
    }
    let forced = if start_x < 0 {
        None
    } else {
        Some(start_x as usize + start_len as usize / 2)
    };
    WORLD.with(|state| {
        let mut world = state.borrow_mut();
        world.active = None;
        let World {
            templates,
            overlay,
            work,
            reserved,
            generation,
            active,
            ..
        } = &mut *world;
        let Some(template) = templates.get_mut((handle - 1) as usize) else {
            return 0;
        };
        let blocks = flags & BLOCK_ROOMS != 0;
        if blocks && reserved.is_empty() {
            return 0;
        }
        let mine = flags & MINE != 0;
        let entrance = if mine && flags & NIGHTMARE == 0 {
            let Some(mask) = overlay.as_ref() else {
                return 0;
            };
            Some(mask)
        } else {
            None
        };
        if flags & CHECK_ROUTE != 0 {
            template.horizontal.prepare_routes();
            template.vertical.prepare_routes();
        }
        let mut state = Stream::for_region(seed, ng, w, extra_rerolls);
        let mut retries = 0;
        work.path.clear();
        loop {
            template.draw(
                &mut state.attempt(),
                w,
                h,
                work,
                flags & CHECK_ROUTE != 0 && retries < MAX_RETRIES,
            );
            work.rooms.clear();
            if blocks && !work.reserve_rooms(w, h, reserved) {
                return 0;
            }
            if let Some(mask) = entrance {
                mask.apply(work, w, h, false);
            } else if !mine && start_x >= 0 {
                let x = start_x as usize;
                if x < w {
                    for row in 0..h.min(11) {
                        work.pixels[3 * (row * w + x)..3 * (row * w + (x + 7).min(w))].fill(0);
                        if !work.parents.is_empty() {
                            let origin = (row + 1) * (w + 2) + 1;
                            work.parents[origin + x..origin + (x + 7).min(w)].fill(Step::Open);
                        }
                    }
                }
            }
            if flags & CHECK_ROUTE == 0 || retries == MAX_RETRIES || work.find_path(w, h, forced) {
                break;
            }
            // Every retry is the same warm stream advanced by one. The
            // terminal state cannot change the generated region.
            if state.0 == MODULUS {
                break;
            }
            state.advance();
            retries += 1;
        }
        if flags & FINISH != 0 {
            let has_random_walls =
                template.horizontal.has_random_walls || template.vertical.has_random_walls;
            let ok = if flags & COLORS != 0 {
                with_input(|palette| {
                    u32::from(
                        !palette.is_empty()
                            && work.finish(w, h, seed, ng, has_random_walls, entrance, palette),
                    )
                }) == 1
            } else {
                work.finish(w, h, seed, ng, has_random_walls, entrance, &[])
            };
            if !ok {
                return 0;
            }
            work.repeat(w, h);
        }
        with_output(|output| {
            let header = [
                (w.min(1024) / template.side + 6) as u32,
                (h.min(1028) / template.side + 6) as u32,
                template.side as u32,
                template.horizontal.count() as u32,
                template.vertical.count() as u32,
                work.path.len() as u32,
                work.rooms.len() as u32,
                retries,
            ];
            let bytes = 4
                * (header.len() + work.ids.len() + work.path.len() + 5 * work.rooms.len())
                + if view { 4 } else { work.pixels.len() };
            if output.try_reserve_exact(bytes.next_multiple_of(4)).is_err() {
                return 0;
            }
            for word in header
                .iter()
                .chain(&work.ids)
                .chain(&work.path)
                .chain(work.rooms.iter().flatten())
            {
                output.extend_from_slice(&word.to_le_bytes());
            }
            if view {
                output.extend_from_slice(&(work.pixels.as_ptr() as u32).to_le_bytes());
                *generation = generation.wrapping_add(1).max(1);
                *active = Some((*generation, w, h - HEADER_ROWS));
                *generation
            } else {
                output.extend_from_slice(&work.pixels);
                1
            }
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn room_scans_keep_grey_markers_row_crossings_and_partial_groups() {
        let (w, h) = (7, HEADER_ROWS + 3);
        let mut work = Work::default();
        work.pixels.resize(3 * w * h, 0);
        for color in [0x575757u32, 0x585757, 0x575857, 0x575758] {
            for i in HEADER_ROWS * w..w * h {
                work.pixels.fill(0x32);
                work.rooms.clear();
                work.pixels[3 * i..3 * i + 3].copy_from_slice(&color.to_be_bytes()[1..]);
                assert!(work.reserve_rooms(w, h, &[color]));
                assert_eq!(work.rooms.len(), 1);
                assert_eq!(work.rooms[0][0], color);
                assert_eq!(work.rooms[0][1] as usize, i % w + 1);
                assert_eq!(work.rooms[0][2] as usize, i / w + 1);
            }
        }
    }

    #[test]
    fn reservations_can_hide_later_markers() {
        let (w, h) = (5, HEADER_ROWS + 4);
        let mut work = Work::default();
        work.pixels.resize(3 * w * h, 0);
        for i in [HEADER_ROWS * w, (HEADER_ROWS + 2) * w + 2] {
            work.pixels[3 * i] = 128;
        }
        assert!(work.reserve_rooms(w, h, &[0x800000]));
        assert_eq!(work.rooms, [[0x800000, 1, 5, 4, 7]]);
    }

    #[test]
    fn cached_route_cells_follow_clipping_reservations_and_the_entrance() {
        fn tiles(width: usize, height: usize) -> Tiles {
            let mut rgb = Vec::new();
            for i in 0..width * height {
                let color = [0, RANDOM_WALL, 0x800000, 0xffffff][i % 4];
                rgb.extend_from_slice(&color.to_be_bytes()[1..]);
            }
            Tiles {
                rgb,
                width,
                height,
                routes: Vec::new(),
                has_random_walls: true,
                counts: [1; 6],
                variants: 1,
            }
        }
        fn check(work: &Work, w: usize, h: usize) {
            for i in 0..w * h {
                let index = (i / w + 1) * (w + 2) + i % w + 1;
                assert_eq!(work.parents[index] == Step::Open, open(&work.pixels, i));
            }
        }
        let mut template = Template {
            side: 4,
            palette: [1; 4],
            horizontal: tiles(8, 4),
            vertical: tiles(4, 8),
        };
        let mut work = Work::default();
        let mut stream = Stream::seeded(195331);
        let overlay = Overlay {
            width: 3,
            height: 2,
            codes: vec![0, 1, 2, 1, 2, 0],
        };
        for (w, h) in [(1, 5), (17, 13), (1025, 6), (7, 9)] {
            template.draw(&mut stream, w, h, &mut work, false);
            assert!(work.parents.is_empty());
            template.horizontal.prepare_routes();
            template.vertical.prepare_routes();
            template.draw(&mut stream, w, h, &mut work, true);
            check(&work, w, h);
            work.rooms.clear();
            assert!(work.reserve_rooms(w, h, &[0x800000]));
            check(&work, w, h);
            overlay.apply(&mut work, w, h, false);
            check(&work, w, h);
        }
    }

    fn route(work: &mut Work, rows: &[&str], forced: Option<usize>) -> Vec<(u32, u32)> {
        let w = rows[0].len();
        work.pixels.clear();
        work.pixels.resize(HEADER_ROWS * w * 3, 0);
        for row in rows {
            assert_eq!(row.len(), w);
            for b in row.bytes() {
                let rgb = match b {
                    b'.' => 0u32,
                    b'?' => RANDOM_WALL,
                    _ => 0xffffff,
                };
                work.pixels.extend_from_slice(&rgb.to_be_bytes()[1..]);
            }
        }
        work.path.clear();
        work.parents.clear();
        work.parents
            .resize((w + 2) * (HEADER_ROWS + rows.len() + 2), Step::Blocked);
        for i in 0..(HEADER_ROWS + rows.len()) * w {
            if open(&work.pixels, i) {
                work.parents[(i / w + 1) * (w + 2) + 1 + i % w] = Step::Open;
            }
        }
        let found = work.find_path(w, HEADER_ROWS + rows.len(), forced);
        assert_eq!(found, !work.path.is_empty());
        work.path.iter().map(|xy| (xy & 0xffff, xy >> 16)).collect()
    }

    #[test]
    fn paths_keep_tie_order_entrances_and_isolated_components() {
        let mut work = Work::default();
        assert_eq!(
            route(&mut work, &["..#..", ".....", ".###."], None),
            [(1, 4), (1, 5), (0, 5), (0, 6)]
        );
        assert_eq!(
            route(&mut work, &[".#.", "##?", "##."], None),
            [(2, 4), (2, 5), (2, 6)]
        );
        assert_eq!(
            route(&mut work, &["#.."], Some(0)),
            [(0, 4), (1, 4), (2, 4)]
        );
        assert!(route(&mut work, &["."], Some(1)).is_empty());
    }

    #[test]
    fn closed_or_unreachable_rows_cannot_reuse_an_old_exit() {
        let mut work = Work::default();
        assert_eq!(route(&mut work, &[".", "?", ".", "."], None).len(), 4);
        assert!(route(&mut work, &[".", "#", ".", "."], None).is_empty());
        assert!(route(&mut work, &["##.", ".##", ".##"], None).is_empty());
        assert_eq!(route(&mut work, &["."], None), [(0, 4)]);
    }

    #[test]
    fn seeded_stream_matches_integer_remainder_at_seed_boundaries() {
        let modulus = MODULUS as u64;
        for total in [
            0,
            1,
            modulus - 1,
            modulus,
            modulus + 1,
            modulus * 2,
            2 * u32::MAX as u64,
        ] {
            let mut expected = if total >= modulus { total / 2 } else { total };
            let mut stream = Stream::seeded(total);
            for _ in 0..128 {
                expected = expected * 16807 % modulus;
                if expected == 0 {
                    expected = modulus;
                }
                assert_eq!(stream.0 as u64, expected);
                stream.advance();
            }
        }
    }
}
