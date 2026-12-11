import { streamHostName, streamPlayerName } from './stream-display-name.ts';
import type { StreamPublishedResult, StreamResult } from './stream-types.ts';

/** Compact per-game input for the leaderboard. A null comparison means either player did not compete. */
export type PlayerMetrics = [id: string, name: string, points: number, eligible: number, won: number,
  perfect: number | null, zeroes: number | null, againstHost: -1 | 0 | 1 | null];

export function gameMetrics(game: StreamPublishedResult | StreamResult) {
  const rounds = game.scheduledRounds ?? game.rounds.length;
  const host = game.players.find(p => p.id === game.host.id);
  const submitted = new Set(game.players.filter(p =>
    p.score > 0 || game.positions?.[p.id]?.some(point => point != null)).map(p => p.id));
  const contested = submitted.size >= 2 && game.players.some(p => p.rank === 1 && p.score > 0);
  const hostName = streamHostName(game.host, host);
  const players = game.players.map((p): PlayerMetrics => {
    const scores = p.rounds?.map(r => Array.isArray(r) ? r[0] + r[1] : r.score);
    const known = p.score === 0 || !!scores && scores.reduce((a, b) => a + b, 0) === p.score;
    const eligible = contested && submitted.has(p.id);
    const againstHost = game.mode !== 'pvp' && host && p.id !== host.id && submitted.has(p.id) && submitted.has(host.id)
      ? p.score > host.score ? 1 : p.score < host.score ? -1 : 0 : null;
    return [p.id, streamPlayerName(p.id === game.host.id ? hostName : p.name, p.login), p.score,
      Number(eligible), Number(eligible && p.rank === 1 && p.score > 0),
      known ? scores?.filter(s => s === 5000).length ?? 0 : null,
      known ? rounds - (scores?.filter(s => s > 0).length ?? 0) : null, againstHost];
  });
  return { rounds, players };
}
