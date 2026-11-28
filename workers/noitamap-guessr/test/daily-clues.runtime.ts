import { env } from 'cloudflare:workers';
import { evictDurableObject, reset } from 'cloudflare:test';
import { afterEach, expect, it } from 'vitest';
import { handle, type Env } from '../src/index';
import { decodeCluePixels, unpackClueImage } from '../../../src/guessr/private-clue';
import { streamArea, streamAnswer } from '../../../tests/helpers/guessr-stream';
import base from '../migrations/0001_game.sql?raw';
import prepared from '../migrations/0003_daily_image_sets.sql?raw';
import ten from '../migrations/0004_ten_rounds.sql?raw';

afterEach(() => reset());
it('serves only authorized Daily crops, resumes after hibernation and scores a retried guess exactly once', async () => {
  for (const name of ['challenges', 'usage_limits'])
    await env.DB.prepare(base.match(new RegExp('CREATE TABLE ' + name + ' [\\s\\S]*?;'))![0]).run();
  for (const sql of prepared.split('\n').filter((s) => s.startsWith('ALTER TABLE challenges')))
    await env.DB.prepare(sql).run();
  for (const name of ['questions', 'attempts', 'guesses'])
    await env.DB.prepare(
      ten
        .match(new RegExp('CREATE TABLE ' + name + '_ten [\\s\\S]*?;'))![0]
        .replaceAll(/\b(questions|attempts|guesses)_ten\b/g, '$1'),
    ).run();
  for (const trigger of ['accept_guess', 'advance_attempt'])
    await env.DB.prepare(ten.match(new RegExp('CREATE TRIGGER ' + trigger + ' [\\s\\S]*?\\nEND;'))![0]).run();
  const now = Date.now(),
    id = 'private-daily-test',
    subject = 'twitch:clue-player';
  const config = {
    version: 'fixture',
    bounds: streamArea.bounds,
    overview: '',
    map: { tiles: 'https://fixture.invalid/map_files/' },
  };
  await env.DB.prepare(
    'INSERT INTO challenges(id,day,title,opens_at,closes_at,reveal_at,bounds_json,round_seconds,enabled,image_config_json) VALUES(?,?,?,?,?,?,?,?,1,?)',
  )
    .bind(
      'private-daily',
      new Date(now).toISOString().slice(0, 10),
      'Daily',
      now - 1000,
      now + 86400000,
      now + 86400000,
      JSON.stringify(streamArea.bounds),
      90,
      JSON.stringify(config),
    )
    .run();
  const root = 'https://a1b2c3d4.noitaguessr-tiles.pages.dev/images',
    frame = { image: root + '/' + 'a'.repeat(32) + '.webp', x: -256, y: -256, width: 512, height: 512 };
  for (let round = 0; round < 10; round++)
    await env.DB.prepare('INSERT INTO questions VALUES(?,?,?,?,?,?,?,?,?,?)')
      .bind(
        'private-daily',
        round,
        'a'.repeat(32) + '.webp',
        'Hidden',
        'test',
        streamAnswer.x,
        streamAnswer.y,
        1,
        JSON.stringify(streamArea),
        JSON.stringify({ frames: [frame] }),
      )
      .run();
  await env.DB.prepare(
    'INSERT INTO attempts(id,user_id,challenge_id,display_name,started_at,round_started_at) VALUES(?,?,?,?,?,?)',
  )
    .bind(id, subject, 'private-daily', 'Player', now, now)
    .run();
  const ticket = (env as typeof env & { FIXTURE_DAILY_TICKET: string }).FIXTURE_DAILY_TICKET;
  const bindings = { ...env, GAME_SIGNING_SECRET: '' } as Env;
  const initial = await (
    await handle(
      new Request('https://api.test/api/attempts/' + id, { headers: { Authorization: 'Bearer ' + ticket } }),
      bindings,
    )
  ).json<{ clue: unknown }>();
  expect(initial.clue).toEqual({ privateView: { roundId: id + '/0', opening: '' } });
  const upgrade = await handle(
    new Request('https://api.test/api/attempts/' + id + '/socket', {
      headers: { Upgrade: 'websocket', Origin: 'https://dynamic-map.noitamap.com' },
    }),
    bindings,
  );
  expect(upgrade.status).toBe(101);
  const socket = upgrade.webSocket!;
  socket.binaryType = 'arraybuffer';
  socket.accept();
  const exchange = (m: unknown) =>
    new Promise<string | ArrayBuffer>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Missing Daily reply')), 4000);
      socket.addEventListener(
        'message',
        (e) => {
          clearTimeout(timer);
          resolve(e.data as string | ArrayBuffer);
        },
        { once: true },
      );
      socket.send(JSON.stringify(m));
    });
  try {
    const ready = JSON.parse(String(await exchange({ type: 'authorize', ticket })));
    expect(ready).toMatchObject({ type: 'daily-ready', roundId: id + '/0', progress: { widest: 0 } });
    const start = { dx: 0, dy: 0, level: 0 },
      wide = { ...start, level: 1 };
    expect(
      (
        await decodeCluePixels(
          start,
          Uint8Array.from(atob(ready.opening), (c) => c.charCodeAt(0)),
        )
      ).byteLength,
    ).toBe(27 * 12 * 4);
    const denied = JSON.parse(
      String(
        await exchange({
          type: 'clue-view',
          request: crypto.randomUUID(),
          roundId: id + '/1',
          from: start,
          camera: wide,
        }),
      ),
    );
    expect(denied.type).toBe('clue-view-error');
    const received = await exchange({
      type: 'clue-view',
      request: crypto.randomUUID(),
      roundId: id + '/0',
      from: start,
      camera: wide,
    });
    expect(received, typeof received === 'string' ? received : undefined).toBeInstanceOf(ArrayBuffer);
    const pixels = unpackClueImage(received as ArrayBuffer);
    expect(pixels.progress).toMatchObject({ widest: 1, travelSpent: 0 });
    await evictDurableObject(env.DAILY_CLUES.getByName(id), { webSockets: 'hibernate' });
    const submission = {
      type: 'daily-guess',
      body: { requestId: crypto.randomUUID(), round: 0, guess: streamAnswer, maximum: 5000 },
    };
    const saved = JSON.parse(String(await exchange(submission)));
    expect(saved).toMatchObject({ type: 'daily-saved', state: { round: 1, score: 4600 } });
    expect(saved.state.clue).toEqual({ privateView: { roundId: id + '/1', opening: ready.opening } });
    expect(saved.state.results[0].clue.frames).toEqual([frame]);
    expect(JSON.parse(String(await exchange(submission))).state.score).toBe(4600);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM guesses').first('count')).toBe(1);
  } finally {
    socket.close();
  }
});
