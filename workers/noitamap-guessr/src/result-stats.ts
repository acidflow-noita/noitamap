import { gameMetrics } from '../../../src/guessr/stream-metrics';
import type { StreamPublishedResult } from '../../../src/guessr/stream-types';
import type { Database } from './index';
import { readStoredResult, STREAM_RESULT_OVERHEAD_BYTES, STREAM_STORAGE_BUDGET_BYTES, type StoredResultBody } from './result-storage';

export async function indexGameStats(db: Database, game: StreamPublishedResult) {
  const { rounds, players } = gameMetrics(game);
  const json = JSON.stringify(players);
  await db.prepare(`INSERT INTO stream_result_stats(result_id,rounds,players)
    SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM stream_results WHERE id=?)
    AND (SELECT used_bytes FROM stream_result_storage WHERE id=1)+?<=?
    ON CONFLICT(result_id) DO NOTHING`)
    .bind(game.id, rounds, json, game.id, new TextEncoder().encode(json).byteLength + STREAM_RESULT_OVERHEAD_BYTES, STREAM_STORAGE_BUDGET_BYTES).run();
}

/** Only called for the extended board. Older compressed games are read in bounded batches. */
export async function prepareGameStats(db: Database, channel: string) {
  const scope = channel ? 'AND s.host_id=(SELECT twitch_id FROM stream_channels WHERE login=?)' : '';
  const values = channel ? [channel] : [];
  const missing = `FROM stream_results s LEFT JOIN stream_result_stats m ON m.result_id=s.id WHERE m.result_id IS NULL ${scope}`;
  const { results } = await db.prepare('SELECT s.id ' + missing + ' ORDER BY s.created_at DESC LIMIT 3').bind(...values).all<{id:string}>();
  for (const { id } of results.slice(0, 2)) {
    const row = await db.prepare('SELECT result_json,result_gzip FROM stream_results WHERE id=?').bind(id).first<StoredResultBody>();
    if (row) await indexGameStats(db, await readStoredResult(row));
  }
  return results.length === 0 || (results.length < 3 && !await db.prepare('SELECT 1 ' + missing + ' LIMIT 1').bind(...values).first());
}
