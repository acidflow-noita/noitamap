import { LiquidMaskWorkerClient, takeOpeningWorker } from './mask-worker-client';
import type { ViewLiquidMask } from './mask-worker-client';
import { assertMaskBounds, type MaskBounds } from './mask-index';
import { liquidBoundsContain, liquidBoundsOverlap, liquidSupportWindow } from './geometry';
import { clearCapturedFluids } from './captured-reservations';
import type { BakedDziPlacement } from '../telescope/baked-dzi-loader';
import type { MaskAsset } from './mask-worker';
import type { LiveLiquidInput } from './live-source';
import type { LiveMaskWindow } from './live-mask-window';
import { primeMaterials, type OpeningIdentity, type OpeningMaterials } from './opening-cache';
import { settleMaterials } from './simulation/mode';
import { LAB_FLOOR_ROWS, type LabFloor } from './lab-floor';
import type { DynamicMapName } from '../data_sources/tile_data';
import { artifact as regularAsset, pools as regularPools } from './holy-mountain-water.json';
import { artifact as plusAsset, pools as plusPools } from './holy-mountain-water-ng-plus.json';
import { artifact as nightmareAsset, pools as nightmarePools } from './holy-mountain-water-nightmare.json';
import { artifact as staticAsset, holyMountains } from './static-sources.json';
import { BASIN_ROWS, EMPTY_BASIN, type BasinPlacements } from './basin-placements';

const masks = {
  'dynamic-main-branch': { artifact: regularAsset, pools: regularPools, url: new URL('./assets/holy-mountain-water.bin.gz', import.meta.url).href },
  'new-game-plus-dynamic-main-branch': { artifact: plusAsset, pools: plusPools, url: new URL('./assets/holy-mountain-water-ng-plus.bin.gz', import.meta.url).href },
  'nightmare-dynamic-main-branch': { artifact: nightmareAsset, pools: nightmarePools, url: new URL('./assets/holy-mountain-water-nightmare.bin.gz', import.meta.url).href },
} satisfies Record<DynamicMapName, unknown>;
const BLOCK = 256;
const MAX_LIVE_PIXELS = 48 * BLOCK * BLOCK; // At most 3 MiB for a live mask, including edge padding.

function aligned(view: MaskBounds, pad = 0, step = BLOCK) {
  const x = Math.floor((view.x - pad) / step) * step;
  const y = Math.floor((view.y - pad) / step) * step;
  return { x, y, width: Math.ceil((view.x + view.width + pad - x) / step) * step,
    height: Math.ceil((view.y + view.height + pad - y) / step) * step };
}

export function fitsLiveWindow(view: MaskBounds) {
  const { width, height } = windowFor(view, settleMaterials).bounds;
  return width * height <= MAX_LIVE_PIXELS;
}

function fitsMeasurement(area: MaskBounds, outer = aligned(area)) {
  return (area.width + 2) * (area.height + 2) <= 3_000_000 && outer.width * outer.height <= 64 * BLOCK * BLOCK;
}

// Keep offscreen support for pools and piles. A 4K viewport can fit in the
// solver yet exceed its budget when rounded out to full GPU read blocks.
// Trim the assembly to page boundaries, keeping the original tiles reusable.
function measuredWindow(view: MaskBounds) {
  for (const pad of [128, 96, 64, 32, 16, 0]) {
    const outer = aligned(view, pad);
    if (outer.width * outer.height > 64 * BLOCK * BLOCK) continue;
    for (const step of [BLOCK, 64, 16]) {
      const bounds = step === BLOCK ? outer : aligned(view, pad, step);
      if (fitsMeasurement(bounds, outer)) {
        return { focus: view, bounds, coverage: { x: bounds.x + pad, y: bounds.y + pad,
          width: bounds.width - pad * 2, height: bounds.height - pad * 2 } };
      }
    }
  }
}

