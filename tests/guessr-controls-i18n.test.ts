// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://noitamap.test/guess/?lng=en"}
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import i18next from '../src/i18n';
import { attachClueControls } from '../src/guessr/clue-view';
import { ClueViewport } from '../src/guessr/clue-viewport';
import { Popover } from '../src/bootstrap';
import { initializeGuessrTranslations } from '../src/guessr/i18n';
import { maximumScore, newClueProgress, type ClueProgress } from '../src/guessr/rules';
import { difficultyIndicator, maximumIndicator, updateRoundIndicators } from '../src/guessr/round-status';

let dispose: (() => void) | undefined;
beforeEach(async () => {
  vi.stubGlobal('fetch', vi.fn(() => { throw Error('Unexpected network request'); }));
  await initializeGuessrTranslations();
  await i18next.changeLanguage('en');
  i18next.addResourceBundle('de', 'translation', {}, true, true);
  i18next.addResourceBundle('de', 'guessr', {
    'Zoom out': 'Verkleinern',
    'Zoom in': 'Vergrößern',
    'Free action': 'Kostenlose Aktion',
    'Free': 'Kostenlos',
    'Normal difficulty': 'Normale Schwierigkeit',
    'Up to {{points}} points_one': 'Bis zu {{points}} Punkt',
    'Up to {{points}} points_other': 'Bis zu {{points}} Punkte',
    '{{points}} points_one': '{{points}} Punkt',
    '{{points}} points_other': '{{points}} Punkte',
    'Zoom in to move': 'Zum Bewegen vergrößern',
    'Travel east': 'Nach Osten bewegen',
    'Costs {{points}} points_one': 'Kostet {{points}} Punkt',
    'Costs {{points}} points_other': 'Kostet {{points}} Punkte',
    'Costs {{points}} points if the image loads_one': 'Kostet {{points}} Punkt, wenn das Bild geladen wird',
    'Costs {{points}} points if the image loads_other': 'Kostet {{points}} Punkte, wenn das Bild geladen wird',
    'Retry image': 'Bild erneut laden',
    'Image could not load. No points were charged.': 'Bild nicht geladen. Keine Punkte abgezogen.',
    'The location to identify': 'Gesuchter Ort',
    'Loading clue map…': 'Karte wird geladen…',
    'Paused': 'Pausiert',
    'Zoom and return to start': 'Zoom und Rückkehr zum Start',
    '{{distance}} px east': '{{distance}} px nach Osten',
    '{{position}} from start. Your original starting spot stays the answer.': '{{position}} vom Start. Der Start bleibt die Lösung.',
  }, true, true);
  vi.spyOn(ClueViewport.prototype, 'show').mockImplementation(async (_camera, ready) => {
    await Promise.resolve(); ready?.(); return true;
  });
});
afterEach(async () => {
  dispose?.(); dispose = undefined;
  document.body.replaceChildren();
  await i18next.changeLanguage('en');
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});
async function flush() { for (let i = 0; i < 6; i++) await Promise.resolve(); }
async function fixture(progress: ClueProgress = newClueProgress()) {
  const root = document.createElement('div'); root.className = 'game-grid'; document.body.append(root);
  const clue = document.createElement('div'); root.append(difficultyIndicator(), maximumIndicator(), clue);
  const changed = vi.fn(), onCamera = vi.fn();
  dispose = attachClueControls(clue, { frames: [{ image: '/fixture.webp', x: -864, y: -384, width: 1728, height: 768 }] }, progress, 256, changed, { difficultyTier: 'normal', onCamera });
  await flush();
  const button = (label: string) => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
  return { clue, changed, onCamera, progress, button };
}

it('keeps the south hint out of the pointer path to the north button', async () => {
  const f = await fixture();
  const down = f.button('Travel south'), up = f.button('Travel north');
  const help = Popover.getInstance(down.parentElement!)!;
  await help.show();
  const tip = document.querySelector('.guessr-clue-hint')!;
  expect(tip.classList.contains('pe-none')).toBe(true);
  expect(tip.textContent).toContain('Travel south');
  expect(tip.querySelector('.hotkey-letter')?.textContent).toBe('S');
  up.click();
  await flush();
  expect(f.progress.dy).toBe(-11);
  expect(maximumScore(f.progress)).toBe(4900);
});

