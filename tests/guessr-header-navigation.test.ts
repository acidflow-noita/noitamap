// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { compactHeaderNavigation } from '../src/guessr/game-chrome';

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('keeps the original links and keyboard focus when switching header layouts', () => {
  const viewport = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', () => viewport);
  document.body.innerHTML = '<header><div><a href="/">Map</a></div><nav><a href="/guess/leaderboards/">Leaderboards</a><a href="/guess/history/">Match history</a><button>Help</button><button>Updates</button></nav></header>';
  const [back, scores, games] = document.querySelectorAll('a');
  const [help, updates] = document.querySelectorAll('button');
  const identity = back.parentElement!;
  const actions = help.parentElement!;
  const dispose = compactHeaderNavigation(back, help, scores, games);
  const resize = (compact: boolean) => {
    viewport.matches = compact;
    viewport.dispatchEvent(new Event('change'));
  };

  expect(actions.querySelector<HTMLElement>('.guessr-nav')?.hidden).toBe(true);
  expect(updates.parentElement).toBe(actions);
  help.focus();
  resize(true);
  const toggle = actions.querySelector<HTMLButtonElement>('.guessr-nav-toggle')!;
  const menu = document.getElementById(toggle.getAttribute('aria-controls')!)!;
  expect([...menu.children]).toEqual([back, scores, games, help]);
  expect(updates.parentElement).toBe(actions);
  expect(updates.closest('.menu')).toBeNull();
  expect(document.activeElement).toBe(toggle);

  resize(false);
  expect(back.parentElement).toBe(identity);
  expect(scores.nextElementSibling).toBe(games);
  expect(games.nextElementSibling).toBe(help);
  expect(help.nextElementSibling).toBe(updates);
  expect(document.activeElement).toBe(help);
  games.focus();
  resize(true);
  expect(document.activeElement).toBe(toggle);
  expect(games.classList.contains('menu-item')).toBe(true);
  resize(false);
  expect(document.activeElement).toBe(games);
  expect(games.pathname).toBe('/guess/history/');
  expect(games.classList.contains('menu-item')).toBe(false);
  dispose?.();
  resize(true);
  expect(back.parentElement).toBe(identity);
});