// A wider drag may fit after aligning to 16-cell pages. Preserve at
// least 64 cells of offscreen support on each side, including upstream.
export function supportsDragWindow(view: MaskBounds) {
  const region = measuredWindow(view);
  if (!region) return false;
  if (region.bounds.width - region.coverage.width >= 128) return true;
  // Whole readback blocks can cover the full gravity margin even when the
  // displayed pages alone cannot. Include every edge of the reusable area.
  const { x, y, width, height } = region.coverage;
  return liquidBoundsContain(liquidSupportWindow(region.bounds), {
    x: x - 64, y: y - 64, width: width + 128, height: height + 128,
  });
}

type SpillSources = Pick<LiquidMaskInputs, 'labFloors' | 'liveBasins'>;

// Include upstream material when entering a spill from below. The Water
// Cave corner can also receive liquid from the lab on its left.
function includeSpillSources(sample: NonNullable<ReturnType<typeof measuredWindow>>, sources?: SpillSources) {
  if (!sources?.labFloors?.length && !sources?.liveBasins?.size) return sample;
  const { coverage, bounds, focus } = sample;
  let left = bounds.x, right = left + bounds.width, top = bounds.y, bottom = top + bounds.height;
  let upstream = top, feedBottom = focus.y + focus.height;
  for (const floor of sources.labFloors ?? []) {
    const source = floor.sourceY ?? floor.y - 512;
    if (floor.x >= coverage.x + coverage.width || coverage.x >= floor.x + 512 ||
        source >= coverage.y + coverage.height || coverage.y >= floor.y + LAB_FLOOR_ROWS) continue;
    upstream = Math.min(upstream, source);
    top = Math.min(top, floor.y - 512);
    feedBottom = Math.max(feedBottom, floor.y + BLOCK);
    left = Math.min(left, floor.x - (floor.waterCave ? 512 : 0));
    right = Math.max(right, floor.x + 512);
  }
  // An empty altar can catch loose material from the two adjacent
  // terrain blocks. Keep both banks even for a close view of one edge.
  // A neighboring room just outside the view should neither trigger
  // readback now nor inherit this solve when the camera enters it.
  if (sources.liveBasins) for (const room of sources.liveBasins.values()) {
    if (room?.key !== EMPTY_BASIN) continue;
    const y = room.y - holyMountains.offsetY;
    const zone = { x: room.x, y: y - BLOCK, width: 512, height: BLOCK + BASIN_ROWS + holyMountains.offsetY };
    if (!liquidBoundsOverlap(coverage, zone) ||
        (bounds.x <= room.x - BLOCK && bounds.x + bounds.width >= room.x + 512 + BLOCK &&
         bounds.y <= y - BLOCK && bounds.y + bounds.height >= y + BLOCK)) continue;
    if (focus.x + focus.width <= zone.x) coverage.width = zone.x - coverage.x;
    else if (focus.x >= zone.x + zone.width) {
      coverage.width -= zone.x + zone.width - coverage.x;
      coverage.x = zone.x + zone.width;
    } else if (focus.y + focus.height <= zone.y) coverage.height = zone.y - coverage.y;
    else if (focus.y >= zone.y + zone.height) {
      coverage.height -= zone.y + zone.height - coverage.y;
      coverage.y = zone.y + zone.height;
    } else {
      left = Math.min(left, room.x - BLOCK);
      right = Math.max(right, room.x + 512 + BLOCK);
      top = Math.min(top, y - BLOCK);
      feedBottom = Math.max(feedBottom, y + BLOCK);
    }
  }
  // Prefer a full upstream column over spare padding. A clipped source
  // can otherwise make a settled pool disappear during an overlapping pan.
  bottom = Math.max(bottom, feedBottom);
  if (upstream < top) {
    const full = { x: left, y: upstream, width: right - left, height: bottom - upstream };
    if (fitsMeasurement(full)) return { ...sample, bounds: full };
    const vertical = { ...bounds, y: upstream, height: full.height };
    if (fitsMeasurement(vertical)) return { ...sample, bounds: vertical };
    const compact = aligned(focus, 64, 16);
    const area = { ...compact, y: upstream, height: Math.max(feedBottom, compact.y + compact.height) - upstream };
    if (fitsMeasurement(area)) return { focus, bounds: area, coverage: focus };
  }
  const height = bottom - top;
  if (left === bounds.x && right === left + bounds.width && height === bounds.height) return sample;
  // Prefer gravity to lateral padding when the full extension won't fit.
  for (const area of [{ x: left, y: top, width: right - left, height }, { ...bounds, y: top, height }])
    if (fitsMeasurement(area)) return { ...sample, bounds: area };
  return sample;
}

