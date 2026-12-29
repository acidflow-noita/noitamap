//! Close-view equilibrium preview. No time, reactions, pressure or mixing.
//! One isolated instance per worker. No game state or world generator writes.
use std::cell::RefCell;

const AIR: u8 = 1;
const SOLID: u8 = 2;
const GRAIN: u8 = 3;
const FLUID: u8 = 4;

// State bits are independent of the material codes. The low two bits track the queue.
const DONE: u8 = 1;
const REST: u8 = 2;
const QUEUED: u8 = 3;
const ENTERED: u8 = 4;
const ORIGINAL: u8 = 8;
const CHANGED: u8 = 16;

const INDEX_BITS: u32 = 22;
const INDEX_MASK: u32 = (1 << INDEX_BITS) - 1;
const MAX_CELLS: usize = 3_000_000;
const MAX_WORK: usize = 2_000_000;
const MAX_BODY: usize = 32_768;
const MAX_BODIES: usize = 1024;

#[derive(Default)]
struct Window {
    cells: Vec<u16>,
    kind: Vec<u8>,
    state: Vec<u8>,
    width: usize,
    height: usize,
    air: u16,
    x_parity: usize,
    prepared: bool,
    work: usize,
    group: Vec<usize>,
    queue: Vec<usize>,
    entered: Vec<usize>,
    edits: Vec<u32>,
}

impl Window {
    fn prepare(&mut self, w: usize, h: usize, n: usize) -> usize {
        self.prepared = false;
        self.edits.clear();
        self.work = 0;
        if w < 3 || h < 3 || w.saturating_mul(h) > MAX_CELLS || !(2..=1024).contains(&n) {
            return 0;
        }
        self.width = w;
        self.height = h;
        self.cells.resize(w * h, 0);
        self.kind.resize(n, 0);
        self.prepared = true;
        self.cells.as_mut_ptr() as usize
    }

    #[inline]
    fn tick(&mut self) -> Result<(), ()> {
        self.work += 1;
        if self.work > MAX_WORK {
            Err(())
        } else {
            Ok(())
        }
    }

    #[inline]
    fn phase(&self, id: u16) -> u8 {
        self.kind.get(id as usize).copied().unwrap_or(0)
    }

    // A seam of buried grains can border a pool or a different powder.
    // We don't exchange materials. Every downward and diagonal exit must
    // already be occupied by the body, rock, or another supported grain
    // in the seam. Stop at a shallow bed instead of traversing a vein.
    #[cold]
    fn pinned(&self, i: usize, grain: u16, body: u16, depth: u8) -> bool {
        let below = i + self.width;
        (below - 1..=below + 1).all(|p| {
            let v = self.cells[p];
            v == body
                || self.phase(v) == SOLID
                || (depth > 1 && v == grain && self.pinned(p, grain, body, depth - 1))
        })
    }

    // A settled surface must not take away support that pinned a neighbor
    // during collection. Only newly opened cells can expose a new exit.
    fn releases_neighbor(&self, i: usize, id: u16) -> bool {
        let above = i - self.width;
        (above - 1..=above + 1).any(|j| {
            let v = self.cells[j];
            v != id && self.phase(v) == GRAIN
        })
    }

    // Collect the whole connected body, even after detecting a protected or
    // unsupported neighbor. Otherwise a later seed could move only part of it.
    #[inline]
    fn safe(&mut self, i: usize, id: u16, collect: bool) -> bool {
        let w = self.width;
        let mut clear = true;
        let neighbors = [
            i - w - 1,
            i - w,
            i - w + 1,
            i - 1,
            i + 1,
            i + w - 1,
            i + w,
            i + w + 1,
        ];
        for at in neighbors {
            let v = self.cells[at];
            if v == self.air {
                continue;
            }
            if v == id {
                if collect && self.state[at] == 0 {
                    self.state[at] = ORIGINAL | DONE;
                    self.group.push(at);
                }
            } else if self.phase(v) != SOLID
                && !(self.phase(v) == GRAIN && self.pinned(at, v, id, 3))
            {
                clear = false;
            }
        }
        clear
    }

    #[inline]
    fn wake(&mut self, i: usize) {
        if self.state[i] & 3 == REST {
            self.state[i] |= QUEUED;
            self.queue.push(i);
        }
    }

    // Remember the original value only once, even across adjoining bodies.
    fn record(&mut self, i: usize, previous: u16) {
        if self.state[i] & CHANGED == 0 {
            self.state[i] |= CHANGED;
            self.edits.push(i as u32 | (previous as u32) << INDEX_BITS);
        }
    }

