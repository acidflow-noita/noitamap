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
const POCKET: u8 = 32;
const DONOR: u8 = 64;
const SORTED: u8 = 128;
// Reuse the high bit during a single grain deposit. All probe marks
// are cleared before another deposit or the final fluid sort can run.
const PROBED: u8 = SORTED;
const STATIC_AIR: u16 = 1022;

const INDEX_BITS: u32 = 22;
const INDEX_MASK: u32 = (1 << INDEX_BITS) - 1;
// The one-cell guard and all inputs must fit in a packed edit.
const MAX_CELLS: usize = 1 << INDEX_BITS;
// A busy pool cannot consume the entire window's budget. Keep room for
// another connected deposit even in a narrow camera above a deep drop.
const BODY_WORK: usize = 2_000_000;
const MAX_WORK: usize = 2 * BODY_WORK;
// Reserve a small part of the existing cap for already committed spills.
const DETACHED_WORK: usize = 8192;
const MAX_BODY: usize = 32_768;
const MAX_BODIES: usize = 1024;

// Worker data is indexed by display code (material ID + 1).
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Profile {
    density: f32,
    gravity: f32,
    flow_speed: f32,
    damping: f32,
    viscosity: f32,
}

#[derive(Default)]
struct Window {
    cells: Vec<u16>,
    profiles: Vec<Profile>,
    contacts: Vec<usize>,
    column: Vec<u16>,
    kind: Vec<u8>,
    state: Vec<u8>,
    width: usize,
    height: usize,
    air: u16,
    x_parity: usize,
    prepared: bool,
    work: usize,
    limit: usize,
    partial: bool,
    changed: bool,
    group: Vec<usize>,
    queue: Vec<usize>,
    entered: Vec<usize>,
    probed: Vec<usize>,
    edits: Vec<u32>,
}

impl Window {
    fn prepare(&mut self, w: usize, h: usize, n: usize) -> usize {
        self.prepared = false;
        self.edits.clear();
        self.work = 0;
        self.partial = false;
        if w < 3 || h < 3 || w.saturating_mul(h) > MAX_CELLS || !(2..=1024).contains(&n) {
            return 0;
        }
        self.width = w;
        self.height = h;
        // A pan can grow either scratch vector just past a large crop.
        // Avoid doubling its backing allocation past the packed index limit.
        let size = w * h;
        if size > self.cells.capacity() && size > MAX_CELLS / 2 {
            self.cells.reserve_exact(MAX_CELLS - self.cells.len());
        }
        if size > self.state.capacity() && size > MAX_CELLS / 2 {
            self.state.reserve_exact(MAX_CELLS - self.state.len());
        }
        self.cells.resize(size, 0);
        self.kind.resize(n, 0);
        self.profiles.resize(n, Profile::default());
        self.contacts.clear();
        self.prepared = true;
        self.cells.as_mut_ptr() as usize
    }

    #[inline]
    fn tick(&mut self) -> Result<(), ()> {
        self.work += 1;
        if self.work > self.limit {
            Err(())
        } else {
            Ok(())
        }
    }

    #[inline]
    fn phase(&self, id: u16) -> u8 {
        self.kind.get(id as usize).copied().unwrap_or(0)
    }