function windowFor(view: MaskBounds, settle: boolean, sources?: SpillSources) {
  if (settle) {
    const full = measuredWindow(view);
    if (full) return includeSpillSources(full, sources);
    // Zooming out past the readback budget used to erase the whole solve.
    // Keep a centered, padded solve until the overview zoom threshold.
    // The outer part still uses the full captured animation mask.
    const scale = Math.min(1, Math.sqrt(1_900_000 / (view.width * view.height)));
    const width = Math.max(1, Math.min(3072, Math.floor(view.width * scale)));
    const height = Math.max(1, Math.min(3072, Math.floor(view.height * scale)));
    const center = measuredWindow({ x: view.x + Math.floor((view.width - width) / 2),
      y: view.y + Math.floor((view.height - height) / 2), width, height });
    if (center) return includeSpillSources(center, sources);
  }
  const bounds = aligned(view);
  return { focus: view, bounds, coverage: bounds };
}
export interface LiquidMaskInputs {
  capture: DynamicMapName | null;
  labFloors?: readonly LabFloor[];
  liveBasins?: BasinPlacements;
  entrances?: readonly import('./entrance-layer').EntranceCoverage[];
  baked?: readonly Pick<BakedDziPlacement, 'x' | 'width' | 'liquidMask'>[];
  generated?(): LiveLiquidInput | undefined;
  openingIdentity?: OpeningIdentity;
  exclusions(bounds: MaskBounds): readonly MaskBounds[];
}

// Skip the large regular capture for the usual dry central cameras. In this
// strip only altar tops/cups and the separately loaded lower pools are wet.
// The six altar bands run from 15 px above the biome edge to 192 px below.
function needsStaticMask({ x, y, width, height }: MaskBounds) {
  if (y + height <= -5632 || y >= 41984 || x + width <= -53760 || x >= 53760) return false;
  if (x < -2560 || x + width > 2048 || y < (x >= -1024 ? 0 : 179) || y + height > 12288) return true;
  return [1024, 2560, 4608, 6144, 8192, 10240].some(edge => y < edge + 192 && y + height > edge - 15);
}

const staticMask = { url: new URL('./assets/static-mask.bin.gz', import.meta.url).href,
  bytes: staticAsset.bytes, sha256: staticAsset.sha256 };

// Replace only the upper stamp on the historical mask, before clipping
// against foreground terrain. Daily and touch can do this without decoding
// a material grid or reading pixels back from the canvas. The five wet
// altar stamps have the same row spans, including the partial first row.
function applySeedBasins(rooms: BasinPlacements, bounds: MaskBounds, pixels: Uint8Array) {
  for (const room of rooms.values()) {
    if (!room) continue;
    const x = room.x - bounds.x, y = room.y - bounds.y;
    if (x + 440 <= 0 || x + 73 >= bounds.width || y + 120 <= 0 || y + 21 >= bounds.height) continue;
    const wet = room.key !== EMPTY_BASIN;
    for (let row = Math.max(21, -y); row < Math.min(120, bounds.height - y); row++) {
      const start = (row + y) * bounds.width;
      if (row < 40) {
        // Old settled drops could reach four rows above the actual surface.
        pixels.fill(0, start + Math.max(0, x + 73), start + Math.min(bounds.width, x + 440));
        if (!wet || row < 25) continue;
      }
      const inset = row <= 50 ? (row === 43 || row === 47 ? 147 : 149) : 145 + 2 * Math.max(0, row - 81);
      const left = Math.max(0, x + (row === 25 ? 257 : row < 40 ? 73 : inset));
      const right = Math.min(bounds.width, x + (row < 40 ? 440 : 526 - inset));
      if (left < right) pixels.fill(wet ? 255 : 0, start + left, start + right);
    }
  }
}

