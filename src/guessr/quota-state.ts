import { gameApiOrigin } from './api-origin';
export type SharedQuota = 'worker' | 'starts' | 'ranked';
interface QuotaNotice {
  scope: SharedQuota;
  resetAt: number;
}
const key = 'guessr-daily-limits-v1';
const changed = new EventTarget();
const fallback = new Map<SharedQuota, number>();
const scopes: SharedQuota[] = ['worker', 'starts', 'ranked'];
// The old 'starts' entry could be set from a forecast. Keep hard provider limits across upgrades.
const storageScope = (scope: SharedQuota) => scope === 'starts' ? 'confirmedStarts' : scope;
export function currentQuota(now = Date.now()): QuotaNotice | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? '{}');
    for (const scope of scopes) {
      const until = saved[storageScope(scope)];
      if (Number.isSafeInteger(until)) fallback.set(scope, until);
    }
  } catch {
    /* The current tab can still display the response. */
  }
  for (const scope of scopes) {
    const until = fallback.get(scope);
    if (until && until > now && until <= now + 86460000) return { scope, resetAt: until };
  }
}
export function watchQuota(onChange: () => void): () => void {
  changed.addEventListener('change', onChange);
  return () => changed.removeEventListener('change', onChange);
}
export function acceptStartAvailability(resetAt: number): void {
  if (!Number.isSafeInteger(resetAt) || resetAt <= Date.now() || resetAt > Date.now() + 86460000) return;
  update('starts', resetAt);
}
export function newStartsPaused(): boolean {
  const scope = currentQuota()?.scope;
  return scope === 'starts' || scope === 'worker';
}
let nextStatusRead = 0,
  statusPending: Promise<void> | undefined;
const staticStatusUrl = () => import.meta.env.VITE_GUESSR_AVAILABILITY_URL ||
  (import.meta.env.PROD && typeof location !== 'undefined' && location.hostname === 'dynamic-map.noitamap.com' &&
    gameApiOrigin() === 'https://guessr-api.sage-data.xyz'
    ? 'https://noitamap-guessr-status.wuote.workers.dev/availability.json' : '');
