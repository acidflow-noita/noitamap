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
  await showScoreBoard(main, 'channel', 'example', vi.fn(), vi.fn());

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
