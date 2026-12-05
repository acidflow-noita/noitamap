import { lookupProfileColors } from './result-colors';
import { prepareGameStats } from './result-stats';
import type { Database } from './index';
import { storedHistorySummary } from './history-summary';
import type { StoredResultBody } from './result-storage';
import { boardPage, boardPageSize, leaderboardSince, rankedScoresQuery, readBoardOrder, type BoardPage, type BoardRow } from '../../../src/guessr/scoreboard-query';

const caches = new WeakMap<Database, Map<string, { at: number; data: BoardPage }>>();

export async function scoreBoard(db: Database, url: URL, daily: boolean, now: number, colorEndpoint?: string): Promise<Response> {
  const channel = url.searchParams.get('channel') || '';
  const rawPage = url.searchParams.get('page') ?? '1';
  const order = readBoardOrder(url.searchParams, daily);
  const stats = url.searchParams.get('view') === 'stats';
  if (!order || !/^[1-9]\d{0,5}$/.test(rawPage) || channel && (daily || !/^[a-z0-9_]{1,25}$/.test(channel)))
    return Response.json({ error: 'Invalid leaderboard selection.' }, { status: 400 });
  const offset = (Number(rawPage) - 1) * boardPageSize;
  let cache = caches.get(db);
  if (!cache) { cache = new Map(); caches.set(db, cache); }
  const since = leaderboardSince(now);
  const key = JSON.stringify([since, daily, channel, offset, stats, order.column, order.direction]);
  const cached = cache.get(key);
  const headers = { 'Cache-Control': daily ? 'private, max-age=60' : 'public, max-age=60' };
  if (cached && now - cached.at < 60_000) return Response.json(cached.data, { headers });

  // Use both dates so a delayed publication of an old game cannot restore its score.
  const scope = "WHERE s.created_at>=?1 AND COALESCE(s.result_json->>'$.finishedAt',s.created_at)>=?1"
    + (channel ? ' AND s.host_id=(SELECT twitch_id FROM stream_channels WHERE login=?)' : '');
  const bindings = channel ? [since, channel] : [since];
  if (!daily && stats && !await prepareGameStats(db, scope, bindings))
    return Response.json({ error: 'Preparing leaderboard history.' }, { status: 503, headers: { 'Retry-After': '2' } });
  if (!daily && !stats) {
    // Pre-summary compressed games are rare. Backfill a bounded batch and never present an incomplete average.
    const missing = await db.prepare(`SELECT s.id FROM stream_results s LEFT JOIN stream_result_history h ON h.result_id=s.id
      ${scope} AND s.result_gzip IS NOT NULL AND json_type(s.result_json,'$.summary') IS NULL AND h.result_id IS NULL
      LIMIT 3`).bind(...bindings).all<{ id: string }>();
    for (const { id } of missing.results.slice(0, 2)) {
      const old = await db.prepare('SELECT result_json,result_gzip FROM stream_results WHERE id=?').bind(id).first<StoredResultBody>();
      if (old) await storedHistorySummary(db, id, old, null);
    }
    if (missing.results.length) {
      const unindexed = await db.prepare(`SELECT 1 FROM stream_results s LEFT JOIN stream_result_history h ON h.result_id=s.id
        ${scope} AND s.result_gzip IS NOT NULL AND json_type(s.result_json,'$.summary') IS NULL AND h.result_id IS NULL LIMIT 1`)
        .bind(...bindings).first();
      if (unindexed) return Response.json({ error: 'Preparing leaderboard history.' }, { status: 503, headers: { 'Retry-After': '5' } });
    }
  }
  // One entry per published game and participant. Read only score metadata in the normal path.
  const dailyRoundFields = stats ? `, NULL AS won,NULL AS eligible,NULL AS against,
      (SELECT COUNT(*) FROM guesses g WHERE g.attempt_id=a.id AND g.score=5000) AS perfect,
      a.next_round-(SELECT COUNT(*) FROM guesses g WHERE g.attempt_id=a.id AND g.score>0) AS zeroes` : '';
  const scores = daily ? `SELECT a.user_id id,a.display_name name,a.score points,a.next_round rounds,a.completed_at at,a.id game,NULL AS color${dailyRoundFields}
    FROM attempts a JOIN challenges c ON c.id=a.challenge_id WHERE a.completed_at>=? AND c.enabled=1 AND c.reveal_at<=?` : stats ?
    `SELECT p.value->>0 id,p.value->>1 name,p.value->>2 points,m.rounds,s.created_at at,s.id game,NULL AS color,
      p.value->>3 eligible,p.value->>4 won,p.value->>5 perfect,p.value->>6 zeroes,p.value->>7 against
      FROM stream_results s JOIN stream_result_stats m ON m.result_id=s.id,json_each(m.players) p ${scope}` :
    `SELECT COALESCE(p.value->>'$[0]',p.value->>'$.id') id,COALESCE(p.value->>'$[1]',p.value->>'$.name') name,
      COALESCE(p.value->>'$[3]',p.value->>'$.score') points,
      COALESCE((s.result_json->>'$.summary.maximum')/5000,(h.summary_json->>'$.maximum')/5000,
        s.result_json->>'$.scheduledRounds',json_array_length(s.result_json,'$.rounds')) rounds,s.created_at at,s.id game,p.value->>'$.color' color
      FROM stream_results s LEFT JOIN stream_result_history h ON h.result_id=s.id,
      json_each(COALESCE(s.result_json->>'$.summary.standings',h.summary_json->>'$.standings',s.result_json->>'$.players')) p ${scope}`;
  const { results } = await db.prepare(rankedScoresQuery(scores, daily ? 'daily' : 'twitch', order, stats))
    .bind(...(daily ? [since, now] : bindings), boardPageSize + 1, offset).all<BoardRow>();
  const data = boardPage(results);
  if (!daily && colorEndpoint) {
    const colors = await lookupProfileColors(data.rows.flatMap(row => row.playerId ? [row.playerId] : []), colorEndpoint);
    for (const row of data.rows) if (row.playerId && Object.hasOwn(colors, row.playerId))
      row.color = colors[row.playerId];
  }
  if (cache.size >= 48) cache.delete(cache.keys().next().value!);
  cache.set(key, { at: now, data });
  return Response.json(data, { headers });
}
