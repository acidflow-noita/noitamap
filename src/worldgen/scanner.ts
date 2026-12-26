import { loadOnce } from '../telescope/load-once';

const full = loadOnce(() => import('./full-scanner'));
const classic = loadOnce(() => import('./classic-scanner'));

export function loadWorldScanner(fullPixels: boolean) {
  return fullPixels ? full() : classic();
}

export type WorldScanner = Awaited<ReturnType<typeof loadWorldScanner>>;

/** A Daily always uses all spells. An explicit empty list means none. */
export function applyWorldUnlocks(rules: Pick<WorldScanner, 'setUnlocks' | 'UNLOCKABLES'>,
  daily: boolean, unlocked?: string[] | null) {
  rules.setUnlocks(daily || unlocked == null ? Object.keys(rules.UNLOCKABLES) : unlocked);
}
