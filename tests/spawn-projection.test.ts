import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { scanAxis, visitTileSites, type SpawnSite, type ScanSite } from '../src/worldgen/spawn-grid';

it.each(['noita-telescope', 'noita-telescope-vm'])('projects every spawn seam phase like %s', async fork => {
  const dir = resolve(import.meta.dirname, '../lib', fork, 'js');
  const path = resolve(dir, 'poi_scanner.js');
  const source = await readFile(path, 'utf8');
  const helpers = (await readFile(resolve(dir, 'constants.js'), 'utf8')).replace(/^export /gm, '') + '\n' +
    (await readFile(resolve(dir, 'utils.js'), 'utf8')).match(/export function getWorld(?:Size|Center)\([\s\S]*?\n\}/g)!
      .map(f => f.replace(/^export /, '')).join('\n');
  function projection(body: string, names: string[]) {
    const math = names.map(name => body.match(new RegExp('function ' + name + '\\([\\s\\S]*?\\n\\}'))![0]).join('\n');
    const scan = body.slice(body.indexOf('function scanSpawnFunctions('));
    const start = scan.indexOf('let detectedSpawns =');
    const end = scan.indexOf('let generatedSpawns =', start);
    if (start < 0 || end <= start) throw Error('Review transformed scanner projection');
    return new Function('tileSpawns', 'ngPlusCount', 'pwIndex', 'pwIndexVertical', 'gameMode',
      [helpers, math, scan.slice(start, end), 'return detectedSpawns;'].join('\n'));
  }
  const original = projection(source, ['getChunkBasesForTileIndexAxis', 'passesSpawnChunkGate']);
  // LCM(10, 512) = 2560. Cover every offset along either axis in both
  // directions while the other coordinate stays off the relevant seam.
  const inputs: SpawnSite[] = [];
  for (let i = -2560; i < 2560; i++) {
    inputs.push({ sourceBiome: 'a', x: i, y: 91, spawnFunctionIndex: 0, openPath: true },
      { sourceBiome: 'b', x: 127, y: i, spawnFunctionIndex: 1 });
  }
  const point = (body: string) => new Function(
    body.match(/function getTileScanPoint\([\s\S]*?\n\}/)![0] + '\nreturn getTileScanPoint;')();
  const oldPoint = point(source), newPoint = (x: number, y: number) => ({ x: scanAxis(x), y: scanAxis(y) });
  for (const { x, y } of inputs) {
    const expected = oldPoint(x, y), actual = newPoint(x, y);
    if (actual.x !== expected.x || actual.y !== expected.y) throw Error(`Changed scan point at ${x},${y}`);
  }
  expect(newPoint(-511.5, 23042.1)).toEqual(oldPoint(-511.5, 23042.1));
  const before = structuredClone(inputs);
  for (const [ng, mode] of [[0, 'normal'], [7, 'normal'], [0, 'nightmare']] as const) {
    for (const [pw, plane] of [[0, 0], [1, 1], [-2, -1], [64, 1], [-512, 0]]) {
      const args = [inputs, ng, pw, plane, mode];
      const expected = original(...args);
      expect(expected.length).toBeGreaterThan(0);
      expect(expected.length).toBeLessThan(inputs.length);
      const actual: ScanSite[] = [];
      visitTileSites(inputs, ng, pw, plane, mode, row => actual.push({ ...row }));
      expect(JSON.stringify(actual) === JSON.stringify(expected)).toBe(true);
    }
  }
  expect(inputs).toEqual(before);
});
