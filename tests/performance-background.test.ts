import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import sharp from 'sharp';
import { expect, it } from 'vitest';
import { backgroundFixture, tileDimensions } from '../build_scripts/performance/background-fixture.mjs';

const sources = JSON.parse(readFileSync(resolve(import.meta.dirname, '../src/data/tilesources.json'), 'utf8'));
const capture = sources['dynamic-main-branch'][0];
const source = { width: 36352, height: 73728, tile: 512, overlap: 2, max: 17 };

it('sizes DZI tiles using clipped overlap even on very small levels', () => {
  expect(tileDimensions(source, 17, 0, 0)).toEqual([514, 514]);
  expect(tileDimensions(source, 17, 1, 1)).toEqual([516, 516]);
  expect(tileDimensions(source, 17, 70, 143)).toEqual([514, 514]);
  expect(tileDimensions(source, 16, 35, 71)).toEqual([258, 514]);
  expect(tileDimensions(source, 0, 0, 0)).toEqual([1, 1]);
  expect(tileDimensions({ ...source, width: 513 }, 17, 0, 1)).toEqual([513, 516]);
  for (const [level, x, y] of [[-1, 0, 0], [18, 0, 0], [17, -1, 0], [17, 0, 144], [17, 71, 0], [3, 0, .5]])
    expect(tileDimensions(source, level, x, y)).toBeUndefined();
});

it('serves pre-encoded edges, version hints, and deterministic offline Daily seeds', async () => {
  const image = await sharp({ create: { width: 516, height: 516, channels: 3, background: '#312744' } }).webp().toBuffer();
  const reply = await backgroundFixture(image, true);
  const base = capture.url.replace(/\.dzi$/, '_files/');
  const edge = reply(base + '17/0_0.webp?t=1').body;
  expect(reply(base + 'temples/17/0_0.webp').body).toBe(edge);
  expect(await sharp(edge).metadata()).toMatchObject({ width: 514, height: 514, format: 'webp' });
  expect(reply(base + '17/1_1.webp').body).toBe(image);
  expect(reply(base + '17/9000_0.webp').status).toBe(404);
  const version = new URL(capture.url).origin + '/currentVersion.txt';
  expect(reply(version).body).toBe(capture.versionHint);
  expect(reply('https://daily.invalid/previous.txt').body).toBe('876311');
  expect(reply('https://daily.invalid/currentVersion.txt').body).toBe('876312');
  expect((await backgroundFixture(image))(version).body).toBe('876312');
});
