import { env } from 'cloudflare:workers';
import { reset } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import type { StreamGame } from '../../../src/guessr/stream-types';
import type { PlayerReview } from '../src/replay-review';
import {
  connectionFacts, MAX_VISITS, notePin, REVIEW_LIFETIME_MS, storeVisit,
} from '../src/review-evidence';
import { reviewKey, sealEvidence } from '../src/review-crypto';
import { expireReviewEvidence } from '../src/index';
import { installEvidence, openBox, testReviewer, type TestBox } from './review-helpers';

let reviewer: Awaited<ReturnType<typeof testReviewer>>;
beforeAll(async () => { reviewer = await testReviewer(); }, 20000);
beforeEach(async () => {
  await env.DB.prepare('CREATE TABLE stream_results(id TEXT PRIMARY KEY)').run();
  await env.DB.prepare('CREATE TABLE stream_result_removals(id TEXT PRIMARY KEY)').run();
  await installEvidence();
});
afterEach(async () => { await reset(); });
const subject = '200';
const example = () => ({ session: { id: crypto.randomUUID(), createdAt: Date.now(), host: { id:'100' } } }) as StreamGame;
const boxes = async () => (await env.DB.prepare('SELECT * FROM stream_review_evidence ORDER BY slot').all<TestBox>()).results;
const usage = () => env.DB.prepare('SELECT used_bytes FROM stream_review_usage').first<number>('used_bytes');

it('only accepts a dedicated public key and a trusted client IP, never an arbitrary proxy chain', async () => {
  expect(await reviewKey()).toBeUndefined();
  expect(await reviewKey('bad-key')).toBeUndefined();
  expect(await reviewKey('YWJj')).toBeUndefined();
  expect(await reviewKey(reviewer.spki)).toBeTruthy();
  const info = (ip: string) => connectionFacts({
    cf: {country:'CA', asn:64500},
    headers: new Headers({ 'CF-Connecting-IP': ip, 'X-Forwarded-For':'198.51.100.8',
      'User-Agent':'Mozilla/5.0 (Android 15; PrivateModel) Chrome/128 Mobile', Cookie:'secret' }),
  } as Request);
  expect(info('::ffff:192.0.2.1')).toEqual({
    ip: '192.0.2.1', country:'CA', asn:64500, device:'mobile', platform:'Android', browser:'Chromium',
  });
  expect(info('2001:0db8::1').ip).toBe('2001:db8::1');
  for (const ip of ['2a06:98c0:3600::103', 'invalid', '300.0.0.1', '192.0.2.2, 198.51.100.1', ''])
    expect(info(ip).ip).toBeUndefined();
});

it('encrypts visits with fresh keys and rejects tampering or a change of identity, visit, game or expiry', async () => {
  const game = example();
  const facts = {ip:'192.0.2.1',device:'tablet' as const};
  await storeVisit(env.DB, reviewer.publicKey, game, subject, 1, game.session.createdAt + 3500, facts);
  const [box] = await boxes();
  expect(JSON.stringify(box)).not.toMatch(/192\.0\.2\.|tablet|joinedMs/);
  expect(await openBox(reviewer.privateKey, box)).toEqual({...facts,joinedMs:3500});
  const copy = await sealEvidence(reviewer.publicKey, box.game_id, subject, 1, box.expires_at, {...facts,joinedMs:3500});
  expect(copy).not.toBe(box.envelope);
  for (const change of [{game_id:'other'}, {player_id:'500'}, {slot:2}, {expires_at:box.expires_at+1},
    { envelope:box.envelope.slice(0,-8)+'AAAAAAAA' }])
    await expect(openBox(reviewer.privateKey,{...box,...change})).rejects.toThrow();
});

it('limits visits, deduplicates retries and expires from game creation, even after a reconnect', async () => {
  const game = example(), start=game.session.createdAt;
  for(const visit of [1,1,2,3,4,5]) await storeVisit(env.DB,reviewer.publicKey,game,subject,visit,start+1000*visit,{ip:'192.0.2.2'});
  await storeVisit(env.DB,reviewer.publicKey,game,game.session.host.id,1,start,{});
  await storeVisit(env.DB,reviewer.publicKey,{...game,session:{...game.session,mode:'pvp'}},'300',1,start,{});
  expect(await boxes()).toHaveLength(MAX_VISITS);
  expect(await usage()).toBeGreaterThan(0);
  await expireReviewEvidence(env.DB,start+REVIEW_LIFETIME_MS-1);
  expect(await boxes()).toHaveLength(MAX_VISITS);
  await expireReviewEvidence(env.DB,start+REVIEW_LIFETIME_MS);
  expect(await boxes()).toHaveLength(0);
  expect(await usage()).toBe(0);
});

it('purges removed games and rejects late writes or writes above the storage budget', async () => {
  const game=example(), id=game.session.id;
  const save=()=>storeVisit(env.DB,reviewer.publicKey,game,subject,1,Date.now(),{ip:'192.0.2.2'});
  await env.DB.prepare('INSERT INTO stream_results VALUES (?)').bind(id).run();
  await save();
  expect(await boxes()).toHaveLength(1);
  await env.DB.prepare('DELETE FROM stream_results WHERE id=?').bind(id).run();
  expect(await boxes()).toHaveLength(0);
  await save();
  await env.DB.prepare('INSERT INTO stream_result_removals VALUES (?)').bind(id).run();
  await save();
  expect(await boxes()).toHaveLength(0);
  expect(await usage()).toBe(0);
  await env.DB.prepare('UPDATE stream_review_usage SET used_bytes=33554432').run();
  await storeVisit(env.DB,reviewer.publicKey,example(),subject,1,Date.now(),{});
  expect(await boxes()).toHaveLength(0);
});

it('bounds a revision flood, keeps the final cap and excludes the trail from regular replay summaries', () => {
  const review: PlayerReview={audit:{connections:2,pins:{}}};
  for(let i=1;i<=1000;i++) notePin(review,1,i*100,i,4600,i===1000,2);
  expect(review.audit?.pins[1]).toHaveLength(32);
  expect(review.audit?.truncated).toBe(true);
  expect(review.audit?.pins[1].at(-1)).toEqual([100000,1000,4600,1,2]);
});
