import { expect, it } from 'vitest';
import { Document } from 'flexsearch';
import { POITextIndex, POITextTable } from '../src/search/poi-text-index';

function fixture(rows: {id: string; searchText: string}[]) {
  const documents = new Document<{ id: number; searchText: string }>({
    document: { id: 'id', index: ['searchText'] }, tokenize: 'forward',
  });
  const table = new POITextTable();
  const ids: string[] = [], slots = new Map<string, number>();
  for (const row of rows) {
    if (!slots.has(row.id)) {
      slots.set(row.id, ids.length);
      ids.push(row.id);
    }
    documents.add({ id: slots.get(row.id)!, searchText: row.searchText });
    table.add(row);
  }
  const packed = table.finish();
  const index = new POITextIndex(packed);
  const query = (...terms: string[]) => {
    const old = new Set<string>();
    for (const term of terms) {
      for (const field of documents.search(term, 10000))
        for (const i of field.result) old.add(ids[Number(i)]);
    }
    const actual = Array.from(index.search(terms), slot => rows[slot].id);
    expect(actual).toEqual([...old]);
    return actual;
  };
  return { query, count: packed.texts.length };
}

it('matches full document ranking across repeated creatures, localization, prefixes, AND and OR', () => {
  const texts = [
    'longleg entity entity longleg Hämis Spidey Hämis Spidey', 'Hämis small Spidey',
    'Hämis Хямис прыгающий', 'spark wand projectile bolt', 'bolt spark',
    '魔法 火焰', 'Orb: Cement item orb Orb Orb', 'mat_water potion_normal flask 水',
    'special spell spark bolt', 'full_heal full health regeneration', '방패 shield', 'gold 大きな宝箱',
  ];
  const { query, count } = fixture(Array.from({ length: 450 }, (_, i) =>
    ({ id: 'poi' + i, searchText: texts[i * 7 % texts.length] })));
  expect(count).toBe(texts.length);
  for (const word of ['hami', 'Hämis', 'Hämis Spi', 'хям', '魔法', '水', '방패', '火', 'full_heal', 'full health', 'bolt spark',
    'spark bolt', 'orb orb', 'mat_water', 'potion_normal', '大きな', 'undefined', ' 🧭 ', '']) query(word);
  expect(query('shield', 'ham', 'Hämis Spidey', 'longleg')).not.toHaveLength(0);
});

it('keeps the 10,000 limit per term, in input order within each score and before OR deduplication', () => {
  const { query } = fixture(Array.from({ length: 10255 }, (_, i) =>
    ({ id: 'm' + i, searchText: i % 3 ? 'stone water' : 'stone rock' })));
  expect(query('stone')).toHaveLength(10000);
  expect(query('stone', 'rock').length).toBeGreaterThan(10000);
});

it('preserves prefix ties, long label ranks, normalization and multiple words at the same score', () => {
  const terms = ['gold', 'golden', 'goldenrod', 'wall', 'wand', 'legendary', 'Hämis', 'hamis',
    'potion', 'healing', 'heilung', 'water', 'spark', 'spell', 'projectile', 'small',
    'spawn', 'shield', 'waterfall', 'stun', 'bolt', '火', '火球', 'Хямис', 'seed_12', 'aa', 'a'];
  const { query } = fixture(Array.from({ length: 540 }, (_, i) => ({
    id: 'entity' + i,
    searchText: Array.from({ length: i % 37 }, (_, j) => terms[(i + j * 7) % terms.length]).join(' '),
  })));
  for (const word of terms) {
    query(word);
    query(word.slice(0, 2), 'häm', 'sp');
  }
  for (const text of ['g go gold', 'golden go', 'sp wa', 'wa sp', 'water water', 'Хямис 火', 'a seed_12']) query(text);
});

it('updates repeated IDs and handles empty inventories', () => {
  expect(fixture([]).query('wand')).toEqual([]);
  const { query } = fixture([{ id: '1', searchText: 'old wand' }, { id: '2', searchText: 'new wand' },
    { id: '1', searchText: 'new wand' }]);
  expect(query('old')).toEqual([]);
  expect(query('new')).toHaveLength(2);
});