/** Read an independently served, public availability file. Avoid spending a game Worker request to show the closed sign. */
export function refreshStartAvailability(): Promise<void> {
  const url = staticStatusUrl();
  if (!gameApiOrigin() || !url) return Promise.resolve();
  if (statusPending) return statusPending;
  const now = Date.now();
  if (now < nextStatusRead) return Promise.resolve();
  statusPending = (async () => {
    try {
      const response = await fetch(url, {
        credentials: 'omit',
        cache: 'no-cache',
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw Error('Status unavailable');
      const value = (await response.json()) as {state?:unknown; confirmed?:unknown; retryAt?:number; validUntil?:number} | null,
        time = Date.now();
      if (
        !value || typeof value.validUntil !== 'number' || typeof value.retryAt !== 'number' ||
        !Number.isSafeInteger(value.validUntil) ||
        value.validUntil <= time ||
        !Number.isSafeInteger(value.retryAt) ||
        value.retryAt > time + 86460000
      )
        throw Error('Stale status');
      if (value.state === 'paused' && value.confirmed === true && value.retryAt > time) {
        acceptStartAvailability(Math.min(value.validUntil, value.retryAt));
        nextStatusRead = Math.min(value.validUntil, value.retryAt, time + 60000);
        return;
      }
      if (value.state !== 'open') throw Error('Status unavailable');
      nextStatusRead = Math.min(time + 60000, value.validUntil);
    } catch {
      nextStatusRead = Date.now() + 30000;
      // Retry the advisory feed in the background. The game API admits each start.
    }
  })().finally(() => {
    statusPending = undefined;
  });
  return statusPending;
}
export function watchStartMenu(root: HTMLElement): () => void {
  let closed = false,
    timer: ReturnType<typeof setTimeout> | undefined;
  const buttons = root.querySelectorAll<HTMLButtonElement>('[data-guessr-start]');
  const paint = () => {
    buttons.forEach(button => { button.disabled = newStartsPaused(); });
  };
  const refresh = async () => {
    clearTimeout(timer);
    if (closed || document.visibilityState === 'hidden') return;
    await refreshStartAvailability();
    if (closed) return;
    paint();
    timer = setTimeout(() => void refresh(), Math.max(1000, (nextStatusRead || Date.now() + 60000) - Date.now()));
  };
  paint();
  void refresh();
  const stop = watchQuota(paint);
  const visible = () => {
    if (document.visibilityState === 'visible') void refresh();
  };
  document.addEventListener('visibilitychange', visible);
  return () => {
    closed = true;
    stop();
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', visible);
  };
}
function update(scope: SharedQuota, resetAt?: number) {
  currentQuota();
  if (resetAt === fallback.get(scope)) return;
  if (resetAt) fallback.set(scope, resetAt);
  else fallback.delete(scope);
  try {
    const entries = Array.from(fallback, ([scope, until]) => [storageScope(scope), until]);
    sessionStorage.setItem(key, JSON.stringify(Object.fromEntries(entries)));
  } catch {}
  changed.dispatchEvent(new Event('change'));
}
export async function blockedNewStart(path: string): Promise<QuotaNotice | undefined> {
  if (!['/api/streams/sessions', '/api/games/sessions', '/api/attempts/new'].includes(path)) return;
  void refreshStartAvailability();
  const notice = currentQuota();
  return notice && newStartsPaused() ? notice : undefined;
}
export function startPauseText(notice: QuotaNotice): string {
  return notice.scope === 'worker' ? 'The game service has reached its daily limit.'
    : 'New games are paused to let active games finish.';
}
/** Check failed game requests already made by the player. A generic 429, 5xx or socket disconnect is not a daily quota. */
export async function gameFetch(url: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const href = typeof Request !== 'undefined' && url instanceof Request ? url.url : String(url);
  const path = new URL(href, typeof location === 'undefined' ? 'https://local.invalid' : location.origin).pathname;
  if (init?.method === 'POST') {
    const notice = await blockedNewStart(path);
    if (notice)
      return Response.json(
        { error: startPauseText(notice), quota: notice.scope, resetAt: notice.resetAt },
        { status: 429 }
      );
  }
  const response = await fetch(url, init);
  if (response.ok) {
    if (currentQuota()?.scope === 'worker') update('worker');
    return response;
  }
  const marker = response.headers?.get('X-Guessr-Daily-Quota');
  // An older Worker can still refuse this one request during a rollout.
  if (response.status === 503 && marker === 'checking')
    return Response.json({ error: 'The game service is unavailable.' }, { status: 503 });
  const scope = marker as SharedQuota;
  const reset = Number(response.headers?.get('X-Guessr-Reset-At'));
  if (
    response.status === 429 &&
    scopes.includes(scope) &&
    reset > Date.now() &&
    reset <= Date.now() + 86460000
  ) {
    update(scope, reset);
    return response;
  }
  if (response.status < 400 || !response.headers) return response;
  const providerCode = response.headers.get('cf-error-code');
  let exhausted = providerCode === '1027';
  if (
    !exhausted &&
    /^(text\/(?:html|plain)|application\/(?:problem\+)?json)/i.test(response.headers.get('Content-Type') ?? '') &&
    Number(response.headers.get('Content-Length') ?? 0) < 65536 &&
    typeof response.clone === 'function'
  ) {
    // The provider code usually appears in the first chunk. Never read an unbounded error page.
    const probe = response.clone().body?.getReader();
    if (probe) {
      const decoder = new TextDecoder();
      let sample = '';
      try {
        while (sample.length < 16384) {
          const { value, done } = await probe.read();
          if (done) break;
          sample += decoder.decode(value.subarray(0, 16384 - sample.length), { stream: true });
          if (/(?:error(?:\s+code)?\s*:?\s*1027\b|class=["']cf-error-code["']>\s*1027\b)/i.test(sample)) {
            exhausted = true;
            break;
          }
        }
        if (!exhausted && sample.trimStart().startsWith('{')) {
          const json = JSON.parse(sample);
          exhausted =
            json.code === 1027 ||
            (Array.isArray(json.errors) && json.errors.some((e: { code?: number } | null) => e?.code === 1027));
        }
      } catch {
        /* Preserve the normal game error. */
      } finally {
        void probe.cancel().catch(() => {});
      }
    }
  }
  if (exhausted) {
    const date = Date.parse(response.headers.get('Date') ?? '') || Date.now();
    update('worker', (Math.floor(date / 86400000) + 1) * 86400000);
  }
  return response;
}
