import { readFile, readdir } from 'node:fs/promises';
import { expect, it } from 'vitest';

const root = 'public/fonts/inter-4.1';
function coverage(face: string) {
  const points = new Set<number>();
  for (const [_, first, last] of face.matchAll(/U\+([\dA-F]+)(?:-([\dA-F]+))?/g)) {
    for (let point = parseInt(first, 16); point <= parseInt(last || first, 16); point++) points.add(point);
  }
  return points;
}

it('uses the small variable face for translated UI text and preserves the complete regular and italic fallbacks', async () => {
  const [css, subset, regular, locales] = await Promise.all([
    readFile(root + '/inter.css', 'utf8'), readFile(root + '/InterVariable-UI.woff2'),
    readFile(root + '/InterVariable.woff2'), readdir('src/locales', { withFileTypes: true }),
  ]);
  expect(subset.subarray(0, 4).toString()).toBe('wOF2');
  expect(subset.length).toBeLessThan(regular.length / 2);
  const translations = await Promise.all(locales.filter(x => x.isDirectory())
    .map(x => readFile('src/locales/' + x.name + '/translation.json', 'utf8')));
  const labels = new Set('α' + translations.map(text => JSON.stringify(JSON.parse(text))).join(''));
  for (const family of ['Inter', 'InterVariable']) {
    const rules = [...css.matchAll(/@font-face\s*\{([^}]+)\}/g)].map(m => m[1])
      .filter(rule => rule.includes(`font-family: "${family}"`));
    expect(rules).toHaveLength(3);
    for (const rule of rules) expect(rule).toContain('font-weight: 100 900;');
    expect(rules[0]).toMatch(/src:\s*url\("\.\/InterVariable-UI\.woff2"\)[^;]+url\("\.\/InterVariable\.woff2"\)/);
    expect(rules[1]).toContain('url("./InterVariable.woff2")');
    expect(rules[2]).toContain('font-style: italic;');
    expect(rules[2]).toContain('url("./InterVariable-Italic.woff2")');
    const primary = coverage(rules[0]), fallback = coverage(rules[1]);
    expect([...primary].some(code => fallback.has(code))).toBe(false);
    expect(primary.size + fallback.size).toBe(2852); // original Inter 4.1 cmap
    expect(fallback.has('Ω'.codePointAt(0)!)).toBe(true);
    expect([...labels].filter(c => fallback.has(c.codePointAt(0)!))).toEqual([]);
  }
});
