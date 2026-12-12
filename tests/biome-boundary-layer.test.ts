// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { biomeBoundaries } from '../src/drawing/biome-boundaries';
import { biomePathBounds } from '../src/data_sources/biome-path-bounds';
import { focusCreatureSpawnBiomes, resolveCreatureSpawnBiomes } from '../src/data_sources/creature-spawn-biomes';
import { createBiomeBoundaryLayer } from '../src/data_sources/biome-boundary-layer';

vi.mock('../src/telescope/poi-spatial-index', () => ({
  loadSpritesheetAndAtlas: async () => null, drawSpriteToCanvas: () => null,
}));
vi.mock('../src/data_sources/url', () => ({ clearTargetPoiId() {} }));
vi.mock('../src/extended-info', () => ({ buildExtendedCreatureSectionByName: () => document.createElement('div') }));
vi.mock('../src/popover-util', () => ({ attachWikiLinkPopover() {}, hidePopovers() {}, dismissPopovers() {} }));
vi.mock('../src/game-translations/translator', () => ({
  gameTranslator: {
    translateContent: vi.fn((_type: string, text: string) => text),
    translateBoss: (name: string) => name, translateItem: (name: string) => name,
    translateStructure: (name: string) => name,
  },
}));
vi.mock('../src/i18n', () => ({ default: { on() {}, t: (_key: string, opts: any) => opts?.defaultValue } }));
vi.mock('i18next', () => ({ default: { on() {}, t: (_key: string, opts: any) => opts?.defaultValue } }));

let root: HTMLElement;
beforeEach(() => {
  vi.stubGlobal('OpenSeadragon', {
    Point: class { constructor(public x: number, public y: number) {} },
    Rect: class {
      constructor(public x: number, public y: number, public width: number, public height: number) {}
      union() { return this; }
    },
  });
  root = document.createElement('div');
  root.id = 'osContainer';
  document.body.append(root);
});
afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals(); });

async function open() {
  const api = await import('../src/data_sources/overlays');
  const overlays = api.createOverlays('dynamic-main-branch');
  root.replaceChildren(...overlays.map(overlay => overlay.element));
  return { ...api, overlays };
}

it('keeps hidden geometry out of the DOM and retains the original search and selector inventory', async () => {
  const { getAllOverlays, overlays, showOverlay } = await open();
  expect(getAllOverlays().find(([name]) => name === 'biomeBoundaries')?.[1]).toBe(biomeBoundaries);
  expect(overlays[0].location).toMatchObject({ x: -17920, y: -7168, width: 35840, height: 24576 });
  expect(root.querySelectorAll('.overlay.biomeBoundaries')).toHaveLength(1);
  expect(root.querySelector('.overlay.biomeBoundaries svg')).toBeNull();
  const cards = [...root.querySelectorAll('.osOverlayPOI')];
  expect(cards.length).toBeGreaterThan(0);
  showOverlay('biomeBoundaries', true);
  const svg = root.querySelector('.overlay.biomeBoundaries svg')!;
  expect(svg.getAttribute('viewBox')).toBe('-17920 -7168 35840 24576');
  const expected = biomeBoundaries.map(b => ({ ...b, y: biomePathBounds(b.path)!.y }))
    .sort((a, b) => a.y - b.y);
  const groups = [...svg.querySelectorAll<SVGGElement>('.biome-overlay-path')];
  expect(groups.map(el => el.dataset.biomeName)).toEqual(expected.map(b => b.text));
  groups.forEach((group, index) => {
    const region = expected[index];
    expect(group.dataset.biomeSlug).toBe(region.biomeName?.replace(/^biome_/, '') || undefined);
    // Also exercise the existing main-path console command's descendant selector.
    expect([...group.querySelectorAll('svg path')].map(p => p.getAttribute('d')))
      .toEqual(region.path.split(/(?=M)/).map(d => d.trim()).filter(Boolean));
  });
  showOverlay('biomeBoundaries', false);
  showOverlay('biomeBoundaries', true);
  expect(root.querySelectorAll('.overlay.biomeBoundaries svg')).toHaveLength(1);
  expect(root.querySelector('.overlay.biomeBoundaries svg')).toBe(svg);
  expect([...root.querySelectorAll('.osOverlayPOI')]).toEqual(cards);
});

