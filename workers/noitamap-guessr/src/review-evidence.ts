import { normalizedAddress } from '../../../src/guessr/network-review';
import { formFactor, type GrantReview, type PlayerReview } from './replay-review';
import type { Database } from './index';
import type { StreamGame, StreamPublishedResult } from '../../../src/guessr/stream-types';
import { sealEvidence } from './review-crypto';
import { MAP_RECORD_CHARS } from '../../../src/guessr/guess-map-replay';

export const REVIEW_LIFETIME_MS = 7 * 86400000;
export const MAX_VISITS = 4;
export const MAX_ROUND_VIEWS = 96;
const MAX_PINS = 32;
// At most 24 batches for a full 1,500-player room. Leave room in
// each SQLite statement for up to ten additional round parameters.
const BATCH = 64;

export interface ConnectionFacts {
  ip?: string;
  country?: string;
  asn?: number;
  device?: ReturnType<typeof formFactor>;
  platform?: 'iOS' | 'Android' | 'Windows' | 'macOS' | 'ChromeOS' | 'Linux';
  browser?: 'Edge' | 'Firefox' | 'Chromium' | 'Safari';
}

/** Only the edge-supplied address and network metadata are considered.
 * These browser families are hints, never an identity or a scoring input. */
export function connectionFacts(request: Request): ConnectionFacts {
  const ua = (request.headers.get('User-Agent') ?? '').slice(0, 512);
  const country = request.cf?.country, asn = request.cf?.asn;
  const platform = /iPhone|iPad|iPod/i.test(ua) ? 'iOS' : /Android/i.test(ua) ? 'Android'
    : /Windows NT/i.test(ua) ? 'Windows' : /Macintosh/i.test(ua) ? 'macOS'
    : /CrOS/i.test(ua) ? 'ChromeOS' : /Linux/i.test(ua) ? 'Linux' : undefined;
  const browser = /Edg(?:A|iOS)?\//i.test(ua) ? 'Edge' : /Firefox\/|FxiOS\//i.test(ua) ? 'Firefox'
    : /Chrom(?:e|ium)\/|CriOS\//i.test(ua) ? 'Chromium' : /Safari\//i.test(ua) ? 'Safari' : undefined;
  return {
    ip: normalizedAddress(request.headers.get('CF-Connecting-IP')) ?? undefined,
    country: typeof country === 'string' && /^[A-Z]{2}$/.test(country) && country !== 'XX' ? country : undefined,
    asn: typeof asn === 'number' && Number.isInteger(asn) && asn > 0 && asn < 0xffffffff ? asn : undefined,
    device: formFactor(request.headers), platform, browser,
  };
}

function insert(db: Database, game: string, player: string, slot: number, expires: number, envelope: string) {
  // The removal tombstone also covers a delayed write racing deletion.
  return db.prepare(`INSERT INTO stream_review_evidence(game_id,player_id,slot,expires_at,envelope)
    SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM stream_result_removals WHERE id=?)
    AND ? > ? ON CONFLICT(game_id,player_id,slot) DO NOTHING`)
    .bind(game, player, slot, expires, envelope, game, expires, Date.now());
}

export async function storeVisit(db: Database, key: CryptoKey, game: StreamGame, player: string,
  visit: number, at: number, facts: ConnectionFacts) {
  const expires = game.session.createdAt + REVIEW_LIFETIME_MS;
  if (game.pvp || game.session.mode === 'pvp' || player === game.session.host.id ||
      !Number.isInteger(visit) || visit < 1 || visit > MAX_VISITS || expires <= Date.now()) return;
  const box = await sealEvidence(key, game.session.id, player, visit, expires, {
    ...facts, joinedMs: Math.max(0, at - game.session.createdAt),
  });
  await insert(db, game.session.id, player, visit, expires, box).run();
}

