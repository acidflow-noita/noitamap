import type { Database, Env } from './index';

import {
  utcStart,
  DAY_MS,
  WORKER_FREE_REQUESTS,
  MINUTE,
  MAX_AGE,
  seatRequests,
  gameRequests,
  disposition,
  type Snapshot,
  type GameAvailability,
} from './capacity-policy';
export { DAY_MS, gameRequests, seatRequests } from './capacity-policy';
export class CapacityError extends Error {
  constructor(
    readonly scope: 'starts' | 'game-size',
    readonly resetAt: number
  ) {
    super(
      scope === 'game-size'
          ? 'There is not enough capacity to start this game today.'
          : 'New games are paused to let active games finish.'
    );
  }
}
async function snapshot(db: Database): Promise<Snapshot | null> {
  return db.prepare('SELECT * FROM guessr_capacity WHERE id=1').first<Snapshot>();
}
export async function gameAvailability(env: Env, now: number): Promise<GameAvailability> {
  if (env.GAME_CAPACITY_GUARD !== 'account') return { state: 'open', retryAt: now + MINUTE };
  let s: Snapshot | null;
  try {
    s = await snapshot(env.DB);
  } catch {
    s = null;
  }
  return disposition(s, now);
}
export function capacityResponse(error: CapacityError, now: number): Response {
  return Response.json(
    { error: error.message, quota: error.scope, resetAt: error.resetAt },
    {
      status: 429,
      headers: {
        'Cache-Control': 'no-store',
        'X-Guessr-Daily-Quota': error.scope,
        'X-Guessr-Reset-At': String(error.resetAt),
        'Retry-After': String(Math.max(1, Math.ceil((error.resetAt - now) / 1000))),
      },
    }
  );
}
/** D1 serializes this INSERT and its accounting trigger. Different isolates cannot both claim the same headroom. */
export async function reserveFinish(
  env: Env,
  game: string,
  seat: string,
  requests: number,
  expires: number,
  now: number
): Promise<void> {
  if (env.GAME_CAPACITY_GUARD !== 'account') return;
  const day = utcStart(now);
  // Admit against measured usage and commitments, atomically. With delayed
  // telemetry, count only still-active holds. Do not spend a forecast as usage.
  const added = await env.DB.prepare(
    `INSERT INTO guessr_finish_holds(game,seat,requests,release_after)
     SELECT ?1,?2,?3,?4 FROM guessr_capacity WHERE id=1
     AND NOT EXISTS (SELECT 1 FROM guessr_finish_holds WHERE game=?1 AND seat='legacy')
     AND (CASE WHEN day_start=?5 THEN used_requests ELSE 0 END) + ?3 +
         (CASE WHEN day_start=?5 AND checked_at BETWEEN ?6 AND ?7 AND measured_through BETWEEN max(?5,?8) AND checked_at
           THEN held_requests ELSE (SELECT coalesce(sum(requests),0) FROM guessr_finish_holds WHERE release_after>?9) END) <= ?10
     ON CONFLICT(game,seat) DO NOTHING RETURNING game`
  ).bind(game, seat, requests, expires, day, now - MAX_AGE, now + 1000, now - 2 * MAX_AGE, now, WORKER_FREE_REQUESTS).first();
  if (added || await env.DB.prepare("SELECT game FROM guessr_finish_holds WHERE game=? AND seat IN (?,'legacy')")
    .bind(game, seat).first()) return;
  const reading = await snapshot(env.DB);
  if (!reading) throw Error('Missing game capacity accounting row.');
  const status = disposition(reading, now);
  if (status.state === 'paused') throw new CapacityError('starts', status.retryAt);
  const dailyRoom = WORKER_FREE_REQUESTS - (reading.day_start === day ? reading.used_requests : 0);
  throw new CapacityError('game-size', dailyRoom < requests ? day + DAY_MS : status.retryAt);
}
/** Released work is kept charged until an account observation covers its final requests. */
export async function releaseFinish(env: Env, game: string, now: number): Promise<void> {
  if (env.GAME_CAPACITY_GUARD === 'account')
    await env.DB.prepare('UPDATE guessr_finish_holds SET release_after=min(release_after,?) WHERE game=?')
      .bind(now, game)
      .run();
}
export async function cancelFinish(env: Env, game: string, seat: string): Promise<void> {
  if (env.GAME_CAPACITY_GUARD === 'account')
    await env.DB.prepare('UPDATE guessr_finish_holds SET release_after=0 WHERE game=? AND seat=?')
      .bind(game, seat)
      .run();
}

/** One update per round, independent of audience size. Hold the credit until a usage sample covers this point. */
export async function noteRoundsLeft(
  env: Env,
  game: string,
  mode: 'stream' | 'pvp' | 'demo',
  left: number,
  now: number
): Promise<void> {
  if (env.GAME_CAPACITY_GUARD !== 'account' || left < 1) return;
  const perSeat = seatRequests(left);
  await env.DB.prepare(
    `INSERT INTO guessr_capacity_progress(game,credit,at)
    SELECT game,max(0,sum(requests) - CASE WHEN ?='stream' THEN count(*)*? WHEN ?='pvp' THEN 2*? ELSE ? END),?
    FROM guessr_finish_holds WHERE game=? GROUP BY game HAVING sum(seat='legacy')=0
    ON CONFLICT(game) DO UPDATE SET credit=max(credit,excluded.credit),at=max(at,excluded.at)`
  )
    .bind(mode, perSeat, mode, perSeat, gameRequests('demo', left), now, game)
    .run();
}
