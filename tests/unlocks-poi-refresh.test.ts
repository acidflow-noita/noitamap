// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import {
  createSourceFile, isCallExpression, isExpressionStatement,
  isIdentifier, isVariableStatement, type Node, ScriptTarget, transpileModule,
} from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GenerationResult } from '../src/telescope/telescope-adapter';
import { getUnlocksFromURL } from '../src/unlocks';
import { createModNavigation } from '../src/mod-navigation';
import { updateURLWithUnlocks } from '../src/data_sources/url';

const { generate, isDaily } = vi.hoisted(() => ({ generate: vi.fn(), isDaily: vi.fn(() => false) }));
vi.mock('../src/telescope/telescope-adapter', () => ({ generateDynamicMap: generate }));
vi.mock('../src/dynamic-map', () => ({ getCurrentIsDaily: isDaily }));
vi.mock('../src/light-mode', () => ({ isLightMode: () => false }));

// Execute the app's real refresh wiring with the real unlock cache/listeners,
// without starting the map UI or generating terrain.
const source = createSourceFile('main.ts', readFileSync('src/main.ts', 'utf8'), ScriptTarget.Latest);
const wiring: string[] = [];
function collect(statement: Node) {
  const refresh = isVariableStatement(statement) && statement.declarationList.declarations.some(declaration =>
    isIdentifier(declaration.name) && ['refreshActiveVariant', 'refreshSuns', 'renderModMap'].includes(declaration.name.text));
  const listener = isExpressionStatement(statement) && isCallExpression(statement.expression)
    && isIdentifier(statement.expression.expression)
    && ['onActiveDescriptorChange', 'onAltReady'].includes(statement.expression.expression.text);
  if (refresh || listener) wiring.push(statement.getText(source));
  else statement.forEachChild(collect);
}
collect(source);
expect(wiring).toHaveLength(5);
const refreshJS = transpileModule(wiring.join('\n'),
  { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;

function result(seed = 92): GenerationResult {
  return { seed, poisByPW: { '0,0': [{ type: 'wand', x: 10, y: 20 }] } } as unknown as GenerationResult;
}

async function fixture(unlockParam = '') {
  history.replaceState({}, '', `/?m=dy&se=92${unlockParam}`);
  const variants = await import('../src/unlocks-toggle');
  variants.getActiveDescriptor(); // read the initial URL and persisted view
  let seed: number | null = 92;
  const primary = result();
  const rebuildAltLayers = vi.fn();
  const setSunUnlocks = vi.fn(() => true);
  const unifiedSearch = {
    getIndexingState: vi.fn(() => 'ready'), forceRefresh: vi.fn(),
    setIndexingState: vi.fn(), setDynamicPOIs: vi.fn(), updateSearchResults: vi.fn(),
  };
  const runDynamicMapFromURL = vi.fn(async () => primary);
  const dependencies = {
    dynamicOpts: {}, runDynamicMapFromURL, dynamicRequestPending: false, poiContextReady: true, getCompletedDynamicSeed: () => seed,
    ...variants, getCurrentDynamicSeed: () => seed, getCurrentIsDaily: () => false,
    getLastGenerationResult: () => primary, getUnlocksFromURL, setSunUnlocks,
    getAllPOIsFlat: (value: GenerationResult) => Object.values(value.poisByPW).flat(),
    buildPOIName: () => 'Wand', isSkipCreatures: () => false,
    app: { osd: {} }, rebuildAltLayers, unifiedSearch,
  };
  const { refreshSuns, renderModMap } = new Function(...Object.keys(dependencies), `
    let _allDynamicPOIs = [], _currentDynamicPOIs = [];
    ${refreshJS}
    return { refreshSuns, renderModMap };
  `)(...Object.values(dependencies));
  const mod = createModNavigation({
    href: () => location.href, getMap: () => 'dynamic-main-branch',
    replaceURL: url => history.replaceState({}, '', url), setMap: vi.fn(),
    goto: vi.fn(), updateSeed: vi.fn(), closeCard: vi.fn(), resetUnlocks: variants.resetUnlocksForNavigation,
    currentUnlockView: variants.getActiveDescriptor, refreshSuns, renderDynamic: renderModMap, failed: vi.fn(),
  });
  return { ...variants, mod, refreshSuns, runDynamicMapFromURL, primary, rebuildAltLayers, setSunUnlocks, unifiedSearch, setSeed: (value: number | null) => { seed = value; } };
}

describe('POI refresh after background unlock generation', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    generate.mockImplementation(async ({ seed }) => result(seed));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('keeps Daily terrain fixed while reading both altar flags from a companion link', async () => {
    isDaily.mockReturnValue(true);
    const { getActiveDescriptor, getActiveSunUnlocks } = await import('../src/unlocks-toggle');
    for (const [mask, expected] of [['0', []], ['1', ['sun']], ['2', ['dark_sun']], ['3', ['sun', 'dark_sun']]] as const) {
      history.replaceState({}, '', `/?m=dy&ds=1&u=AQAAAAA&sun=${mask}`);
      expect(getActiveDescriptor()).toBe('all');
      expect(getActiveSunUnlocks()).toEqual(expected);
    }
    history.replaceState({}, '', '/?m=dy&ds=1');
    expect(getActiveSunUnlocks()).toEqual(['sun', 'dark_sun']);
  });

  it.each([
    ['all', '', 1], ['none', '&u=none', 1], ['mod', '&u=AQAAAAA', 2],
  ] as const)('keeps the visible %s markers when unused variants finish', async (_primary, param, generations) => {
    const f = await fixture(param);
    const cardReady = vi.fn();
    f.onAltReady(cardReady);
    await f.prewarmAlt(92, false);
    expect(generate).toHaveBeenCalledTimes(generations);
    expect(cardReady).toHaveBeenCalledTimes(generations); // tooltips still receive readiness
    expect(f.rebuildAltLayers).not.toHaveBeenCalled();
    expect(f.unifiedSearch.setDynamicPOIs).not.toHaveBeenCalled();
  });

  it('generates only an explicit selection, including on a restored view', async () => {
    const f = await fixture('&u=AQAAAAA');
    await f.prewarmAlt(92, false, false);
    expect(generate).not.toHaveBeenCalled();
    f.setActiveDescriptor('none');
    await Promise.all([f.prewarmAlt(92, false, false), f.requestVariant('none')]);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(f.isVariantReady('none')).toBe(true);
    expect(f.isVariantReady('all')).toBe(false);
    await f.prewarmAlt(93, false, false);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(f.isVariantReady('none', 93)).toBe(true);
  });

  it('applies a selected pending variant once, ignoring the other variant finishing later', async () => {
    const f = await fixture('&u=AQAAAAA');
    f.setActiveDescriptor('all');
    expect(f.setSunUnlocks).toHaveBeenLastCalledWith(['sun', 'dark_sun']); // immediate, before alternate generation
    expect(f.unifiedSearch.setIndexingState).toHaveBeenLastCalledWith('indexing');
    expect(f.rebuildAltLayers).not.toHaveBeenCalled();
    await f.prewarmAlt(92, false); // completes all, then none
    expect(generate).toHaveBeenCalledTimes(2);
    expect(f.rebuildAltLayers).toHaveBeenCalledExactlyOnceWith(
      expect.anything(), f.getAltResult('all', 92), null, false);
    expect(f.unifiedSearch.setIndexingState).toHaveBeenLastCalledWith('ready');
  });

  it.each(['all', 'none'] as const)('returns from %s to the mod view before reusing the index', async alternate => {
    const f = await fixture('&u=AQAAAAA&sun=1');
    await f.prewarmAlt(92, false);
    f.setActiveDescriptor(alternate);
    expect(f.getActiveDescriptor()).toBe(alternate);
    f.rebuildAltLayers.mockClear();
    f.unifiedSearch.getIndexingState.mockReturnValue('indexing');
    const target = new URL('/?m=dy&src=mod&se=92&u=AQAAAAA&sun=2', location.href);
    expect(f.mod.accept(target.href)).toBe(true);
    expect(f.getActiveDescriptor()).toBe('mod');
    expect(f.setSunUnlocks).toHaveBeenLastCalledWith(['dark_sun'], 92);
    expect(f.rebuildAltLayers).toHaveBeenCalledExactlyOnceWith(expect.anything(), f.primary, getUnlocksFromURL(), false);
    expect(f.unifiedSearch.forceRefresh).not.toHaveBeenCalled();
    expect(f.runDynamicMapFromURL).not.toHaveBeenCalled();
  });

  it.each(['all', 'none'] as const)('restores the primary markers after a tooltip wrote u=%s', async alternate => {
    const f = await fixture('&u=AQAAAAA&sun=1');
    await f.prewarmAlt(92, false);
    updateURLWithUnlocks(alternate);
    f.setActiveDescriptor(alternate);
    expect(f.getActiveDescriptor()).toBe(alternate);
    f.rebuildAltLayers.mockClear();
    f.unifiedSearch.setDynamicPOIs.mockClear();
    const target = new URL('/?m=dy&src=mod&se=92&u=AQAAAAA&sun=2', location.href);
    expect(f.mod.accept(target.href)).toBe(true);
    await Promise.resolve();
    expect(f.runDynamicMapFromURL).toHaveBeenCalledOnce();
    expect(f.getActiveDescriptor()).toBe('mod');
    expect(f.setSunUnlocks).toHaveBeenLastCalledWith(['dark_sun'], 92);
    expect(f.rebuildAltLayers).toHaveBeenCalledExactlyOnceWith(expect.anything(), f.primary, getUnlocksFromURL(), false);
    expect(f.unifiedSearch.setDynamicPOIs).not.toHaveBeenCalled();
    f.rebuildAltLayers.mockClear();
    updateURLWithUnlocks(alternate);
    f.setActiveDescriptor(alternate);
    f.rebuildAltLayers.mockClear();
    f.runDynamicMapFromURL.mockResolvedValueOnce(result(92));
    expect(f.mod.accept(target.href)).toBe(true);
    await Promise.resolve();
    expect(f.rebuildAltLayers).not.toHaveBeenCalled();
  });

  it('reuses a ready primary view only while its seed and portal overlay are current', async () => {
    const f = await fixture('&u=AQAAAAA&sun=0');
    expect(f.refreshSuns(42, 'mod')).toBe(false);
    f.unifiedSearch.getIndexingState.mockReturnValueOnce('indexing');
    expect(f.refreshSuns(92, 'mod')).toBe(false);
    f.setSunUnlocks.mockReturnValueOnce(false);
    expect(f.refreshSuns(92, 'mod')).toBe(false);
    expect(f.refreshSuns(92, 'mod')).toBe(true);
    expect(f.unifiedSearch.forceRefresh).toHaveBeenCalledOnce();
    expect(f.rebuildAltLayers).not.toHaveBeenCalled();
  });

  it('resets to the new mod Sun flags even when spell unlocks did not change', async () => {
    const f = await fixture('&u=AQAAAAA&sun=1');
    f.setActiveDescriptor('none');
    expect(f.setSunUnlocks).toHaveBeenLastCalledWith([]);
    history.replaceState({}, '', '/?m=dy&se=92&u=AQAAAAA&sun=2');
    f.resetUnlocksForNavigation();
    expect(f.getActiveDescriptor()).toBe('mod');
    expect(f.getActiveSunUnlocks()).toEqual(['dark_sun']);
  });

  it('still switches markers for explicit changes to a cached variant and back to primary', async () => {
    const f = await fixture();
    await f.prewarmAlt(92, false);
    f.rebuildAltLayers.mockClear();
    f.setActiveDescriptor('none');
    expect(f.rebuildAltLayers).toHaveBeenLastCalledWith(expect.anything(), f.getAltResult('none', 92), [], false);
    f.setActiveDescriptor('all');
    expect(f.rebuildAltLayers).toHaveBeenLastCalledWith(expect.anything(), f.primary, null, false);
    expect(f.rebuildAltLayers).toHaveBeenCalledTimes(2);
  });

  it('does not refresh a new seed when an older seed finishes the same selected variant', async () => {
    const f = await fixture();
    let complete!: (value: GenerationResult) => void;
    generate.mockReturnValueOnce(new Promise<GenerationResult>(resolve => { complete = resolve; }));
    f.setActiveDescriptor('none');
    const old = f.prewarmAlt(92, false);
    await Promise.resolve(); // Let the old request enter the generator.
    f.resetAltCache();
    f.setSeed(93);
    await f.prewarmAlt(93, false);
    expect(f.rebuildAltLayers).toHaveBeenCalledOnce();
    f.rebuildAltLayers.mockClear();
    complete(result(92));
    await old;
    expect(f.rebuildAltLayers).not.toHaveBeenCalled();
  });

  it('retains the primary calendar for toggles and retires the old variant on a seasonal refresh', async () => {
    const f = await fixture();
    const day = { year: 2026, month: 12, day: 25, hour: 23, minute: 59, second: 59 };
    f.beginAltSeed(92, 'normal', 0, day);
    await f.prewarmAlt(92, false);
    expect(generate.mock.calls[0][0].calendar).toEqual(day);
    const first = f.getAltResult('none', 92);
    expect(first).not.toBeNull();
    f.beginAltSeed(92, 'normal', 0, { ...day, day: 26 });
    expect(f.getAltResult('none', 92)).toBe(first);
    f.beginAltSeed(92, 'normal', 0, { ...day, day: 27 });
    expect(f.getAltResult('none', 92)).toBeNull();
    await f.requestVariant('none');
    expect(generate.mock.calls.at(-1)![0].calendar.day).toBe(27);
  });

  it('cancels old prewarming before dispatch and stops its remaining descriptors', async () => {
    const f = await fixture('&u=AQAAAAA');
    const old = f.prewarmAlt(92, false);
    f.beginAltSeed(93);
    await old;
    expect(generate).not.toHaveBeenCalled();
  });

  it('resets primary and alternate data when a fresh mod payload replaces the same seed in place', async () => {
    const f = await fixture();
    await f.prewarmAlt(92, false);
    expect(f.primaryDescriptor()).toBe('all');
    expect(f.getAltResult('none', 92)).not.toBeNull();
    history.replaceState({}, '', '/?m=dy&se=92&u=AQAAAAA&p=1.AA');
    f.resetUnlocksForNavigation();
    expect(f.primaryDescriptor()).toBe('mod');
    expect(f.getAltResult('none', 92)).toBeNull();
    expect(f.getActiveDescriptor()).toBe('mod');
    await f.prewarmAlt(92, false);
    expect(f.getAltResult('all', 92)).not.toBeNull();
  });

  it('aborts an active old seed and ignores its late results and notifications', async () => {
    const f = await fixture('&u=AQAAAAA');
    let complete!: (value: GenerationResult) => void;
    generate.mockReturnValueOnce(new Promise<GenerationResult>(resolve => { complete = resolve; }));
    const ready = vi.fn(); f.onAltReady(ready, true);
    const old = f.prewarmAlt(92, false);
    await Promise.resolve();
    const signal: AbortSignal = generate.mock.calls[0][0].signal;
    expect(signal.aborted).toBe(false);
    f.beginAltSeed(93);
    expect(signal.aborted).toBe(true);
    complete(result(92)); // Models an already-running worker finishing late.
    await old;
    expect(generate).toHaveBeenCalledTimes(1); // No second descriptor for 92.
    expect(f.getAltResult('all', 92)).toBeNull();
    expect(ready).not.toHaveBeenCalled();
  });

  it('coalesces explicit demand and protects a replacement same-key request from old cleanup', async () => {
    const f = await fixture();
    const completions: Array<(value: GenerationResult) => void> = [];
    generate.mockImplementation(() => new Promise<GenerationResult>(resolve => { completions.push(resolve); }));
    const old = f.prewarmAlt(92, false);
    await Promise.resolve();
    f.resetAltCache(); f.beginAltSeed(92);
    let finished = false;
    const replacement = f.requestVariant('none').then(() => { finished = true; });
    await Promise.resolve();
    completions[0](result()); await old;
    const joined = f.requestVariant('none');
    await Promise.resolve();
    expect(finished).toBe(false);
    expect(generate).toHaveBeenCalledTimes(2);
    completions[1](result()); await Promise.all([replacement, joined]);
    expect(f.isVariantReady('none', 92)).toBe(true);
    f.beginAltSeed(92);
    await f.prewarmAlt(92, false);
    expect(generate).toHaveBeenCalledTimes(2); // Same-seed cache stays warm.
    f.beginAltSeed(93);
    expect(f.getAltResult('none', 92)).toBeNull();
  });
});
