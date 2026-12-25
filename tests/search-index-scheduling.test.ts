// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import FlexSearch, { Document as SearchDocument } from "flexsearch";
vi.mock("../src/flexsearch", () => ({ searchOverlays: () => [] }));
vi.mock("../src/data_sources/overlays", () => ({
  resetBiomeOverlays: () => {},
}));
vi.mock("../src/search/unifiedsearchresults", () => ({
  UnifiedSearchResults: class {},
}));
vi.mock("../src/telescope/poi-spatial-index", () => ({
  loadSpritesheetAndAtlas: vi.fn(),
  FIRST_FRAME_SIZE: {},
}));
vi.mock("../src/auth/auth-service", () => ({
  authService: {
    subscribe: vi.fn(),
    getState: () => ({ authenticated: false, isSubscriber: false }),
  },
}));
vi.mock("../src/auth/auth-ui", () => ({
  AuthUI: { showGetProModal: vi.fn() },
}));
import { UnifiedSearch } from "../src/search/unifiedsearch";
import i18next from "../src/i18n";
import { gameTranslator } from "../src/game-translations/translator";
import { POITextIndex } from "../src/search/poi-text-index";
import { primeSearchText } from "../src/search/world-search";
function fixture() {
  vi.stubGlobal("MessageChannel", undefined);
  const indexes: any[] = [];
  vi.spyOn(FlexSearch, "Document").mockImplementation(function (options: any) {
      const index = new SearchDocument(options);
      indexes.push(index);
      vi.spyOn(index, "add");
      return index;
  } as any);
  const input = document.createElement("input"),
    form = document.createElement("form");
  form.append(input);
  document.body.append(form);
  const sink = {
    on: vi.fn(),
    setResults: vi.fn(),
    setNoResults: vi.fn(),
    setIndexingPlaceholder: vi.fn(),
  };
  const search = new (UnifiedSearch as any)({
    currentMap: "dynamic-main-branch",
    form,
    searchInput: input,
    searchResults: sink,
  });
  return { search, sink, input, indexes };
}
const records = (count: number, prefix = "test") =>
  Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${i}`,
    name: "Test wand",
    type: "wand",
    cards: ["LIGHT_BULLET", "BOMB", "BURST_2"],
    always_casts: ["LIGHT"],
    x: i,
    y: i,
    worldX: i,
    worldY: i,
    pw: 0,
  }));
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
beforeAll(async () => {
  await i18next.init({
    lng: "en",
    fallbackLng: "en",
    resources: { en: { translation: {} } },
  });
});
describe("scheduled dynamic search indexing", () => {
  it("keeps search available when a saved dictionary never arrives or arrives after the rebuild", async () => {
    vi.useFakeTimers();
    const messages: any[] = [];
    let receive!: (data: any) => void;
    vi.stubGlobal('indexedDB', {});
    vi.stubGlobal('crypto', { subtle: { digest: async () => new ArrayBuffer(32) } });
    vi.stubGlobal('Worker', class {
      onmessage?: (event: any) => void;
      constructor() { receive = data => this.onmessage?.({ data }); }
      postMessage(data: any) { messages.push(data); }
      terminate() {}
    });
    const { search } = fixture(), pois = records(400);
    primeSearchText("seed", new AbortController().signal);
    search.prepareDynamicPOIs(pois, "seed");
    search.setDynamicPOIs(pois, "seed");
    expect(messages.map(m => m.type)).toEqual(['prepare']);
    await vi.runAllTimersAsync();
    expect(messages.map(m => m.type)).toEqual(['prepare', 'build', 'save']);
    expect(messages[1].table.groups).toHaveLength(411);
    receive({ type: 'prepared', saved: { ...messages[2].receipt, count: 411, buildMs: 2 } });
    await vi.runAllTimersAsync();
    expect(search.getIndexingState()).toBe("indexing");
    receive({ type: 'ready', buildMs: 5 });
    expect(search.getIndexingState()).toBe("ready");
  });

  it("holds a finished index until the matching terrain is committed and reuses its work", async () => {
    vi.useFakeTimers();
    const { search, indexes } = fixture(), pois = records(400);
    search.prepareDynamicPOIs(pois, "seed-a");
    await vi.runAllTimersAsync();
    expect(search.getIndexingState()).toBe("indexing");
    expect(indexes[0].add).toHaveBeenCalledTimes(pois.length + 11); // synthetic orbs
    search.setDynamicPOIs(pois, "seed-a");
    expect(search.getIndexingState()).toBe("ready");
    expect(indexes).toHaveLength(1);
  });

  it("discards an obsolete candidate and waits for a pending replacement", async () => {
    vi.useFakeTimers();
    const { search, indexes } = fixture(), fresh = records(400, "new");
    search.prepareDynamicPOIs(records(400, "old"), "old");
    search.discardPreparedPOIs();
    search.prepareDynamicPOIs(fresh, "new");
    search.setDynamicPOIs(fresh, "new");
    expect(search.getIndexingState()).toBe("indexing");
    await vi.runAllTimersAsync();
    expect(search.getIndexingState()).toBe("ready");
    expect(indexes[0].add).not.toHaveBeenCalled();
    expect(indexes[1].add).toHaveBeenCalledTimes(fresh.length + 11);
  });

  it("yields before large builds and between bounded batches, publishing a complete index atomically", () => {
    vi.useFakeTimers();
    const { search, sink, indexes } = fixture(),
      pois = records(5000);
    search.setDynamicPOIs(pois);
    expect(indexes[0].add).not.toHaveBeenCalled();
    expect(search.getIndexingState()).toBe("indexing");
    search.setIndexingState("ready");
    expect(search.getIndexingState()).toBe("indexing");
    expect(search.dynamicPOIMap.size).toBe(0);
    let responsive = false;
    setTimeout(() => {
      responsive = true;
      expect(search.getIndexingState()).toBe("indexing");
      expect(search.dynamicPOIMap.size).toBe(0);
    }, 0);
    vi.advanceTimersToNextTimer();
    expect(responsive).toBe(true);
    expect(indexes[0].add.mock.calls.length).toBeLessThanOrEqual(128);
    vi.runAllTimers();
    expect(search.getIndexingState()).toBe("ready");
    expect(search.dynamicPOIMap.size).toBe(5011);
    search.triggerSearch("Test wand");
    expect(sink.setResults.mock.lastCall![0].length).toBe(50);
    expect(
      sink.setResults.mock.lastCall![0].every((p: any) =>
        p.id.startsWith("test-"),
      ),
    ).toBe(true);
  });
  it("cancels an older partially built seed without publishing its index after replacement", () => {
    vi.useFakeTimers();
    const { search, indexes } = fixture();
    search.setDynamicPOIs(records(2000, "old"));
    vi.advanceTimersToNextTimer();
    expect(indexes[0].add.mock.calls.length).toBeGreaterThan(0);
    const oldCount = indexes[0].add.mock.calls.length;
    search.setDynamicPOIs(records(12, "replacement"));
    vi.runAllTimers();
    expect(indexes[0].add).toHaveBeenCalledTimes(oldCount);
    expect(search.dynamicPOIMap.has("replacement-11")).toBe(true);
    expect(search.dynamicPOIMap.has("old-0")).toBe(false);
    expect(search.getIndexingState()).toBe("ready");
  });
  it("cancels pending work when the map clears and keeps small inventories immediately searchable", () => {
    vi.useFakeTimers();
    const { search, sink } = fixture();
    search.setDynamicPOIs(records(2000));
    search.setDynamicPOIs([]);
    vi.runAllTimers();
    expect(search.dynamicPOIMap.size).toBe(0);
    expect(search.dynamicPOIs).toEqual([]);
    search.setDynamicPOIs(records(3));
    expect(search.dynamicPOIMap.size).toBe(14);
    search.triggerSearch("Test wand");
    expect(sink.setResults.mock.lastCall![0]).toHaveLength(3);
  });
  it("closes message-task scheduling when the active seed is replaced", () => {
    const { search, indexes } = fixture(),
      tasks: Array<() => void> = [],
      closed = vi.fn();
    vi.stubGlobal(
      "MessageChannel",
      class {
        port1 = { onmessage: null as null | (() => void), close: closed };
        port2 = {
          postMessage: () => tasks.push(() => this.port1.onmessage?.()),
          close: closed,
        };
      },
    );
    search.setDynamicPOIs(records(1000));
    expect(tasks).toHaveLength(1);
    tasks.shift()!();
    const count = indexes[0].add.mock.calls.length;
    expect(count).toBeGreaterThan(0);
    search.setDynamicPOIs([]);
    expect(closed).toHaveBeenCalledTimes(2);
    for (const task of tasks) task();
    expect(indexes[0].add).toHaveBeenCalledTimes(count);
    expect(search.dynamicPOIMap.size).toBe(0);
  });
});

describe("dynamic POI preparation and proximity", () => {
  afterEach(() => history.replaceState({}, "", "/"));

  it("expands repeated spell aliases once per record and refreshes their translations", () => {
    const { search, indexes } = fixture();
    const translate = vi.spyOn(gameTranslator, "translateSpell").mockReturnValue("Lumière");
    const [wand, second] = records(2);
    const repeated = { ...wand, cards: ["LIGHT_BULLET", "BOMB", "LIGHT_BULLET"], always_casts: ["BOMB"] };
    const chest = { ...second, type: "chest", cards: [], always_casts: [],
      items: [{ spell: "LIGHT_BULLET", cards: ["LIGHT_BULLET"] }, { spell: "BOMB", ignore: true }] };
    search.setDynamicPOIs([repeated, chest]);
    // The Regular viewer appends eleven orbs after the two supplied records.
    const labels = indexes[0].add.mock.calls.slice(0, 2).map(([row]: any[]) => row.searchText);
    expect(labels).toHaveLength(2);
    for (const text of labels) {
      expect(text.match(/action_light_bullet/g)).toHaveLength(1);
      expect(text).toContain("Lumière");
    }
    expect(labels[0].match(/action_bomb/g)).toHaveLength(1);
    expect(labels[1]).not.toContain("action_bomb");
    expect(translate).toHaveBeenCalledTimes(2);
    translate.mockReturnValue("Свет");
    search.refreshTranslations();
    const refreshed = indexes[1].add.mock.calls[0][0].searchText;
    expect(refreshed).toContain("Свет");
    expect(refreshed).not.toContain("Lumière");
    expect(repeated.cards).toEqual(["LIGHT_BULLET", "BOMB", "LIGHT_BULLET"]);
  });

  it("reuses only matching creature labels across a build, preserving loot and translations", () => {
    const { search, indexes } = fixture();
    const translated = vi.spyOn(gameTranslator, "translateItem").mockImplementation(k =>
      k === "animal_longleg" ? "Spider" : k);
    const creatures = Array.from({ length: 20 }, (_, i) => ({
      ...records(1)[0], id: String(i), type: "entity", entity: "longleg", name: "Spidey", cards: [], always_casts: [],
    }));
    search.setDynamicPOIs([
      ...creatures,
      { ...creatures[0], id: "name", name: "Other" },
      { ...creatures[0], id: "loot", items: [{ item: "potion", material: "oil" }] },
      { ...creatures[0], id: "wand", isTaikasauva: true },
      { ...creatures[0], id: "magic", cards: ["DESTRUCTION"] },
    ]);
    const rows = indexes[0].add.mock.calls.map(([row]: any[]) => row);
    expect(rows[0].searchText).toContain("Spider");
    expect(rows[19].searchText).toBe(rows[0].searchText);
    expect(translated.mock.calls.filter(([key]) => key === "animal_longleg")).toHaveLength(5);
    expect(rows[20].searchText).toContain("Other");
    expect(rows[21].searchText).toContain("mat_oil");
    expect(rows[22].searchText).toContain("alive wand");
    expect(rows[23].searchText).toContain("DESTRUCTION");
    translated.mockImplementation(k => k === "animal_longleg" ? "Araignée" : k);
    search.refreshTranslations();
    expect(indexes[1].add.mock.calls[0][0].searchText).toContain("Araignée");
  });

  it("includes boss aliases in the worker dictionary at each generated world position", () => {
    vi.useFakeTimers();
    const messages: any[] = [];
    vi.stubGlobal("Worker", class {
      postMessage(msg: any) { messages.push(msg); }
      terminate() {}
    });
    const { search } = fixture();
    const gates = [-1, 0, 1].map(pw => ({
      id: `gate-${pw}`, type: "triangle_boss", name: "Triangle boss", pw,
      worldX: 2831 + pw * 35840, worldY: 11561,
    }));
    const pois = [...records(128), ...gates, ...records(160, "after")];
    search.setDynamicPOIs(pois);
    vi.runAllTimers();
    const index = new POITextIndex(messages.find(m => m.type === "build").table);
    expect(index.search(["door"])).toEqual(Uint32Array.of(128, 129, 130));
    expect(index.search(["door boss", "gate guardian"])).toEqual(Uint32Array.of(128, 129, 130));
    search.setDynamicPOIs([]);
  });

  it("uses worker slots in match order, including ties, filters and the nearest-results cap", () => {
    vi.useFakeTimers();
    const workers: any[] = [];
    class FakeWorker {
      onmessage?: (msg: any) => void;
      terminate = vi.fn();
      messages: any[] = [];
      constructor() { workers.push(this); }
      postMessage(msg: any) { this.messages.push(msg); }
      receive(data: any) { this.onmessage?.({ data }); }
    }
    vi.stubGlobal("Worker", FakeWorker);
    const { search, sink, input, indexes } = fixture();
    const pois = records(800).map((r, i) => ({
      ...r, worldX: (i * 29 % 8) - 4, worldY: (i * 31 % 10) - 5,
      type: i % 5 ? "wand" : "spell",
    }));
    history.replaceState({}, "", "/?x=0&y=0");
    search.prepareDynamicPOIs(pois, "world");
    vi.runAllTimers();
    const worker = workers[0];
    expect(indexes).toHaveLength(0);
    const index = new POITextIndex(worker.messages[0].table);
    worker.receive({ type: "ready" });
    expect(search.getIndexingState()).toBe("indexing");
    search.activeFilters = new Set(["w"]);
    search.setDynamicPOIs(pois, "world");
    expect(search.getIndexingState()).toBe("ready");
    const ids = () => sink.setResults.mock.lastCall![0].map((row: any) => row.id);
    const ordered = (rows: typeof pois) => rows.filter(p => p.type === "wand")
      .sort((a,b) => (a.worldX ** 2 + a.worldY ** 2) - (b.worldX ** 2 + b.worldY ** 2)).map(p => p.id);
    expect(ids()).toEqual(ordered(pois).slice(0, 10));
    input.value = "test";
    search.updateSearchResults();
    const { query, terms } = worker.messages.at(-1);
    const slots = index.search(terms);
    worker.receive({ type: "result", query, slots });
    expect(ids()).toEqual(ordered(Array.from(slots, i => pois[i])).slice(0, 50));
    history.replaceState({}, "", "/");
    search.updateSearchResults();
    expect(ids()).toEqual(Array.from(slots, i => pois[i]).filter(p => p.type === "wand").slice(0, 50).map(p => p.id));
    search.setDynamicPOIs(records(1, "replacement"));
    worker.receive({ type: "result", query, slots });
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(ids()).toEqual(["replacement-0"]);
  });
});

it('shares a worker between fresh seeds and defers saving until the active dictionary is built', async () => {
  vi.useFakeTimers();
  const packets: any[] = [], workers: any[] = [];
  vi.stubGlobal('indexedDB', {});
  const digest = vi.fn(async () => new ArrayBuffer(32));
  vi.stubGlobal('crypto', { subtle: { digest } });
  vi.stubGlobal('Worker', class {
    onmessage?: (event: any) => void;
    constructor() { workers.push(this); }
    postMessage(packet: any) {
      if (packet.type === 'build') expect(digest).not.toHaveBeenCalled();
      packets.push(packet);
    }
    terminate = vi.fn();
  });
  const { search } = fixture(), pois = records(600, 'new');
  search.prepareDynamicPOIs(records(600, 'old'), 'a');
  search.prepareDynamicPOIs(pois, 'b');
  search.setDynamicPOIs(pois, 'b');
  expect(workers).toHaveLength(1);
  expect(digest).not.toHaveBeenCalled();
  await vi.runAllTimersAsync();
  expect(digest).toHaveBeenCalledOnce();
  expect(packets.map(p => [p.type, p.slot, p.world])).toEqual([
    ['close', 0, undefined], ['build', 1, undefined], ['save', 1, 'b'],
  ]);
  workers[0].onmessage({ data: { type: 'ready', slot: 0 } });
  expect(search.getIndexingState()).toBe('indexing');
  workers[0].onmessage({ data: { type: 'ready', slot: 1 } });
  expect(search.getIndexingState()).toBe('ready');
  search.setDynamicPOIs([]);
  expect(workers[0].terminate).toHaveBeenCalledOnce();
});

it('copies compiled label runs in order, including the boundary before synthetic orbs', async () => {
  vi.useFakeTimers();
  const packets: any[] = [];
  vi.stubGlobal('Worker', class {
    postMessage(packet: any) { if (packet.type === 'build') packets.push(packet.table); }
    terminate() {}
  });
  const { search } = fixture();
  const rows = Array.from({ length: 1300 }, (_, i) => ({
    id: 'member-' + i, type: 'entity', entity: i % 2 ? 'sheep' : 'miner', x: i, y: 0,
    worldX: i, worldY: 0, pw: 0,
  }));
  const labels = { sources: rows.map((_, i) => i < 2 ? -1 : i % 2), uniqueRepeats: true };
  search.prepareDynamicPOIs(rows, 'old', labels);
  vi.advanceTimersToNextTimer();
  search.discardPreparedPOIs();
  search.prepareDynamicPOIs(rows, 'new', labels);
  await vi.runAllTimersAsync();
  search.prepareDynamicPOIs(rows, 'reference');
  await vi.runAllTimersAsync();
  expect(packets).toHaveLength(2);
  expect(packets[0].groups).toHaveLength(rows.length + 11);
  expect(packets[0]).toEqual(packets[1]);
  search.discardPreparedPOIs();
});
