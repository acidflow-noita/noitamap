// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.resetModules();
});
it('shows the affected service and the local reset time, expires at reset, and ignores ordinary short limits', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-26T23:59:00Z'));
  const { gameFetch } = await import('../src/guessr/quota-state');
  const { createQuotaBanner } = await import('../src/guessr/quota-banner');
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  const bar = createQuotaBanner();
  for (const scope of ['', 'host-games']) {
    fetcher.mockResolvedValueOnce(
      new Response('{}', { status: 429, headers: { 'X-Guessr-Daily-Quota': scope, 'Retry-After': '60' } })
    );
    await gameFetch('http://localhost/api/streams/sessions');
    expect(bar.hidden).toBe(true);
  }
  const reset = Date.parse('2026-11-27T00:00:00Z');
  fetcher.mockResolvedValueOnce(
    new Response('{}', {
      status: 429,
      headers: { 'X-Guessr-Daily-Quota': 'starts', 'X-Guessr-Reset-At': String(reset) },
    })
  );
  await gameFetch('http://localhost/api/streams/sessions');
  expect(bar.hidden).toBe(false);
  expect(bar.textContent).toContain('New games are paused to let active games finish.');
  expect(bar.textContent).toContain('Limits reset in 60 seconds (at ');
  expect(bar.querySelector('time')?.dateTime).toBe('2026-11-27T00:00:00.000Z');
  await vi.advanceTimersByTimeAsync(1000);
  expect(bar.textContent).toContain('59 seconds');
  await vi.advanceTimersByTimeAsync(59001);
  expect(bar.hidden).toBe(true);
});
it('gives a local time before the date for confirmed quota resets', async () => {
  const { quotaTiming } = await import('../src/guessr/messages');
  const now = new Date(2026, 10, 26, 16, 45),
    later = new Date(2026, 10, 26, 19, 0);
  const message = quotaTiming(later.getTime(), now.getTime());
  expect(message).toMatch(/^Limits reset in 2 hours(?:,| and)? 15 minutes \(at 7:00\sPM .+ on Nov 26\)\.$/);
  expect(quotaTiming(new Date(2027, 0, 1).getTime(), new Date(2026, 11, 31, 22).getTime())).toContain(
    'Jan 1, 2027'
  );
});
it('recognizes an explicit Cloudflare daily limit while preserving the original response for its caller', async () => {
  const { currentQuota, gameFetch } = await import('../src/guessr/quota-state');
  const content = '<html>Error 1027</html>';
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(content, { status: 503, headers: { 'Content-Type': 'text/html' } }))
  );
  const response = await gameFetch('http://localhost/api/daily');
  expect(await response.text()).toBe(content);
  expect(currentQuota()).toEqual({ scope: 'worker', resetAt: (Math.floor(Date.now() / 86400000) + 1) * 86400000 });
});

it('reads the closed sign before a new start and lets an existing game submit without hitting the start gate', async () => {
  vi.stubEnv('VITE_GUESSR_AVAILABILITY_URL', 'https://status.test/availability.json');
  vi.stubEnv('VITE_GUESSR_API_URL', 'https://game.test');
  try {
    const now = Date.now(),
      retryAt = (Math.floor(now / 86400000) + 1) * 86400000;
    const fetcher = vi.fn(async (url: RequestInfo | URL) =>
      String(url).includes('status.test')
        ? Response.json({ state: 'paused', confirmed: true, retryAt, validUntil: retryAt })
        : Response.json({ ok: true })
    );
    vi.stubGlobal('fetch', fetcher);
    const { gameFetch, refreshStartAvailability } = await import('../src/guessr/quota-state');
    await refreshStartAvailability();
    expect((await gameFetch('https://game.test/api/streams/sessions', { method: 'POST' })).status).toBe(429);
    expect(fetcher.mock.calls.map(c => String(c[0]))).toEqual(['https://status.test/availability.json']);
    expect((await gameFetch('https://game.test/api/attempts/old/guess', { method: 'POST' })).ok).toBe(true);
    expect(fetcher.mock.calls).toHaveLength(2);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('keeps starts enabled across failed, delayed and legacy checking reports', async () => {
  vi.useFakeTimers();
  vi.stubEnv('VITE_GUESSR_AVAILABILITY_URL', 'https://status.test/availability.json');
  vi.stubEnv('VITE_GUESSR_API_URL', 'https://game.test');
  const now = Date.now();
  sessionStorage.setItem('guessr-daily-limits-v1', JSON.stringify({ checking: now + 30000, starts: now + 3600000 }));
  const statuses = [new Response(null, { status: 503 }), Response.json({ state: 'checking', retryAt: now + 90000, validUntil: now + 90000 }),
    Response.json({ state: 'paused', retryAt: now + 3600000, validUntil: now + 3600000 }),
    Response.json({ state: 'paused', confirmed: true, retryAt: now - 1, validUntil: now - 1 })];
  const fetcher = vi.fn(async (url: RequestInfo | URL) => String(url).includes('status.test') ? statuses.shift()! : Response.json({ ok: true }));
  vi.stubGlobal('fetch', fetcher);
  const { watchStartMenu, gameFetch } = await import('../src/guessr/quota-state');
  const { createQuotaBanner } = await import('../src/guessr/quota-banner');
  const menu = document.createElement('div'), start = document.createElement('button');
  start.dataset.guessrStart = ''; menu.append(start);
  const bar = createQuotaBanner(), stop = watchStartMenu(menu);
  try {
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(i ? 30000 : 0);
      expect(start.disabled).toBe(false);
      expect(bar.hidden).toBe(true);
      expect((await gameFetch('https://game.test/api/games/sessions', { method: 'POST' })).ok).toBe(true);
    }
  } finally { stop(); }
});