export function notePin(review: PlayerReview, round: number, elapsedMs: number, revision: number,
  maximum: number, automatic: boolean, visit: number) {
  const pins = review.audit.pins[round] ??= [];
  const event = [elapsedMs, revision, maximum, Number(automatic), visit];
  if (pins.length < MAX_PINS) pins.push(event);
  else { pins[MAX_PINS - 1] = event; review.audit.truncated = true; }
}

/** Slot zero holds only server decisions. Include players who never sent
 * a pin, even when the client failed to send its final replay batch. */
export async function storeRoundEvidence(db: Database, key: CryptoKey, sql: SqlStorage,
  game: StreamGame, reviews: ReadonlyMap<string, PlayerReview>, result: StreamPublishedResult) {
  const expires = game.session.createdAt + REVIEW_LIFETIME_MS;
  if (game.pvp || game.session.mode === 'pvp' || !game.session.clueReplays || game.stage !== 'complete' || expires <= Date.now()) return;
  if (result.id !== game.session.id) return;
  const participants = new Map(result.players.filter(p => p.id !== result.host.id).map(p => [p.id, p]));
  const ids = [...participants.keys()].filter(id => reviews.get(id)?.audit && id !== game.session.host.id);
  const rounds = new Map(game.session.rounds.map((r, i) => [r.id, i + 1]));
  const placeholders = (n: number) => Array(n).fill('?').join(',');
  for (let i = 0; i < ids.length; i += BATCH) {
    const page = ids.slice(i, i + BATCH);
    const grants = new Map<string, Record<number, number[][]>>();
    const coverage = new Map<string, number[][]>();
    const truncated = new Set<string>();
    // Record which client tracks actually arrived. A missing packet and
    // an idle player must not look like the same observation to a reviewer.
    if (rounds.size) {
      for (const r of sql.exec<{ player: string; round: number; frames: number; moves: number; pins: number; partial: number }>(
        `SELECT player,round,frames,length(maps) AS moves,json_array_length(guesses) AS pins,partial FROM clue_replays
         WHERE round IN (${placeholders(rounds.size)}) AND player IN (${placeholders(page.length)})`,
        ...rounds.values(), ...page)) {
        const tracks = coverage.get(r.player) ?? [];
        tracks.push([r.round, r.frames, r.moves / MAP_RECORD_CHARS, r.pins, r.partial]);
        coverage.set(r.player, tracks);
        if (r.partial) truncated.add(r.player);
      }
    }
    if (game.session.privateClues && rounds.size) {
      for (const row of sql.exec<{ player: string; round: string; events: string | null }>(
        `SELECT player,round,json_extract(data,'$.review') AS events FROM clue_grants
         WHERE round IN (${placeholders(rounds.size)}) AND player IN (${placeholders(page.length)})`,
        ...rounds.keys(), ...page)) {
        if (!row.events) continue;
        const number = rounds.get(row.round), grant: GrantReview = JSON.parse(row.events);
        if (!number || !grant.views?.length) continue;
        const player = grants.get(row.player) ?? {};
        player[number] = grant.views;
        if (grant.truncated) truncated.add(row.player);
        grants.set(row.player, player);
      }
    }
    const batch = await Promise.all(page.map(async id => {
      const { connections, pins, truncated: clipped } = reviews.get(id)!.audit;
      const player = participants.get(id)!;
      const outcomes = player.rounds.map(([area, position], i) => {
        const pin = result.positions?.[id]?.[i], answer = result.rounds[i].answer;
        const error = pin ? Math.round(Math.hypot(pin[0] - answer.x, pin[1] - answer.y)) : null;
        return [area + position, error];
      });
      const payload = { login: player.login, participants: participants.size, outcomes,
        connections, pins, views: grants.get(id), tracks: coverage.get(id) ?? [], truncated: clipped || truncated.has(id) };
      const box = await sealEvidence(key, game.session.id, id, 0, expires, payload);
      return insert(db, game.session.id, id, 0, expires, box);
    }));
    await db.batch(batch);
  }
}