it('focuses spawn links before the first toggle and clears focus on hide', async () => {
  const { showOverlay } = await open();
  const regions = resolveCreatureSpawnBiomes('Pyramid', 'dynamic-main-branch');
  expect(focusCreatureSpawnBiomes(regions, root)).toBe(true);
  showOverlay('biomeBoundaries', true);
  const matched = root.querySelectorAll<SVGGElement>('.biome-spawn-match');
  expect([...matched].map(el => el.dataset.biomeName).sort()).toEqual([...regions.matched].sort());
  expect(root.querySelectorAll('.biome-spawn-muted').length).toBeGreaterThan(0);
  showOverlay('biomeBoundaries', false);
  expect(root.querySelector('.biome-spawn-match,.biome-spawn-muted')).toBeNull();
});

it('keeps the active map visible across switches without reviving discarded layers', async () => {
  const { ensureBiomeBoundaries, showOverlay } = await open();
  const old = root.querySelector('.overlay.biomeBoundaries')!;
  root.replaceChildren();
  showOverlay('biomeBoundaries', true);
  for (const map of ['regular-main-branch', 'regular-beta', 'dynamic-main-branch']) {
    const next = createBiomeBoundaryLayer(map)!;
    root.replaceChildren(next.element);
    expect(next.element.querySelectorAll('.biome-overlay-path')).toHaveLength(biomeBoundaries.length);
    ensureBiomeBoundaries(root);
    expect(next.element.querySelectorAll('svg')).toHaveLength(1);
  }
  expect(old.querySelector('svg')).toBeNull();
  expect(createBiomeBoundaryLayer('nightmare-dynamic-main-branch')).toBeUndefined();
});

it('retains hover names, movement and dismissal for boundaries materialized by a console filter', async () => {
  const { ensureBiomeBoundaries, showOverlay } = await open();
  ensureBiomeBoundaries(root);
  const mine = root.querySelector<SVGGElement>('[data-biome-name="coalmine"]')!;
  mine.querySelectorAll<SVGPathElement>('svg path').forEach(p => p.style.fillOpacity = '0.75');
  showOverlay('biomeBoundaries', true);
  expect(mine.querySelector('path')!.style.fillOpacity).toBe('0.75');
  mine.dispatchEvent(new MouseEvent('mouseenter'));
  mine.querySelector('path')!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 100, clientY: 160 }));
  const tooltip = document.getElementById('biome-tooltip')!;
  expect(tooltip.textContent).toContain('(coalmine)');
  expect([tooltip.style.display, tooltip.style.left, tooltip.style.top]).toEqual(['block', '120px', '100px']);
  mine.dispatchEvent(new MouseEvent('mouseleave'));
  expect(tooltip.style.display).toBe('none');
  mine.dispatchEvent(new MouseEvent('mouseenter'));
  showOverlay('biomeBoundaries', false);
  expect(tooltip.style.display).toBe('none');
});

it('creates spell areas only when needed and preserves spell selection and reset', async () => {
  const { gameTranslator } = await import('../src/game-translations/translator');
  const { createOverlays, selectSpell, resetBiomeOverlays } = await open();
  resetBiomeOverlays();
  expect(gameTranslator.translateContent).not.toHaveBeenCalledWith('biomes', 'Mines');
  const regular = createOverlays('regular-main-branch');
  const mines = regular.find(area => area.name === 'Mines')!;
  const fitBounds = vi.fn();
  selectSpell({ id: 'TEST', sprite: '', name: 'Spell', isPremadeWandSpell: false, isWandSpell: true,
    spawnProbabilities: { 0: 0.5 } }, { osd: { withSlowAnimation: (fn: () => void) => fn(), viewport: { fitBounds } } });
  expect(fitBounds).toHaveBeenCalledOnce();
  expect(mines.element.classList.contains('show')).toBe(true);
  expect(mines.element.textContent).toBe('50.00%');
  resetBiomeOverlays();
  expect(mines.element.classList.contains('show')).toBe(false);
  expect(mines.element.textContent).toBe('');
});