// Apply the same replacement as the image compositor. Source water must
// stop refracting even if an older capture still describes it as wet.
function applyEntrances(inputs: LiquidMaskInputs, bounds: MaskBounds, pixels: Uint8Array) {
  if (!inputs.entrances) return;
  for (const { mask, wetBits } of inputs.entrances) {
    if (!liquidBoundsOverlap(mask, bounds)) continue;
    const dx = mask.x - bounds.x, dy = mask.y - bounds.y;
    const left = Math.max(0, -dx), right = Math.min(mask.width, bounds.width - dx);
    const end = Math.min(mask.height, bounds.height - dy);
    for (let y = Math.max(0, -dy); y < end; y++) {
      let i = y * mask.width + left, dst = (dy + y) * bounds.width + dx + left;
      for (let x = left; x < right; x++, i++, dst++) {
        const bit = 1 << (i & 7);
        if (wetBits[i >> 3] & bit) pixels[dst] = 255;
        else if ((mask.airBits?.[i >> 3] ?? 0) & bit) pixels[dst] = 0;
      }
    }
  }
}

function merge(target: Uint8Array, source: Uint8Array) {
  // Complete worker/window buffers, one bitwise union per four pixels.
  const words = source.length >>> 2;
  const out = new Uint32Array(target.buffer, target.byteOffset, words);
  const input = new Uint32Array(source.buffer, source.byteOffset, words);
  for (let i = 0; i < words; i++) out[i] |= input[i];
  for (let i = words * 4; i < source.length; i++) target[i] |= source[i];
}

// An authoritative pool rectangle includes its dry cutouts too.
function applyPools(pools: readonly MaskBounds[], bounds: MaskBounds, target: Uint8Array | Uint16Array, restore?: Uint8Array) {
  for (const pool of pools) {
    const left = Math.max(0, pool.x - bounds.x), right = Math.min(bounds.width, pool.x + pool.width - bounds.x);
    const bottom = Math.min(bounds.height, pool.y + pool.height - bounds.y);
    if (right <= left) continue;
    for (let row = Math.max(0, pool.y - bounds.y); row < bottom; row++) {
      const start = row * bounds.width;
      if (restore) target.set(restore.subarray(start + left, start + right), start + left);
      else target.fill(0, start + left, start + right);
    }
  }
}

/** Captured pools also work on static and published maps. Only a generated
 * viewer can open the optional, bounded material reader. */
export class LiquidMaskProvider {
  private worker?: LiquidMaskWorkerClient;
  private live?: LiveMaskWindow;
  private opening?: OpeningMaterials;
  // Retain one uncut result. The first terrain paint needs material IDs
  // before markers exist. Animation masks must use the final marker cutouts.
  private settled?: { bounds: MaskBounds; coverage: MaskBounds; pixels: Uint8Array | null; centerOnly: boolean };
  private generatedPending = false;
  private loaded = new Set<string>();
  private destroyed = false;
  private preparations = 0;
  private lastPrepareMs = 0;
  constructor(private inputs: LiquidMaskInputs) {}

  warm(view?: MaskBounds) {
    this.worker ??= takeOpeningWorker();
    void import('./live-mask-window').catch(() => {});
    if (view && this.inputs.openingIdentity && settleMaterials && !this.inputs.baked?.length) {
      const { bounds } = windowFor(view, true, this.inputs);
      this.opening = primeMaterials(this.inputs.openingIdentity, bounds, !liquidBoundsContain(bounds, view));
    }
  }

