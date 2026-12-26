import { Encoder } from 'flexsearch';

/** A creature, spell or pickup often has thousands of placements with identical
 * translated text. Encode that text once, keeping one slot per occurrence so
 * coordinates, IDs, filters and proximity ranking stay independent. */
export class POITextTable {
  private dictionary = new Map<string, number>();
  private slots = new Map<string, number>();
  private groups: number[] = [];

  add({ id, searchText }: { id: string; searchText: string }) {
    let group = this.dictionary.get(searchText);
    if (group === undefined) {
      group = this.dictionary.size;
      this.dictionary.set(searchText, group);
    }
    this.append(id, group);
  }

  repeat(id: string, source: number, unique = false) {
    const group = this.groups[source];
    // An intervening custom POI may have replaced this document. In that
    // case the caller must resolve the label again.
    if (!(group >= 0)) return false;
    if (unique) this.groups.push(group);
    else this.append(id, group);
    return true;
  }

  /** Only generated links proven unique can skip ID lookups. Copy
   * successive references in one bounded run. A replaced source or a
   * synthetic tail returns control to the ordinary label builder. */
  repeatRun(sources: readonly number[], start: number, end: number) {
    const groups = this.groups;
    const limit = Math.min(end, start + 256);
    let i = start;
    for (; i < limit; ++i) {
      const source = sources[i];
      if (!(source >= 0) || !(groups[source] >= 0)) break;
      groups.push(groups[source]);
    }
    return i;
  }

  private append(id: string, group: number) {
    // FlexSearch updates repeated document IDs. The last occurrence wins.
    const prior = this.slots.get(id);
    if (prior !== undefined) this.groups[prior] = -1;
    this.slots.set(id, this.groups.length);
    this.groups.push(group);
  }

  finish() {
    const texts = Array.from(this.dictionary.keys());
    const groups = Int32Array.from(this.groups);
    this.dictionary.clear();
    this.slots.clear();
    this.groups = [];
    return { texts, groups };
  }
}

export class POITextIndex {
  // FlexSearch's context-free index calls encode with unique terms enabled.
  // The bundled declaration only includes the single-argument overload.
  private encoder: { encode(value: string, unique?: boolean): string[] } = new Encoder();
  private initials = new Map<string, { words: string[]; scores: number[] }>();
  private members: number[][];

  constructor({ texts, groups }: ReturnType<POITextTable['finish']>) {
    for (let group = 0; group < texts.length; ++group) {
      const tokens = this.encoder.encode(texts[group], true);
      for (let i = 0; i < tokens.length; ++i) {
        const word = tokens[i];
        if (!word) continue;
        let head = this.initials.get(word[0]);
        if (!head) this.initials.set(word[0], head = { words: [], scores: [] });
        const level = i === 0 || tokens.length <= 9 ? i : Math.floor(8 / tokens.length * i + 1);
        head.words.push(word);
        head.scores.push(group * 9 + level);
      }
    }
    this.members = texts.map(() => []);
    for (let slot = 0; slot < groups.length; slot++) {
      const group = groups[slot];
      if (group >= 0) this.members[group].push(slot);
    }
  }

  search(terms: string[]): Uint32Array {
    const matches = new Set<number>();
    for (const term of terms) this.match(term, matches);
    return Uint32Array.from(matches);
  }

  /** A seed has thousands of distinct labels but tens of thousands of
   * placements. Match only the first word with this prefix per label.
   * Preserve the nine forward-index score levels without constructing and
   * storing every possible prefix at seed startup. */
  private prefix(word: string) {
    const levels: number[][] = [];
    const head = this.initials.get(word[0]);
    if (!head) return levels;
    let previous = -1;
    for (let i = 0; i < head.words.length; ++i) {
      if (!head.words[i].startsWith(word)) continue;
      const score = head.scores[i], group = Math.floor(score / 9);
      if (group === previous) continue;
      (levels[score % 9] ??= []).push(group);
      previous = group;
    }
    return levels;
  }

  private match(term: string, result: Set<number>) {
    // The single-field forward index visits score buckets in order. For an
    // AND query the last matching word decides which bucket accepts the ID.
    // Expand ties in original POI order *before* the per-term result limit.
    const words = new Set(this.encoder.encode(term).filter(Boolean));
    if (!words.size) return;
    const scores: number[][][] = [];
    for (const word of words) {
      const levels = this.prefix(word);
      if (!levels.length) return;
      scores.push(levels);
    }
    const count = new Uint32Array(this.members.length);
    let remaining = 10000;
    const levels = scores.reduce((max, list) => Math.max(max, list.length), 0);
    for (let level = 0; level < levels; ++level) {
      for (const buckets of scores) {
        const bucket = buckets[level];
        if (!bucket) continue;
        const slots: number[] = [];
        for (const group of bucket) {
          if (++count[group] === words.size) {
            for (const slot of this.members[group]) slots.push(slot);
          }
        }
        slots.sort((a, b) => a - b);
        for (const slot of slots) {
          result.add(slot);
          if (!--remaining) return;
        }
      }
    }
  }
}