it('routes WASD and Q/E through the same costed actions and ignores typing and browser shortcuts', async () => {
  const f = await fixture();
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', code: 'KeyD', cancelable: true })); await flush();
  expect(f.progress.dx).toBe(24); expect(maximumScore(f.progress)).toBe(4900);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', code: 'KeyQ', cancelable: true })); await flush();
  expect(f.progress.level).toBe(1); expect(maximumScore(f.progress)).toBe(4500);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', cancelable: true })); await flush();
  expect(f.progress.level).toBe(0); expect(maximumScore(f.progress)).toBe(4500);
  const before = structuredClone(f.progress), input = document.createElement('input'); document.body.append(input);
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', code: 'KeyD', bubbles: true, cancelable: true }));
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', code: 'KeyD', ctrlKey: true, cancelable: true }));
  const dialog = document.createElement('dialog'); dialog.open = true; document.body.append(dialog);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', cancelable: true })); await flush();
  expect(f.progress).toEqual(before); dialog.remove();
  dispose?.(); dispose = undefined;
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', cancelable: true })); await flush();
  expect(f.progress).toEqual(before);
  expect(f.onCamera.mock.calls.map(([, action]) => action)).toEqual(['view', 'right', 'zoom-out', 'zoom-in']);
  expect(f.onCamera.mock.calls.map(([camera]) => camera)).toEqual([
    { dx: 0, dy: 0, level: 0 }, { dx: 24, dy: 0, level: 0 },
    { dx: 24, dy: 0, level: 1 }, { dx: 24, dy: 0, level: 0 },
  ]);
});

it('changes live labels and formatted costs without replacing icons, moving the camera, or charging points', async () => {
  const f = await fixture({ ...newClueProgress(), level: 5, widest: 5 });
  const out = f.button('Zoom out'), inside = f.button('Zoom in'), east = f.button('Travel east');
  const svg = out.querySelector('svg'), canvas = f.clue.querySelector('canvas');
  const previous = structuredClone(f.progress);
  out.focus();
  await i18next.changeLanguage('de');
  expect(f.progress).toEqual(previous);
  expect(ClueViewport.prototype.show).toHaveBeenCalledTimes(1);
  expect(f.changed).toHaveBeenCalledTimes(1);
  expect(f.clue.querySelector('canvas')).toBe(canvas);
  expect(out.querySelector('svg')).toBe(svg);
  expect(svg?.getAttribute('aria-hidden')).toBe('true');
  expect(document.activeElement).toBe(out);
  expect(out.getAttribute('aria-label')).toBe('Verkleinern');
  expect(document.querySelector('[data-clue-difficulty]')?.textContent).toBe('Normal');
  expect(document.querySelector('[data-clue-difficulty]')?.getAttribute('aria-label')).toBe('Normale Schwierigkeit');
  expect(document.querySelector('[data-clue-maximum]')?.textContent).toBe('Bis zu 2.000 Punkte');
  expect(out.getAttribute('aria-description')).toBe('Verkleinern — Kostet 1.000 Punkte (Q)');
  expect(out.querySelector('.clue-control-cost')?.textContent).toBe('-1.000');
  expect(out.querySelector('.hotkey-letter')?.textContent).toBe('Q');
  expect(out.getAttribute('aria-keyshortcuts')).toBe('Q');
  expect(document.querySelector('[data-bs-toggle="popover"], .popover')).toBeNull();
  expect(canvas?.getAttribute('aria-label')).toBe('Gesuchter Ort');
  expect(f.clue.dataset.loadingLabel).toBe('Karte wird geladen…');
  expect(f.clue.dataset.pausedLabel).toBe('Pausiert');
  expect(document.querySelector('.camera-zoom')?.getAttribute('aria-label')).toBe('Zoom und Rückkehr zum Start');
  out.click(); await flush();
  expect(maximumScore(f.progress)).toBe(1000);
  expect(inside.getAttribute('aria-description')).toBe('Vergrößern — Kostenlose Aktion (E)');
  expect(inside.querySelector('.clue-control-cost')?.textContent).toBe('Kostenlos');
  expect(east.disabled).toBe(true);
  expect(east.getAttribute('aria-description')).toBe('Nach Osten bewegen — Zum Bewegen vergrößern (D)');
  expect(east.querySelector('.clue-control-cost')?.textContent).toBe('—');
  inside.click(); await flush();
  expect(maximumScore(f.progress)).toBe(1000);
});