    #[inline]
    fn neighbors(&self, i: usize) -> [usize; 8] {
        let w = self.width;
        [
            i - w - 1,
            i - w,
            i - w + 1,
            i - 1,
            i + 1,
            i + w - 1,
            i + w,
            i + w + 1,
        ]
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
        let mut clear = true;
        for at in self.neighbors(i) {
            let v = self.cells[at];
            if v == self.air {
                continue;
            }
            if v == id {
                if collect && self.state[at] & 3 == 0 {
                    self.state[at] |= ORIGINAL | DONE;
                    self.group.push(at);
                }
            } else if self.phase(v) != SOLID
                // A loose bank can fall alongside liquid. Only air is a
                // valid destination, so this never overwrites the liquid.
                && !(self.phase(v) == FLUID && self.phase(id) == GRAIN)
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
        self.changed = true;
        if self.state[i] & CHANGED == 0 {
            self.state[i] |= CHANGED;
            self.edits.push(i as u32 | (previous as u32) << INDEX_BITS);
        }
    }

    // A one-row slide can be part of a much steeper slope. Follow the
    // support on both sides, stopping at the first gap or foreign material.
    // Each longer probe follows an interior cell, never the unknown border.
    fn steep_bed(&self, from: usize, dir: isize, id: u16) -> Option<usize> {
        let w = self.width;
        let behind = (from - w).wrapping_add_signed(-dir);
        let next = from.wrapping_add_signed(dir);
        let bed = next + 2 * w;
        let ahead = bed.wrapping_add_signed(dir);
        (self.cells[from - w] == self.air
            && self.cells[behind] == id
            && self.cells[behind - w] == id
            && self.cells[next] == self.air
            && self.cells[next + w] == self.air
            && self.cells[bed] == id
            && self.cells[bed + w] == id
            && self.cells[ahead] == self.air
            && self.cells[ahead + w] == self.air
            && self.cells[ahead + 2 * w] == id)
            .then_some(bed)
    }

    // After free falls, give loose grains on a newly deposited bed one
    // chance to start a slide. Reuse the normal queue, safety checks and
    // rollback. A pre-existing slope by itself cannot start an avalanche.
    fn wake_slopes(&mut self, id: u16) -> Result<(), ()> {
        for k in 0..self.entered.len() {
            self.tick()?;
            let i = self.entered[k];
            if self.cells[i] == id
                && [-1, 1].into_iter().any(|dir| {
                    self.steep_bed(i, dir, id)
                        .is_some_and(|bed| self.state[bed] & (ORIGINAL | ENTERED) == ENTERED)
                })
            {
                self.wake(i);
            }
        }
        // Start at the crest, independent of the order in which grains fell.
        self.queue.sort_unstable_by(|a, b| b.cmp(a));
        Ok(())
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

    // Dry shelves can lead to a lower basin. A lateral step across a ledge
    // retains momentum, but a vertical descent must not cross an obstacle.
    // We skip intermediate frames; every accepted move descends at least
    // one row. Contact with an unmeasured floor cancels this body.
    fn spill(&mut self, from: usize, id: u16, moves: usize) -> Result<Option<usize>, ()> {
        let w = self.width;
        let mut to = from;
        if self.cells[from + w] == 0 {
            return Ok(Some(from));
        }
        let mut drift = 0;
        let mut horizontal = 0.0f32;
        let profile = self.profiles[id as usize];
        if self.cells[from + w] != self.air {
            let side = if (from % w + self.x_parity + moves) & 1 == 1 {
                -1
            } else {
                1
            };
            for dir in [side, -side] {
                let mut next = from.wrapping_add_signed(dir);
                let mut velocity = 0.0f32;
                while self.cells[next] == self.air {
                    self.tick()?;
                    if profile.flow_speed > 0.0 {
                        velocity = (velocity + profile.flow_speed) * profile.damping;
                    }
                    let floor = self.cells[next + w];
                    if floor == self.air {
                        to = next + w;
                        drift = dir;
                        horizontal = velocity;
                        break;
                    }
                    if floor == 0 {
                        break;
                    }
                    next = next.wrapping_add_signed(dir);
                }
                if to != from {
                    break;
                }
            }
        } else {
            to += w;
        }
        if to == from {
            return Ok(Some(from));
        }

        // Ordinary liquid accelerates by gravity/4. Once a fall spans
        // multiple rows in a step, spend remaining lateral momentum only
        // on open diagonal cells. No random spray or continuous ticking.
        if horizontal >= 1.0 && profile.gravity > 0.0 {
            let mut vertical = profile.gravity * 0.25;
            while horizontal >= 1.0 && self.cells[to + w] == self.air {
                self.tick()?;
                to += w;
                vertical += profile.gravity * 0.25;
                let mut extra = vertical - 1.0;
                while extra > 0.0 && horizontal >= 1.0 && self.cells[to + w] == self.air {
                    let side = to.wrapping_add_signed(drift);
                    if self.cells[side] != self.air || self.cells[side + w] != self.air {
                        horizontal = 0.0;
                        break;
                    }
                    to = side + w;
                    horizontal *= profile.damping;
                    extra -= 2.0;
                }
            }
        }
        // A straight drop has no horizontal motion or side effects. Check
        // four rows per probe, stopping at the same first support or unknown
        // border. A deep shaft used to exhaust the body's work allowance.
        while to + 4 * w < self.cells.len()
            && self.cells[to + w] == self.air
            && self.cells[to + 2 * w] == self.air
            && self.cells[to + 3 * w] == self.air
            && self.cells[to + 4 * w] == self.air
        {
            self.tick()?;
            to += 4 * w;
        }
        while self.cells[to + w] == self.air {
            self.tick()?;
            to += w;
        }
        if self.cells[to + w] == 0 {
            // An unmeasured drop across a ledge is not an outlet. A
            // vertical hole with no measured floor blocks this transfer.
            return Ok((self.cells[from + w] != self.air).then_some(from));
        }
        Ok(Some(to))
    }

    // Density affects unlike liquids only. At rest the heavier fluid
    // occupies the lower part of a connected column. Keep equal densities
    // stable, and do not cross a ledge or infer through an unknown cell.
    fn stratify(&mut self, i: usize) {
        let w = self.width;
        if self.state[i] & SORTED != 0 || self.phase(self.cells[i]) != FLUID {
            return;
        }
        let mut top = i;
        while self.phase(self.cells[top - w]) == FLUID {
            top -= w;
        }
        let mut at = top;
        self.column.clear();
        while self.phase(self.cells[at]) == FLUID {
            self.column.push(self.cells[at]);
            self.state[at] |= SORTED;
            at += w;
        }
        if self.cells[top - w] == 0 || self.cells[at] == 0 {
            return;
        }
        let profiles = &self.profiles;
        if self
            .column
            .iter()
            .any(|&code| profiles[code as usize].density <= 0.0)
        {
            return;
        }
        self.column.sort_by(|&a, &b| {
            profiles[a as usize]
                .density
                .total_cmp(&profiles[b as usize].density)
        });
        for j in 0..self.column.len() {
            let p = top + j * w;
            let v = self.column[j];
            if v != self.cells[p] {
                self.record(p, self.cells[p]);
                self.cells[p] = v;
            }
        }
    }

    fn contact(&mut self, i: usize) {
        let upper = self.cells[i];
        let lower = self.cells[i + self.width];
        if upper != lower && self.phase(upper) == FLUID && self.phase(lower) == FLUID {
            self.contacts.push(i);
        }
    }

    // A buried ore vein need not veto a spill across the opposite bank.
    // Freeze liquid touching unknown support. A covered cell there
    // can still carry a measured surface. Keep exposed edges protected.
    fn measured(&self, id: u16) -> bool {
        let w = self.width;
        for &i in &self.group {
            if i % w == 1 || i % w + 2 == w || i < w * 2 || i >= self.cells.len() - w * 2 {
                return false;
            }
            let below = i + w;
            let v = self.cells[below];
            if (v == 0 && self.cells[i - w] != id)
                || (self.phase(v) == GRAIN
                    && !self.pinned(below, v, id, 3)
                    && (below - 1..=below + 1)
                        .any(|p| self.cells[p + w] == self.air || self.cells[p + w] == 0))
            {
                return false;
            }
        }
        true
    }

    // Within this deposit a cleared site was already checked during
    // collection or a previous move. Only this material and air can
    // exchange places, and releases_neighbor keeps foreign grains pinned.
    #[inline]
    fn safe_step(&mut self, at: usize, id: u16) -> bool {
        if self.state[at] & (ORIGINAL | ENTERED | PROBED) != 0 {
            return true;
        }
        if !self.safe(at, id, false) {
            return false;
        }
        // Falling grains repeatedly cross the same empty paths. Bound
        // the list of visited cells to 32 KiB in the Wasm worker.
        if self.probed.len() < 8 * 1024 {
            self.state[at] |= PROBED;
            self.probed.push(at);
        }
        true
    }

    // Keep the regular per-cell path inlined when the rare clump pass
    // below also calls destination.
    #[inline(always)]
    fn destination(
        &mut self,
        from: usize,
        id: u16,
        grain: bool,
        moves: usize,
        sliding: bool,
        wet_bank: bool,
    ) -> Result<Option<usize>, ()> {
        if !grain {
            return self.spill(from, id, moves);
        }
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
                let next = from.wrapping_add_signed(dir);
                if self.cells[next] != self.air {
                    continue;
                }
                self.tick()?;
                if !self.safe_step(next, id) {
                    return Ok(None);
                }
                if self.cells[next + w] != self.air || self.profiles[id as usize].viscosity >= 100.0
                {
                    continue;
                }
                if !self.safe_step(next + w, id) {
                    return Ok(None);
                }
                // Once a wet bank starts to collapse, an exposed grain can
                // roll down its original bed. Holding a two-cell step here
                // left an artificial dam between two connected reservoirs.
                // Keep the dry angle of repose on newly deposited material.
                let bed = next + 2 * w;
                let loosened = wet_bank && moves > 0 && self.cells[bed] == id
                    && self.state[bed] & ORIGINAL != 0;
                if loosened || self.can_roll(from, dir, next, id)
                    || (sliding && self.steep_bed(from, dir, id).is_some())
                {
                    to = next + w;
                    break;
                }
            }
        }
        if to != from {
            loop {
                if !self.safe_step(to, id) {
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

    // A protected contact elsewhere on the shoreline need not leave air
    // trapped under the pool. Only close completely measured cavities. A
    // non-moving but unclassified cell may bound a cavity only when all
    // three exits below it are hard rock. Zero is always unknown.
    fn closes_pocket(&self, at: usize, id: u16) -> bool {
        let v = self.cells[at];
        if v == id || self.phase(v) == SOLID {
            return true;
        }
        if v == self.air {
            return self.state[at] & POCKET != 0;
        }
        if v == 0 || v as usize >= self.kind.len() || self.phase(v) == FLUID {
            return false;
        }
        let below = at + self.width;
        (below - 1..=below + 1).all(|i| self.phase(self.cells[i]) == SOLID)
    }

    fn can_drain(&self, at: usize, id: u16) -> bool {
        let above = at - self.width;
        self.neighbors(at).into_iter().all(|p| {
            let v = self.cells[p];
            if v == id || v == self.air || self.phase(v) == SOLID {
                return true;
            }
            if self.phase(v) == GRAIN {
                return p > above + 1 && self.pinned(p, v, id, 3);
            }
            // A stationary bank diagonally above the water may rest on
            // the lip, provided both its foot and outer foot are rock.
            if v == 0
                || v as usize >= self.kind.len()
                || self.phase(v) != 0
                || p.abs_diff(above) != 1
            {
                return false;
            }
            let foot = p + self.width;
            let outer = if p < above { foot - 1 } else { foot + 1 };
            self.phase(self.cells[foot]) == SOLID && self.phase(self.cells[outer]) == SOLID
        })
    }

    fn fill_pockets(&mut self, id: u16) {
        let w = self.width;
        self.entered.clear();
        for &p in &self.group {
            // A cropped body has no known total volume or free surface.
            let (x, y) = (p % w, p / w);
            if x == 1 || y == 1 || x + 2 == w || y + 2 == self.height {
                return;
            }
            let mut at = p + w;
            while self.cells[at] == self.air {
                if self.entered.len() == MAX_BODY {
                    return;
                }
                self.entered.push(at);
                at += w;
            }
        }
        if self.entered.is_empty() {
            return;
        }
        for &at in &self.entered {
            self.state[at] |= POCKET;
        }
        // Reject whole pockets connected to open air or unverified cells.
        // An overhang on one bank must not veto a separate sealed pocket.
        self.queue.clear();
        for &at in &self.entered {
            if !self
                .neighbors(at)
                .into_iter()
                .all(|p| self.closes_pocket(p, id))
            {
                self.state[at] &= !POCKET;
                self.queue.push(at);
            }
        }
        while let Some(at) = self.queue.pop() {
            for p in self.neighbors(at) {
                if self.state[p] & POCKET != 0 {
                    self.state[p] &= !POCKET;
                    self.queue.push(p);
                }
            }
        }
        self.entered.retain(|&at| self.state[at] & POCKET != 0);
        for &at in &self.entered {
            self.state[at] &= !POCKET;
        }
        if self.entered.is_empty() {
            return;
        }

        // Stage the complete transfer before touching any cells. Take
        // only exposed liquid above the highest cavity. Leave a continuous
        // liquid cover and do not remove support from another material.
        let ceiling = self.entered.iter().min().unwrap() / w;
        // Take a partial row continuously from the west bank. World order
        // is stable under cropping and leaves a single step on a flat pool.
        self.group.sort_unstable();
        let first = self.group[0] / w;
        let sealed = !self
            .group
            .iter()
            .any(|&at| at / w < ceiling && self.cells[at - w] == self.air);
        for i in 0..self.group.len() {
            let at = self.group[i];
            if at / w + 1 >= ceiling || self.queue.len() == self.entered.len() {
                break;
            }
            if (self.cells[at - w] == self.air
                || self.state[at - w] & DONOR != 0
                || (sealed && at / w == first && self.phase(self.cells[at - w]) == SOLID))
                && self.cells[at + w] == id
                && self.can_drain(at, id)
            {
                self.queue.push(at);
                self.state[at] |= DONOR;
            }
        }
        for &at in &self.queue {
            self.state[at] &= !DONOR;
        }
        if self.queue.len() != self.entered.len() {
            return;
        }
        for i in 0..self.queue.len() {
            let from = self.queue[i];
            let to = self.entered[i];
            self.record(from, id);
            self.record(to, self.air);
            self.cells[from] = self.air;
            self.cells[to] = id;
            self.state[from] = CHANGED | DONE;
            self.state[to] = CHANGED | DONE;
        }
    }

    // A spill can split the original deposit between separate shelves.
    // Only columns still joined by liquid can equalize after gravity.
    fn level_pools(&mut self, id: u16) {
        let w = self.width;
        for &i in &self.group {
            if self.cells[i] == id {
                self.state[i] |= DONOR;
            }
        }
        for k in 0..self.group.len() {
            let seed = self.group[k];
            if self.state[seed] & DONOR == 0 {
                continue;
            }
            self.state[seed] &= !DONOR;
            self.entered.clear();
            self.entered.push(seed);
            let mut n = 0;
            while n < self.entered.len() {
                let at = self.entered[n];
                n += 1;
                for i in [at - w, at - 1, at + 1, at + w] {
                    if self.state[i] & DONOR != 0 {
                        self.state[i] &= !DONOR;
                        self.entered.push(i);
                    }
                }
            }
            self.settle_surface(id);
        }
    }

    // The water on both sides of a protruding rock communicates underneath.
    // Level the exposed columns of the measured body together. Candidates are
    // limited to the band between the highest and lowest current surfaces.
    // Each column keeps wet support and each edit is an air/liquid exchange.
    fn settle_surface(&mut self, id: u16) {
        let w = self.width;
        let (mut top, mut bottom) = (self.height, 0);
        for &i in &self.entered {
            let (x, y) = (i % w, i / w);
            if x == 1 || y == 1 || x + 2 == w || y + 2 == self.height {
                return;
            }
            if self.cells[i] == id && self.cells[i - w] == self.air {
                top = top.min(y);
                bottom = bottom.max(y);
            }
        }
        if top >= bottom {
            return;
        }

        self.queue.clear();
        let mut wet = 0;
        for &i in &self.entered {
            if self.cells[i] != id || self.cells[i - w] != self.air {
                continue;
            }
            let mut at = i;
            while at < bottom * w
                && self.cells[at] == id
                && (self.cells[at + w] == id || self.phase(self.cells[at + w]) == SOLID)
                && self.can_drain(at, id)
            {
                if self.queue.len() >= MAX_BODY {
                    return;
                }
                self.queue.push(at);
                wet += 1;
                at += w;
            }
            at = i - w;
            while at >= top * w && self.cells[at] == self.air
                // Refill the last air cell under a ledge or a grain
                // from the same connected body. Keep unknown edges dry.
                && self.neighbors(at).iter().all(|&p| {
                    let v = self.cells[p];
                    v == self.air || v == id || matches!(self.phase(v), SOLID | GRAIN)
                })
            {
                if self.queue.len() >= MAX_BODY {
                    return;
                }
                self.queue.push(at);
                at -= w;
            }
        }
        let dry = self.queue.len() - wet;
        if dry == 0 || wet == 0 {
            return;
        }
        // Lower rows fill first. The last partial row touches one bank.
        // Pick the side that preserves more of the original surface.
        self.queue.sort_unstable();
        let level = self.queue[dry] / w;
        let start = self.queue.partition_point(|i| *i < level * w);
        let end = self.queue.partition_point(|i| *i < (level + 1) * w);
        let n = end - dry;
        let count = |slice: &[usize]| slice.iter().filter(|&&i| self.cells[i] == id).count();
        let west = count(&self.queue[start..start + n]) > count(&self.queue[dry..end]);
        for j in 0..self.queue.len() {
            let at = self.queue[j];
            let covered = if west && j < end {
                (start..start + n).contains(&j)
            } else {
                j >= dry
            };
            let value = if covered { id } else { self.air };
            if self.cells[at] != value {
                self.record(at, self.cells[at]);
                self.cells[at] = value;
                self.state[at] = CHANGED | DONE;
            }
        }
    }

    // Once the component is too large to settle, mark the rest visited
    // without keeping its cells in the movement queue or charging other
    // bodies for simulation work. Each new cell is visited exactly once.
    fn skip_body(&mut self, id: u16, visited: usize) {
        self.group.drain(..visited);
        while let Some(i) = self.group.pop() {
            for p in self.neighbors(i) {
                if self.cells[p] == id && self.state[p] & 3 == 0 {
                    self.state[p] |= DONE;
                    self.group.push(p);
                }
            }
        }
    }

    fn undo_moves(&mut self, id: u16) {
        for &i in &self.entered {
            self.cells[i] = self.air;
        }
        for &i in &self.group {
            self.cells[i] = id;
        }
    }

    fn body(&mut self, seed: usize, id: u16, grain: bool) -> Result<(), ()> {
        self.group.clear();
        self.group.push(seed);
        self.state[seed] |= ORIGINAL | DONE;
        let mut clear = true;
        let mut k = 0;
        while k < self.group.len() {
            self.tick()?;
            if self.group.len() > MAX_BODY {
                // Mark the complete component, including the unvisited
                // frontier. Never let a suffix fall as a separate deposit.
                self.skip_body(id, k);
                return Ok(());
            }
            clear &= self.safe(self.group[k], id, true);
            k += 1;
        }
        if !grain && !clear {
            clear = self.measured(id);
            for j in 0..self.group.len() {
                self.contact(self.group[j]);
            }
        }
        if !clear {
            if !grain {
                self.fill_pockets(id);
            }
            return Ok(());
        }

        self.entered.clear();
        self.queue.clear();
        self.queue.extend_from_slice(&self.group);
        // Resolve wet outlets first. Keep the original crest-first order for
        // dry powders, where the sequence matters for the angle of repose.
        let wet_bank = grain && self.group.iter().any(|&i| {
            self.neighbors(i).into_iter().any(|at| self.phase(self.cells[at]) == FLUID)
        });
        let flowing = !grain || wet_bank;
        if flowing {
            self.queue.sort_unstable();
        } else {
            self.queue.sort_unstable_by(|a, b| b.cmp(a));
        }
        for &i in &self.queue {
            self.state[i] |= ORIGINAL | QUEUED;
        }

        let mut moves = 0;
        let w = self.width;
        let mut sliding = false;
        loop {
            let Some(from) = self.queue.pop() else {
                if !grain || sliding || moves == 0 {
                    break;
                }
                sliding = true;
                self.wake_slopes(id)?;
                continue;
            };
            self.tick()?;
            if self.cells[from] != id || self.state[from] & 3 != QUEUED {
                continue;
            }
            self.state[from] = (self.state[from] & !3) | REST;
            let Some(to) = self.destination(from, id, grain, moves, sliding, wet_bank)? else {
                clear = false;
                break;
            };
            if from == to || self.releases_neighbor(from, id) {
                continue;
            }
            // A free outlet also drains the column directly above it. The
            // intermediate cells would just exchange identical material.
            let mut source = from;
            if flowing && (!grain || self.cells[from + w] == self.air) {
                while self.cells[source - w] == id && self.state[source - w] & 3 >= REST {
                    self.tick()?;
                    source -= w;
                }
                if source != from {
                    if self.releases_neighbor(source, id) {
                        source = from;
                    } else {
                        self.wake(from);
                    }
                }
            }
            let from = source;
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
                    let next = start.wrapping_add_signed(dir);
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
                    if !grain && self.state[i] & ORIGINAL == 0 {
                        self.group.push(i);
                    }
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
            self.undo_moves(id);
        }
        for &i in self.group.iter().chain(&self.entered) {
            self.state[i] = (self.state[i] & CHANGED) | DONE;
        }
        if !clear && !grain {
            self.fill_pockets(id);
        }
        if !grain && clear {
            self.level_pools(id);
        }
        Ok(())
    }

    // A new stream may meet an already settled pool or be split by a
    // platform. Revisit only deposits with edited liquid cells. Idle areas
    // do no follow-up work. Keep the same work cap for all passes.
    fn finish_spills(&mut self, budget: usize) {
        // A busy window can need its last pass even after three quarters
        // of the work is spent. tick() still stops at the shared hard cap
        // and the in-flight body rolls back on exhaustion.
        self.limit = budget;
        if !self
            .edits
            .iter()
            .any(|v| self.phase(self.cells[(*v & INDEX_MASK) as usize]) == FLUID)
        {
            return;
        }
        for _ in 0..3 {
            if self.work >= budget {
                self.partial = true;
                return;
            }
            self.changed = false;
            // A contiguous fill plus the sparse changed set is cheaper
            // than masking every cell of a multi-megapixel window.
            self.state.fill(0);
            for &entry in &self.edits {
                self.state[(entry & INDEX_MASK) as usize] = CHANGED;
            }
            for j in 0..self.edits.len() {
                let i = (self.edits[j] & INDEX_MASK) as usize;
                let id = self.cells[i];
                if self.state[i] & 3 == 0 && self.phase(id) == FLUID {
                    // A single long spill can use the remaining work. Its
                    // edits are recorded only after all moves succeed.
                    // Preserve the completed solve and undo this body only.
                    self.entered.clear();
                    if self.body(i, id, false).is_err() {
                        self.undo_moves(id);
                        // A later grain must check the cells this spill vacated.
                        for &p in &self.entered {
                            self.state[p] &= !(ORIGINAL | ENTERED);
                        }
                        self.partial = true;
                        return;
                    }
                    if self.work >= budget {
                        self.partial = true;
                        return;
                    }
                }
            }
            if !self.changed {
                break;
            }
        }
    }

    // After a spill, a grain and a drop can hold each other up.
    // Only release small mixed clumps completely surrounded by air.
    #[cold]
    fn drop_detached(&mut self, seed: usize) {
        let fluid = self.cells[seed];
        let mut grain = None;
        self.queue.clear();
        self.queue.push(seed);
        let mut j = 0;
        while j < self.queue.len() {
            if self.tick().is_err() {
                return;
            }
            for at in self.neighbors(self.queue[j]) {
                let v = self.cells[at];
                if v == self.air {
                    continue;
                }
                if v != fluid && (self.phase(v) != GRAIN || *grain.get_or_insert(v) != v) {
                    return;
                }
                if !self.queue.contains(&at) {
                    if self.queue.len() == 32 {
                        return;
                    }
                    self.queue.push(at);
                }
            }
            j += 1;
        }

        // Moves always descend. Lower cells vacate their original slots
        // before any upper cell can land there. Undo in reverse order
        // if a path encounters unknown support or exhausts its budget.
        self.queue.sort_unstable_by(|a, b| b.cmp(a));
        self.entered.clear();
        for k in 0..self.queue.len() {
            let from = self.queue[k];
            let id = self.cells[from];
            let mut at = from;
            loop {
                let step = self.destination(at, id, id != fluid, k, false, false);
                let Ok(Some(to)) = step else {
                    for j in (0..k).rev() {
                        self.cells.swap(self.queue[j], self.entered[j]);
                    }
                    return;
                };
                if to == at {
                    break;
                }
                at = to;
            }
            self.cells.swap(from, at);
            self.entered.push(at);
        }
        for k in 0..self.queue.len() {
            self.record(self.queue[k], self.cells[self.entered[k]]);
        }
        for k in 0..self.entered.len() {
            self.record(self.entered[k], self.air);
        }
    }

    fn solve(&mut self, x0: usize, y0: usize, x1: usize, y1: usize) {
        let w = self.width;
        // The host retains the original static air mask to route newly wet
        // pixels through the compositor. The dynamics see normal air.
        if self.phase(STATIC_AIR) == AIR {
            for v in &mut self.cells {
                if *v == STATIC_AIR {
                    *v = self.air;
                }
            }
        }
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
        let budget = MAX_WORK - DETACHED_WORK;
        'scan: for y in (y0..y1).rev() {
            let end = y * w + x1;
            let mut next = y * w + x0;
            while next < end {
                let seed = next;
                next += 1;
                let id = self.cells[seed];
                let phase = self.phase(id);
                if !matches!(phase, GRAIN | FLUID) {
                    // Long runs of the same fixed material or air cannot
                    // start a deposit. Skip them in four-cell reads, keeping
                    // the exact visit order for every grain and fluid.
                    while next + 4 <= end && self.cells[next..next + 4] == [id; 4] {
                        next += 4;
                    }
                    continue;
                }
                if self.state[seed] != 0 {
                    continue;
                }
                if bodies >= MAX_BODIES || self.work >= budget {
                    self.partial = true;
                    break 'scan;
                }
                // A body publishes no edits until its moves have finished.
                // On exhaustion roll back just that body. Previously the
                // caller discarded every settled pool and retried dry grains.
                self.limit = budget.min(self.work + BODY_WORK);
                self.entered.clear();
                if self.body(seed, id, phase == GRAIN).is_err() {
                    self.undo_moves(id);
                    self.partial = true;
                    for &i in self.group.iter().chain(&self.entered) {
                        self.state[i] = (self.state[i] & CHANGED) | DONE;
                    }
                }
                // Include aborted deposits, even if a checked cell stayed dry.
                for &i in &self.probed {
                    self.state[i] &= !PROBED;
                }
                self.probed.clear();
                bodies += 1;
            }
        }
        self.finish_spills(budget);
        // A different body can exhaust the main pass as a pan brings
        // more terrain into view. Resolve detached clumps from completed
        // edits even then. The partial result still cannot enter the cache.
        self.limit = MAX_WORK.min(self.work + DETACHED_WORK);
        for j in 0..self.edits.len() {
            let i = (self.edits[j] & INDEX_MASK) as usize;
            let id = self.cells[i - w];
            if self.cells[i] == self.air
                && self.phase(id) == FLUID
                && self.releases_neighbor(i - w, id)
            {
                self.drop_detached(i - w);
                for &at in &self.probed {
                    self.state[at] &= !PROBED;
                }
                self.probed.clear();
                if self.work >= self.limit {
                    self.partial = true;
                    break;
                }
            }
        }
        for j in 0..self.edits.len() {
            let i = (self.edits[j] & INDEX_MASK) as usize;
            if self.phase(self.cells[i]) == FLUID {
                self.contact(i);
                self.contact(i - w);
            }
        }
        for j in 0..self.contacts.len() {
            self.stratify(self.contacts[j]);
        }
        self.edits.retain_mut(|entry| {
            let i = *entry & INDEX_MASK;
            let previous = *entry >> INDEX_BITS;
            let current = self.cells[i as usize] as u32;
            *entry = i | (current << INDEX_BITS);
            previous != current
        });
    }
}

thread_local! { static WINDOW: RefCell<Window> = RefCell::new(Window::default()); }

#[no_mangle]
pub extern "C" fn kernel_version() -> u32 {
    2
}

#[no_mangle]
pub extern "C" fn profiles() -> usize {
    WINDOW.with_borrow(|k| k.profiles.as_ptr() as usize)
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
        k.solve(x, y, right, bottom);
        k.edits.len() as i32
    })
}

#[no_mangle]
pub extern "C" fn partial() -> u32 {
    WINDOW.with_borrow(|k| k.partial as u32)
}

#[no_mangle]
pub extern "C" fn edits() -> usize {
    WINDOW.with_borrow(|k| k.edits.as_ptr() as usize)
}
