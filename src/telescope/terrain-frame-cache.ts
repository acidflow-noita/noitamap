import type { TerrainViewportPlan } from './terrain-viewport-compositor';
import { desktopInput } from './desktop-input';

/** Reserve at most 16 MiB of RGBA pixels for revisiting old touch cameras.
 * The current display and its sampling grid are independent of this cache. */
export function touchTerrainBudget(): number | undefined {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return;
  if (!navigator.maxTouchPoints && !window.matchMedia?.('(pointer: coarse)').matches) return;
  if (!desktopInput(navigator)) return 4 * 1024 * 1024;
}

type View = { texture?: WebGLTexture; checked: boolean };
const pixels = (plan: TerrainViewportPlan) => plan.pixelWidth * plan.pixelHeight;

/** One order for camera selection and GPU eviction. When a denser frame is
 * still on screen, reserve the ordinary camera's place without allocating a
 * second texture. A return visit will draw any missing texture normally. */
export class TerrainFrameCache {
  private views = new Map<TerrainViewportPlan, View>();
  private retained = 0;
  constructor(readonly maximum: number, private release: (texture: WebGLTexture) => void,
    readonly budget = touchTerrainBudget() ?? 16 * 1024 * 1024) {}

  get(plan: TerrainViewportPlan) { return this.views.get(plan); }

  reserve(plan: TerrainViewportPlan) {
    const size = pixels(plan);
    if (size > this.budget || plan.temporaryView) return;
    const view = this.views.get(plan) ?? { checked: false };
    if (!this.views.delete(plan)) this.retained += size;
    while (this.retained > this.budget) this.remove(this.views.keys().next().value!);
    this.views.set(plan, view);
    return view;
  }

  remove(plan: TerrainViewportPlan) {
    const view = this.views.get(plan);
    if (!view) return;
    this.views.delete(plan);
    this.retained -= pixels(plan);
    if (view.texture) this.release(view.texture);
  }

  clear() {
    for (const plan of this.views.keys()) this.remove(plan);
  }

  covering(area: { x: number; y: number; width: number; height: number }, maxScale: number) {
    let match: TerrainViewportPlan | undefined;
    for (const plan of this.views.keys()) {
      if (plan.scale <= maxScale && (!match || plan.scale >= match.scale) && plan.x <= area.x && plan.y <= area.y &&
        plan.x + plan.width >= area.x + area.width && plan.y + plan.height >= area.y + area.height) match = plan;
    }
    return match;
  }
}
