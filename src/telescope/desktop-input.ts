type Hardware = { hardwareConcurrency?: number; maxTouchPoints?: number; deviceMemory?: number };

/** Some Windows desktops expose virtual touch contacts without a coarse
 * pointer. Keep the desktop worker and cache budgets when a mouse is the
 * primary input and the machine has headroom. Never infer this from OS or
 * viewport size. Real touchscreens and ambiguous input stay conservative. */
export function desktopInput(nav: Hardware | undefined): boolean {
  if (!nav || typeof window === 'undefined') return false;
  const coarse = !!window.matchMedia?.('(any-pointer: coarse)').matches;
  if (!coarse && nav.maxTouchPoints === 0) return true;
  // Firefox on Windows can also report a secondary coarse device while
  // exposing zero touch points. Require an unambiguous primary mouse,
  // zero touches, and the larger desktop budget for this combination.
  if (coarse ? nav.maxTouchPoints !== 0 || window.matchMedia('(pointer: coarse)').matches
             : !(nav.maxTouchPoints && nav.maxTouchPoints > 0)) return false;
  return (nav.hardwareConcurrency ?? 0) >= 8 &&
    (nav.deviceMemory === undefined || nav.deviceMemory >= 8) &&
    !!window.matchMedia?.('(pointer: fine) and (hover: hover)').matches;
}
