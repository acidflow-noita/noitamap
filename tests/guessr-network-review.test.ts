import { expect, it } from 'vitest';
import { normalizedAddress } from '../src/guessr/network-review';
import { StreamService } from '../src/guessr/stream-server';
import { newStreamGame, streamResult } from '../src/guessr/stream-state';
import { hostSnapshot } from '../src/guessr/host-snapshot';
import { streamSource, streamHost, streamSecret, streamNow, streamAnswer } from './helpers/guessr-stream';

it('normalizes valid addresses and refuses unknowns and proxy addresses', () => {
  expect(normalizedAddress('::ffff:192.0.2.1')).toBe('192.0.2.1');
  for (const address of [null, '', '999.0.2.1', 'unknown', '2a06:98c0:3600::103'])
    expect(normalizedAddress(address)).toBeNull();
});

it('keeps a legacy network match out of the final score and host snapshot', async () => {
  const service = new StreamService(streamSource(), streamSecret), session = await service.start(streamHost, streamNow, 'parallel', 3);
  const game = newStreamGame(session, streamNow), reveal = await service.reveal(session.rounds[0].token, streamHost, streamNow);
  game.reveals = [reveal];
  const guess = { point: streamAnswer, maximum: 5000, messageId: 'one', sentAt: streamNow };
  game.participants.push({ id: '200', login: 'player', name: 'Player', guesses: [guess, null, null] },
    { id: '201', login: 'scout', name: 'Scout', guesses: [null, null, null] });
  const flags = [{ round:1, highScorers:['200'], explorers:['201'], nonSubmitting:['201'] }];
  Object.assign(game, { reviewFlags: flags, reviewSuggested: true });
  game.stage = 'complete'; game.finishedAt = streamNow + 100;
  // A partial concession lets this fixture inspect the public result without inventing more rounds.
  game.pvp = { ready: [], declined: [], concededBy: game.session.host.id };
  const result = streamResult(game); expect(result.players.find(p => p.id === '200')!.score).toBe(5000);
  expect(JSON.stringify([result, hostSnapshot(game)])).not.toMatch(/reviewFlags|reviewSuggested|highScorers|nonSubmitting/);
});

it('keeps the host counter while withholding other pins and future clue pixels', async () => {
  const session = await new StreamService(streamSource(), streamSecret).start(streamHost, streamNow, 'parallel', 3);
  const game = newStreamGame(session, streamNow);
  game.participants.push({ id: '200', name: 'Player', login: 'player', guesses: [{ point: streamAnswer, maximum: 5000, messageId: 'private', sentAt: streamNow }, null, null] });
  const view = hostSnapshot(game);
  expect(view.submittedCounts).toEqual([1, 0, 0]); expect(view.participants[1].guesses).toEqual([null, null, null]);
  expect(view.session.rounds.every(round => !round.clue.frames?.length && !round.token)).toBe(true);
  expect(JSON.stringify(view)).not.toContain('private');
});