  readyFor(view: MaskBounds) {
    if (!this.settled) return false;
    const { centerOnly, coverage } = this.settled;
    if (!centerOnly) return liquidBoundsContain(coverage, view);
    const region = windowFor(view, true, this.inputs);
    return !liquidBoundsContain(region.bounds, view) && liquidBoundsContain(coverage, region.focus);
  }

  // Decide whether a moving camera can share a pending solve using the
  // actual coverage, excluding the padding reserved for upstream material.
  navigationWindow(view: MaskBounds) {
    const sample = windowFor(view, true, this.inputs);
    const region = this.live?.restoreFor(view, sample);
    return { coverage: region?.coverage ?? sample.coverage, focus: sample.focus, saved: !!region };
  }

  canRestore(view: MaskBounds) {
    return !!this.live?.restoreFor(view, windowFor(view, true, this.inputs));
  }

  snapshotReady(view: MaskBounds | null) {
    // An overview can retain a previous close-up patch. It is valid in
    // world coordinates but must not become a cold overview snapshot.
    return view && fitsLiveWindow(view) ? this.readyFor(view) : !this.live?.hasPreview;
  }

  clearPreview(signal: AbortSignal) {
    this.settled = undefined;
    return this.live?.clearPreview(signal);
  }

  // The opening solve and its cache contain only generated data and the small
  // authoritative pools. Supplemental masks belong to the animation crop.
  private async compose(view: MaskBounds, bounds: MaskBounds, coverage: MaskBounds, primary: Uint8Array | null,
    signal: AbortSignal, complete: boolean, onProgress?: (mask: ViewLiquidMask) => void) {
    if (!liquidBoundsContain(bounds, view)) {
      const outer = aligned(view);
      assertMaskBounds(outer);
      const asset = this.inputs.capture && masks[this.inputs.capture];
      let wide: Uint8Array | null = null;
      if (asset && asset.pools.some(p => liquidBoundsOverlap(p, view))) {
        const worker = this.worker ??= new LiquidMaskWorkerClient();
        try {
          wide = await worker.paint(outer, [{ url: asset.url, bytes: asset.artifact.bytes, sha256: asset.artifact.sha256 }], signal);
        } catch (error) {
          signal.throwIfAborted();
          if ((error as Error)?.name === 'AbortError' || this.destroyed) return null;
          // A missing outer mask must not discard the settled center.
        }
        signal.throwIfAborted();
      }
      if (primary) {
        wide ??= new Uint8Array(outer.width * outer.height);
        const left = Math.max(0, outer.x - bounds.x), right = Math.min(bounds.width, outer.x + outer.width - bounds.x);
        const bottom = Math.min(bounds.height, outer.y + outer.height - bounds.y);
        for (let y = Math.max(0, outer.y - bounds.y); y < bottom; y++)
          wide.set(primary.subarray(y * bounds.width + left, y * bounds.width + right),
            (bounds.y - outer.y + y) * outer.width + bounds.x - outer.x + left);
      }
      primary = wide; bounds = outer; coverage = view;
      // A pan or a tighter zoom can require different foreground cells.
      complete = false;
    }
    const assets = new Map<string, MaskAsset>();
    if (this.inputs.capture === 'dynamic-main-branch') {
      if (needsStaticMask(view) || (this.loaded.has(staticMask.url) && needsStaticMask(coverage))) assets.set(staticMask.url, staticMask);
      else if (needsStaticMask(coverage)) coverage = view;
    }
    const baked = this.inputs.baked?.filter(p => p.x < bounds.x + bounds.width && p.x + p.width > bounds.x) ?? [];
    for (const { liquidMask, x, width } of baked) if (liquidMask) {
      if (x < view.x + view.width && x + width > view.x) assets.set(liquidMask.url, liquidMask);
      else coverage = view;
    }
    if (!primary && this.inputs.entrances?.some(({ mask }) => liquidBoundsOverlap(mask, bounds)))
      primary = new Uint8Array(bounds.width * bounds.height);
    if (!primary && !assets.size) return null;
    // A newer camera can replace this.settled while the asset is loading.
    // The old window may still be owned by the live mask cache.
    const retained = primary && this.settled?.pixels === primary;
    const worker = this.worker ??= new LiquidMaskWorkerClient();
    if (primary && onProgress && [...assets.keys()].some(url => !this.loaded.has(url))) {
      const interim = primary.slice();
      applyEntrances(this.inputs, bounds, interim);
      const partial = await worker.crop(bounds, interim, this.inputs.exclusions(bounds), signal);
      signal.throwIfAborted();
      if (this.destroyed) return null;
      if (partial) onProgress({ ...partial, complete: false });
    }
    let extra: Uint8Array | undefined;
    for (const asset of assets.values()) {
      let pixels: Uint8Array;
      try {
        pixels = await worker.paint(bounds, [asset], signal);
      } catch (error) {
        signal.throwIfAborted();
        if (this.destroyed || (error as Error)?.name === 'AbortError') return null;
        // A missing sidecar must not take away the other verified sources.
        this.loaded.delete(asset.url);
        complete = false;
        continue;
      }
      signal.throwIfAborted();
      if (this.destroyed) return null;
      this.loaded.add(asset.url);
      if (asset === staticMask && baked.length)
        clearCapturedFluids(pixels, bounds, baked.filter(p => !p.liquidMask?.preservesCapturedFluids));
      if (asset === staticMask && this.inputs.liveBasins) applySeedBasins(this.inputs.liveBasins, bounds, pixels);
      if (asset === staticMask && this.inputs.generated) this.live?.clipCaptured(bounds, pixels);
      if (extra) merge(extra, pixels);
      else extra = pixels;
    }
    if (extra && primary) {
      if (this.inputs.capture) applyPools(masks[this.inputs.capture].pools, bounds, extra);
      merge(extra, primary);
    }
    // crop transfers its buffer and cuts marker holes. Never give it a
    // retained window or mutate one when adding the supplemental sources.
    const pixels = extra ?? (retained && primary ? primary.slice() : primary);
    if (!pixels) return null;
    applyEntrances(this.inputs, bounds, pixels);
    const mask = await worker.crop(bounds, pixels, this.inputs.exclusions(bounds), signal);
    signal.throwIfAborted();
    return mask && !this.destroyed ? { ...mask, coverage, complete } : null;
  }