    // The adjacent cell and the one immediately below it are air. A
    // deeper drop is free. Check support before a one-row slide.
    fn can_roll(&self, from: usize, dir: isize, next: usize, id: u16) -> bool {
        let w = self.width;
        let bed = next + 2 * w;
        if self.cells[bed] == self.air {
            return true;
        }
        let behind = (from - w).wrapping_add_signed(-dir);
        if self.phase(self.cells[bed]) == SOLID {
            // Let a displaced grain finish a steep descent onto the floor,
            // without spreading an undisturbed layer along a flat shelf.
            return self.state[from] & ENTERED != 0
                && self.cells[behind] == id
                && self.cells[behind - w] == id;
        }
        if self.cells[bed] != id || self.cells[bed + w] != id {
            return false;
        }

        let ahead = bed.wrapping_add_signed(dir);
        if self.cells[ahead] == id || self.cells[behind] == self.air {
            return true;
        }

        // A single step can hide a continuous slope. Check the uphill
        // load and downhill footing two columns out. Each longer probe
        // follows a known interior grain, never the sentinel border.
        if self.cells[behind] != id {
            return false;
        }
        let uphill = (behind - w).wrapping_add_signed(-dir);
        self.cells[uphill] == id
            && self.cells[uphill - w] == id
            && self.cells[ahead + w] == id
            && self.cells[(ahead + 2 * w).wrapping_add_signed(dir)] == id
    }

    // None means a protected boundary was reached. Returning the same index
    // means the cell is already supported. Every other move descends a row.
    fn destination(
        &mut self,
        from: usize,
        id: u16,
        grain: bool,
        moves: usize,
    ) -> Result<Option<usize>, ()> {
        let w = self.width;
        let mut to = from;
        if self.cells[from + w] == self.air {
            to += w;
        } else {
            // Break ties in world order, independent of where the crop starts.
            let side = if (from % w + self.x_parity + moves) & 1 == 1 {
                -1
            } else {
                1
            };
            for dir in [side, -side] {
                let mut next = from.wrapping_add_signed(dir);
                while self.cells[next] == self.air {
                    self.tick()?;
                    if !self.safe(next, id, false) {
                        return Ok(None);
                    }
                    if self.cells[next + w] == self.air {
                        if grain {
                            if !self.safe(next + w, id, false) {
                                return Ok(None);
                            }
                            if !self.can_roll(from, dir, next, id) {
                                break;
                            }
                        }
                        to = next + w;
                        break;
                    }
                    // A fluid can span its own surface but not a dry shelf.
                    if grain || self.cells[next + w] != id {
                        break;
                    }
                    next = next.wrapping_add_signed(dir);
                }
                if to != from {
                    break;
                }
            }
        }
        if to != from {
            loop {
                if !self.safe(to, id, false) {
                    return Ok(None);
                }
                if self.cells[to + w] != self.air {
                    break;
                }
                self.tick()?;
                to += w;
            }
        }
        Ok(Some(to))
    }