it('keeps return and backtracking free and translates the position without changing its coordinates', async () => {
  const f = await fixture();
  const east = f.button('Travel east'), west = f.button('Travel west'), start = f.button('Return to start');
  east.click(); await flush();
  expect(f.progress.dx).toBe(24);
  expect(maximumScore(f.progress)).toBe(4900);
  expect(start.getAttribute('aria-description')).toBe('Return to start — Free action (R)');
  expect(start.querySelector('.clue-control-cost')?.textContent).toBe('Free');
  expect(west.getAttribute('aria-description')).toBe('Travel west — Free action (A)');
  expect(west.querySelector('.clue-control-cost')?.textContent).toBe('Free');
  await i18next.changeLanguage('de');
  expect(document.querySelector('.fine-print')!.textContent).toBe('24 px nach Osten vom Start. Der Start bleibt die Lösung.');
  expect(f.progress.dx).toBe(24);
  west.click(); await flush();
  expect(f.progress.dx).toBe(0);
  expect(maximumScore(f.progress)).toBe(4900);
  expect(east.getAttribute('aria-description')).toBe('Nach Osten bewegen — Kostenlose Aktion (D)');
  expect(east.querySelector('.clue-control-cost')?.textContent).toBe('Kostenlos');
});

it.each([{ code: 'KeyR', key: 'к' }, { code: '', key: 'R' }])('recenters the clue with R using $code/$key', async keys => {
  const f = await fixture();
  const reset = f.button('Return to start');
  expect(reset.getAttribute('aria-keyshortcuts')).toBe('R');
  expect(reset.querySelector('.hotkey-letter')?.textContent).toBe('R');
  expect(f.clue.getAttribute('aria-keyshortcuts')?.split(' ')).toContain('R');
  f.button('Zoom out').click(); await flush();
  f.button('Travel east').click(); await flush();
  f.button('Travel south').click(); await flush();
  const before = structuredClone(f.progress);
  const press = (target: EventTarget, modifiers: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { ...keys, bubbles: true, cancelable: true, ...modifiers });
    target.dispatchEvent(event);
    return event;
  };
  const input = document.body.appendChild(document.createElement('input'));
  expect(press(input).defaultPrevented).toBe(false);
  expect(press(document, { ctrlKey: true }).defaultPrevented).toBe(false);
  expect(press(document, { metaKey: true }).defaultPrevented).toBe(false);
  await flush();
  expect(f.progress).toEqual(before);
  expect(press(document).defaultPrevented).toBe(true);
  await flush();
  expect(f.onCamera).toHaveBeenLastCalledWith({ dx: 0, dy: 0, level: before.level }, 'return');
  expect(maximumScore(f.progress)).toBe(maximumScore(before));
  expect(reset.disabled).toBe(true);
  press(document); await flush();
  expect(f.onCamera.mock.calls.filter(([, action]) => action === 'return')).toHaveLength(1);
});

