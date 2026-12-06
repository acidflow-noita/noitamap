// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { showScoreBoard } from '../src/guessr/leaderboard';

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
});

it('keeps both leaderboard selectors together above the channel form and sizes ranks alike in both views', async () => {
  const main = document.body.appendChild(document.createElement('main'));
  const fetch = vi.fn(async () => Response.json({ rows: [{ name: 'Player', rank: 147 }], more: false }));
  vi.stubGlobal('fetch', fetch);
  await showScoreBoard(main, 'channel', 'example', vi.fn());

  const toolbar = main.querySelector('.leaderboard-toolbar')!;
  const groups = toolbar.querySelectorAll(':scope > [role="group"]');
  expect(Array.from(groups, group => group.children.length)).toEqual([3, 2]);
  expect(toolbar.nextElementSibling?.tagName).toBe('FORM');
  const rankCells = () => Array.from(main.querySelectorAll('tr > :first-child'), cell => cell.className);
  expect(rankCells()).toEqual(['numeric stream-rank-column', 'numeric stream-rank-column']);

  const stats = groups[1].querySelectorAll('button')[1];
  stats.click();
  await vi.waitFor(() => expect(main.querySelector('tbody tr')).not.toBeNull());
  expect(stats.getAttribute('aria-pressed')).toBe('true');
  expect(rankCells()).toEqual(['numeric stream-rank-column', 'numeric stream-rank-column']);
});

it('loads the direct Daily stats view without credentials or a player ticket', async () => {
  history.replaceState(null, '', '/guess/leaderboards/?view=stats&board=daily');
  vi.stubEnv('VITE_GUESSR_API_URL', 'https://game.test');
  try {
    const main = document.body.appendChild(document.createElement('main'));
    const fetcher = vi.fn(async () => Response.json({ rows: [{ name: 'Explorer', rank: 1 }], more: false }));
    vi.stubGlobal('fetch', fetcher);
    await showScoreBoard(main, 'daily', '', vi.fn());
    expect(main.querySelector('tbody')?.textContent).toContain('Explorer');
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledWith(expect.stringContaining('/api/leaderboard?'), expect.objectContaining({ credentials: 'omit' }));
    const url = new URL(String((fetcher.mock.calls[0] as unknown[])[0]));
    expect(url.searchParams.get('view')).toBe('stats');
    expect(url.searchParams.get('period')).toBe('all');
  } finally { vi.unstubAllEnvs(); }
});