    fn body(&mut self, seed: usize, id: u16, grain: bool) -> Result<(), ()> {
        self.group.clear();
        self.group.push(seed);
        self.state[seed] = ORIGINAL | DONE;
        let mut clear = true;
        let mut k = 0;
        while k < self.group.len() {
            self.tick()?;
            if self.group.len() > MAX_BODY {
                return Err(());
            }
            clear &= self.safe(self.group[k], id, true);
            k += 1;
        }
        if !clear {
            return Ok(());
        }

        self.entered.clear();
        self.queue.clear();
        self.queue.extend_from_slice(&self.group);
        self.queue.sort_unstable_by(|a, b| b.cmp(a));
        for &i in &self.queue {
            self.state[i] = ORIGINAL | QUEUED;
        }

        let mut moves = 0;
        let w = self.width;
        while let Some(from) = self.queue.pop() {
            self.tick()?;
            self.state[from] = (self.state[from] & !3) | REST;
            let Some(to) = self.destination(from, id, grain, moves)? else {
                clear = false;
                break;
            };
            if from == to || self.releases_neighbor(from, id) {
                continue;
            }
            self.cells[from] = self.air;
            self.cells[to] = id;
            self.state[from] = (self.state[from] & !3) | DONE;
            if self.state[to] & ENTERED == 0 {
                self.entered.push(to);
            }
            self.state[to] |= ENTERED | QUEUED;
            self.queue.push(to);
            moves += 1;

            // A new uphill load can release a resting step. Only wake
            // its exposed grain, so buried cells stay off the queue.
            if grain {
                for dir in [-1, 1] {
                    let side = (to + w).wrapping_add_signed(dir);
                    if self.cells[side] == id {
                        let foot = (side + w).wrapping_add_signed(dir);
                        if self.state[foot] & 3 == REST
                            && self.cells[foot.wrapping_add_signed(dir)] == self.air
                        {
                            self.wake(foot);
                        }
                    }
                }
            }

            // A vacancy can release a cell above or on either side.
            self.wake(from - w);
            for row in 0..=(if grain { 2 } else { 1 }) {
                let start = from - row * w;
                if self.cells[start] != self.air {
                    continue;
                }
                for dir in [-1, 1] {
                    let mut next = start.wrapping_add_signed(dir);
                    while !grain && self.cells[next] == self.air {
                        self.tick()?;
                        next = next.wrapping_add_signed(dir);
                    }
                    self.wake(next);
                }
            }
        }

        if clear {
            for k in 0..self.group.len() {
                let i = self.group[k];
                if self.cells[i] != id {
                    self.record(i, id);
                }
            }
            for k in 0..self.entered.len() {
                let i = self.entered[k];
                if self.cells[i] == id {
                    self.record(
                        i,
                        if self.state[i] & ORIGINAL == 0 {
                            self.air
                        } else {
                            id
                        },
                    );
                }
            }
        } else {
            // Late contact cancels the whole component, including earlier moves.
            for &i in &self.entered {
                self.cells[i] = self.air;
            }
            for &i in &self.group {
                self.cells[i] = id;
            }
        }
        for &i in self.group.iter().chain(&self.entered) {
            self.state[i] = (self.state[i] & CHANGED) | DONE;
        }
        Ok(())
    }

    fn solve(&mut self, x0: usize, y0: usize, x1: usize, y1: usize) -> Result<(), ()> {
        let w = self.width;
        self.state.clear();
        self.state.resize(self.cells.len(), 0);
        // A one-cell unknown border stops moves out of the measured window.
        self.cells[..w].fill(0);
        self.cells[(self.height - 1) * w..].fill(0);
        for row in self.cells.chunks_exact_mut(w) {
            row[0] = 0;
            row[w - 1] = 0;
        }
        let mut bodies = 0;
        // Start at the bottom so disconnected lower deposits settle first.
        for y in (y0..y1).rev() {
            for seed in y * w + x0..y * w + x1 {
                let id = self.cells[seed];
                let phase = self.phase(id);
                if self.state[seed] != 0 || !matches!(phase, GRAIN | FLUID) {
                    continue;
                }
                if bodies >= MAX_BODIES {
                    return Err(());
                }
                self.body(seed, id, phase == GRAIN)?;
                bodies += 1;
            }
        }
        self.edits.retain_mut(|entry| {
            let i = *entry & INDEX_MASK;
            let previous = *entry >> INDEX_BITS;
            let current = self.cells[i as usize] as u32;
            *entry = i | (current << INDEX_BITS);
            previous != current
        });
        Ok(())
    }
}

thread_local! { static WINDOW: RefCell<Window> = RefCell::new(Window::default()); }

#[no_mangle]
pub extern "C" fn kernel_version() -> u32 {
    1
}

#[no_mangle]
pub extern "C" fn prepare(w: usize, h: usize, kinds: usize) -> usize {
    WINDOW.with_borrow_mut(|k| k.prepare(w, h, kinds))
}

#[no_mangle]
pub extern "C" fn classes() -> usize {
    WINDOW.with_borrow(|k| k.kind.as_ptr() as usize)
}

#[no_mangle]
pub extern "C" fn settle(
    x: usize,
    y: usize,
    right: usize,
    bottom: usize,
    parity: usize,
    air: u32,
) -> i32 {
    WINDOW.with_borrow_mut(|k| {
        if !std::mem::take(&mut k.prepared)
            || x < 1
            || y < 1
            || x >= right
            || y >= bottom
            || right >= k.width
            || bottom >= k.height
            || air == 0
            || air as usize >= k.kind.len()
            || k.kind[0] != 0
            || k.kind[air as usize] != AIR
        {
            return -1;
        }
        k.x_parity = parity & 1;
        k.air = air as u16;
        if k.solve(x, y, right, bottom).is_err() {
            k.edits.clear();
            return -1;
        }
        k.edits.len() as i32
    })
}

#[no_mangle]
pub extern "C" fn edits() -> usize {
    WINDOW.with_borrow(|k| k.edits.as_ptr() as usize)
}