  async prepare(view: MaskBounds, signal: AbortSignal, onProgress?: (mask: ViewLiquidMask) => void,
    purpose: 'animation' | 'opening' | 'materials' = 'animation', activate?: Promise<void>): Promise<ViewLiquidMask | null> {
    const opening = purpose === 'opening', materialsOnly = purpose !== 'animation';
    signal.throwIfAborted();
    if (this.destroyed || (!this.inputs.capture && !this.inputs.generated && !this.inputs.baked?.some(p => p.liquidMask))) return null;
    if (this.settled && this.readyFor(view)) {
      const { pixels, bounds, coverage } = this.settled;
      return materialsOnly ? null : this.compose(view, bounds, coverage, pixels, signal, true, onProgress);
    }
    if (!activate) this.settled = undefined;
    const started = performance.now();
    const requested = windowFor(view, !!this.inputs.generated && settleMaterials, this.inputs);
    // Select the region before composing any masks. Terrain pages and
    // every static cutout must use the saved grid's original coordinates.
    const { bounds, coverage } = this.live?.restoreFor(view, requested) ?? requested;
    // An oversized camera still displays the unedited terrain outside the
    // solved center. Never import a spill from that visible outer area.
    const centerOnly = !liquidBoundsContain(bounds, view);
    assertMaskBounds(bounds); this.preparations++;
    const generated = bounds.width * bounds.height <= MAX_LIVE_PIXELS ? this.inputs.generated : undefined;
    const asset = this.inputs.capture && masks[this.inputs.capture];
    const supplemental = !materialsOnly && (this.inputs.baked?.some(p => p.liquidMask) ||
      (this.inputs.capture === 'dynamic-main-branch' && needsStaticMask(view)));
    const area = generated || supplemental ? bounds : view;
    const pools = asset?.pools.filter(pool => pool.x < area.x + area.width && pool.y < area.y + area.height &&
      pool.x + pool.width > area.x && pool.y + pool.height > area.y) ?? [];
    this.generatedPending = false;
    // A previous close-up is only a finite rectangle. Do not leave it
    // floating in the terrain when a wider view exceeds the live budget.
    if (!generated && this.live && settleMaterials) {
      await this.live.clearPreview(signal);
      signal.throwIfAborted();
    }
    if (!generated && !pools.length && !supplemental) return null;
    const worker = () => this.worker ??= new LiquidMaskWorkerClient();
    // During navigation the worker can paint the authoritative mask while
    // the GPU reads new terrain. Join before settlement or a cached upload.
    const painting = asset && pools.length ? worker().paint(bounds,
      [{ url: asset.url, bytes: asset.artifact.bytes, sha256: asset.artifact.sha256 }], signal) : null;
    const initialMask = generated && this.live && !opening ? null : await painting;
    signal.throwIfAborted();
    let pixels = initialMask;
    if (generated) {
      if (!materialsOnly && initialMask && onProgress && !this.live) {
        const interim = initialMask.slice();
        applyEntrances(this.inputs, bounds, interim);
        const partial = await worker().crop(bounds, interim, this.inputs.exclusions(bounds), signal);
        signal.throwIfAborted();
        if (this.destroyed) return null;
        if (partial) onProgress({ ...partial, complete: false });
      }
      try {
        if (!this.live) {
          const { LiveMaskWindow } = await import('./live-mask-window');
          signal.throwIfAborted();
          if (this.destroyed) return null;
          const input = generated();
          if (input) this.live = new LiveMaskWindow(input);
        }
        // Keep every captured pool rectangle out of the simulation, including
        // dry holes. Restore its exact wet mask after any generated edits.
        const initial = opening ? this.opening?.(bounds, centerOnly) : undefined;
        this.opening = undefined;
        const reading = this.live?.read(bounds, signal, (cells, support) => {
          const crop = support === bounds ? undefined : bounds;
          if (crop && asset) applyPools(asset.pools, support, cells);
          else if (painting) applyPools(pools, bounds, cells);
          return worker().settle(support, cells, signal, crop);
        }, opening, initial, coverage, activate, painting, centerOnly);
        const [live, captured] = await Promise.all([reading, painting]);
        pixels = captured;
        signal.throwIfAborted();
        if (this.destroyed) return null;
        this.generatedPending = live === undefined;
        if (live) {
          pixels = captured ? live.slice() : live;
          if (captured) applyPools(pools, bounds, pixels, captured);
        }
      } catch (error) {
        signal.throwIfAborted();
        if (this.destroyed || (error as Error)?.name === 'AbortError') return null;
        // A missing optional GPU read must leave captured water usable.
        pixels = await painting;
        signal.throwIfAborted();
        if (!pixels && !supplemental) throw error;
        this.generatedPending = true;
      }
    }
    if (generated && settleMaterials && this.live?.settled && !this.generatedPending)
      this.settled = { pixels, bounds, coverage, centerOnly };
    else this.settled = undefined;
    // Do not reuse a wide, capture-only crop when zooming in to a live view.
    const complete = !this.inputs.generated || (!!generated && !this.generatedPending);
    const mask = materialsOnly ? null : await this.compose(view, bounds, coverage, pixels, signal, complete, onProgress);
    this.lastPrepareMs = performance.now() - started;
    return mask;
  }
  stats() { return { preparations: this.preparations, capturedMask: this.inputs.capture !== null, capture: this.inputs.capture,
    generatedPending: this.generatedPending, ...this.live?.stats(), lastPrepareMs: this.lastPrepareMs }; }
  destroy() {
    this.destroyed = true; this.worker?.destroy(); this.live?.destroy(); this.live = undefined; this.settled = undefined;
  }
}