it('shows the remaining maximum before a guess and updates it only after successful exploration', async () => {
  const f = await fixture(), budget = document.querySelector('[data-clue-maximum]')!;
  expect(document.querySelector('[data-clue-difficulty]')?.textContent).toBe('Normal');
  expect(budget.textContent).toBe('Up to 5,000 points');
  const text = budget.firstChild;
  updateRoundIndicators(document, f.progress, 'normal');
  expect(budget.firstChild).toBe(text);
  f.button('Travel east').click(); await flush(); expect(budget.textContent).toBe('Up to 4,900 points');
  f.button('Travel west').click(); await flush(); expect(budget.textContent).toBe('Up to 4,900 points');
  f.button('Zoom out').click(); await flush(); expect(budget.textContent).toBe('Up to 4,500 points');
  vi.mocked(ClueViewport.prototype.show).mockRejectedValueOnce(Error('Image failure'));
  f.button('Zoom out').click(); await flush(); expect(budget.textContent).toBe('Up to 4,500 points');
  expect(document.querySelector('.clue-control')?.classList.contains('theme-primary')).toBe(false);
  expect(document.querySelector('.clue-control')?.classList.contains('theme-secondary')).toBe(true);
});

it('uses singular remaining point costs and keeps the retry action alive when the error language changes', async () => {
  const f = await fixture({ ...newClueProgress(), widest: 6, travelSpent: 999 });
  const east = f.button('Travel east');
  await i18next.changeLanguage('de');
  expect(east.getAttribute('aria-description')).toBe('Nach Osten bewegen — Kostet 1 Punkt (D)');
  expect(east.querySelector('.clue-control-cost')?.textContent).toBe('-1');
  vi.mocked(ClueViewport.prototype.show).mockRejectedValueOnce(Error('Image failure'));
  east.click(); await flush();
  expect(f.progress.dx).toBe(0);
  expect(maximumScore(f.progress)).toBe(1);
  expect(f.onCamera).toHaveBeenCalledTimes(1);
  const error = document.querySelector('.error')!, retry = error.querySelector<HTMLButtonElement>('button')!;
  expect(error.textContent).toContain('Keine Punkte abgezogen.');
  expect(retry.getAttribute('aria-description')).toBe('Bild erneut laden — Kostet 1 Punkt, wenn das Bild geladen wird');
  await i18next.changeLanguage('en');
  expect(error.querySelector('button')).toBe(retry);
  expect(error.textContent).toContain('Image could not load. No points were charged.');
  expect(retry.firstElementChild?.textContent).toBe('Retry image');
  expect(retry.querySelector('.clue-control-cost')?.textContent).toBe('-1');
  retry.click(); await flush();
  expect(f.progress.dx).toBe(24);
  expect(f.onCamera).toHaveBeenLastCalledWith({ dx: 24, dy: 0, level: 0 }, 'right');
  expect(maximumScore(f.progress)).toBe(0);
  expect(error.children).toHaveLength(0);
});

it('updates visible costs through zoom levels, return trips, and the edge of the available map', async () => {
  const f = await fixture(), out = f.button('Zoom out'), inside = f.button('Zoom in');
  const cost = (button: HTMLButtonElement) => button.querySelector('.clue-control-cost')!.textContent;
  for (const expected of [400, 500, 600, 700, 800, 1000]) {
    expect(cost(out)).toBe(`-${expected.toLocaleString('en-US')}`);
    const before = maximumScore(f.progress);
    out.click(); await flush();
    expect(before - maximumScore(f.progress)).toBe(expected);
    expect(cost(inside)).toBe('Free');
  }
  expect(out.disabled).toBe(true); expect(cost(out)).toBe('—');
  for (let i = 0; i < 6; i++) { inside.click(); await flush(); }
  expect(cost(out)).toBe('Free');
  const east = f.button('Travel east'), start = f.button('Return to start');
  let steps = 0;
  while (!east.disabled && steps++ < 50) { east.click(); await flush(); }
  expect(east.disabled).toBe(true); expect(cost(east)).toBe('—');
  expect(cost(start)).toBe('Free');
  start.click(); await flush();
  expect(f.progress.dx).toBe(0); expect(cost(start)).toBe('—');
  expect(cost(east)).toBe('Free');
});
