/** The compiled inventory also works with two world scanners. On smaller
 * desktops require positive memory information before adding a painter.
 * Touch and low-memory devices keep their existing path. */
export function useParallelPipeline(): boolean {
  if (typeof window === 'undefined' || typeof Worker === 'undefined' ||
      typeof OffscreenCanvas === 'undefined' || typeof navigator === 'undefined') return false;
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  const cores = navigator.hardwareConcurrency;
  return cores >= 4 && (memory == null ? cores >= 8 : memory >= 8) &&
    navigator.maxTouchPoints === 0 && !window.matchMedia?.('(any-pointer: coarse)').matches;
}

/** World scans, masks and storage reuse the same three threads. The two
 * variable consumers are the edge queue and the Pyramid sampler. Reserve
 * headroom for the viewer and cap their combined concurrency across seeds.
 * The sampler still runs its own pilot and can decline all helper threads. */
export class GenerationBudget {
  private readonly max: number;
  private capacity: number;
  private responsive = 0;
  constructor(cores: number, memory?: number) {
    const limit = memory === undefined ? 9 : memory <= 2 ? 1 : memory <= 4 ? 3 : 9;
    this.capacity = this.max = Math.max(1, Math.min(limit, (Math.floor(cores) || 4) - 2));
  }
  get helpers() { return this.max >= 6 ? Math.min(3, Math.max(0, this.capacity - 4)) : 0; }
  get edges() { return Math.min(6, this.capacity - this.helpers); }

  /** Learn only from actual input on visible requests. Avoid oscillating
   * between policies on every seed, or tuning against a background tab. */
  observe(delay: number) {
    if (!Number.isFinite(delay) || delay < 0) return;
    if (delay > 32) {
      this.capacity = Math.max(Math.min(4, this.max), this.capacity - 1);
      this.responsive = 0;
    } else if (delay < 12 && ++this.responsive >= 3) {
      this.capacity = Math.min(this.max, this.capacity + 1);
      this.responsive = 0;
    } else if (delay >= 12) this.responsive = 0;
  }
}

let desktop: GenerationBudget | undefined;
export function pipelineBudget() {
  return desktop ??= new GenerationBudget(navigator.hardwareConcurrency,
    (navigator as Navigator & { deviceMemory?: number }).deviceMemory);
}

export function observeGenerationInput(signal: AbortSignal) {
  const budget = pipelineBudget();
  let worst = -1;
  const observe = (event: Event) => {
    if (event.isTrusted && !document.hidden && event.timeStamp > 0)
      worst = Math.max(worst, performance.now() - event.timeStamp);
  };
  const types = ['pointerdown', 'pointermove', 'wheel'] as const;
  for (const type of types) window.addEventListener(type, observe, { passive: true, capture: true, signal });
  return () => {
    for (const type of types) window.removeEventListener(type, observe, true);
    if (!signal.aborted) budget.observe(worst);
  };
}
