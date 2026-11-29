import { twitchColor } from '../../../src/guessr/player-color.ts';
import type { StreamPublishedResult } from '../../../src/guessr/stream-types';
import type { Database } from './index';

export function hasMissingColors(result: StreamPublishedResult): boolean {
  return (
    Array.isArray(result.players) &&
    result.players.some(p => (result.mode === 'pvp' || p.id !== result.host.id) && !twitchColor(p.color))
  );
}

export async function rememberResultColors(db: Database, result: StreamPublishedResult): Promise<void> {
  const colors = result.players.flatMap(p => {
    const value = twitchColor(p.color);
    return value && /^\d{1,30}$/.test(p.id) ? [[p.id, value]] : [];
  });
  const statements = [];
  if (colors.length) {
    statements.push(
      db
        .prepare(
          `INSERT INTO stream_player_colors(player_id,color,seen_at)
      SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),? FROM json_each(?) WHERE true
      ON CONFLICT(player_id) DO UPDATE SET color=excluded.color,seen_at=excluded.seen_at
      WHERE stream_player_colors.seen_at<excluded.seen_at`
        )
        .bind(result.finishedAt, JSON.stringify(colors))
    );
  }
  statements.push(db.prepare('DELETE FROM stream_color_backfill WHERE game_id=?').bind(result.id));
  await db.batch(statements);
}

export async function currentResultColors(db: Database, result: StreamPublishedResult, endpoint?: string): Promise<StreamPublishedResult> {
  const ids = [...new Set([...result.players.map(p => p.id), result.host.id])];
  const saved = db.prepare('SELECT player_id,color FROM stream_player_colors WHERE player_id IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(ids)).all<{ player_id: string; color: string }>().catch(() => ({ results: [] }));
  const [rows, current] = await Promise.all([saved, lookupProfileColors(ids, endpoint)]);
  const palette: CurrentPalette = {};
  for (const row of rows.results) palette[row.player_id] = row.color;
  Object.assign(palette, current);
  let changed = false;
  function update<T extends { id: string; color?: string }>(player: T): T {
    if (!Object.hasOwn(palette, player.id) || (player.color ?? null) === palette[player.id]) return player;
    changed = true;
    const { color, ...identity } = player;
    return (palette[player.id] ? { ...identity, color: palette[player.id] } : identity) as T;
  }
  const host = update(result.host), players = result.players.map(update);
  return changed ? { ...result, host, players } : result;
}

export type CurrentPalette = Record<string, string | null>;

/** The auth Worker owns the Twitch app credentials. It shares its lookup cache with sign-in. */
export async function lookupProfileColors(ids: string[], endpoint: string | undefined, fetcher: typeof fetch = fetch): Promise<CurrentPalette> {
  const colors: CurrentPalette = {};
  if (!endpoint) return colors;
  const sorted = [...new Set(ids.filter(id => /^\d{1,30}$/.test(id)))].sort();
  // Bound concurrent subrequests for the largest supported lobby.
  for (let start = 0; start < sorted.length; start += 500) {
    await Promise.all(Array.from({ length: Math.ceil(Math.min(sorted.length - start, 500) / 100) }, async (_, i) => {
      const batch = sorted.slice(start + i * 100, start + (i + 1) * 100);
      const url = new URL(endpoint); url.searchParams.set('ids', batch.join(','));
      try {
        const response = await fetcher(url.href, { signal: AbortSignal.timeout(3500) });
        if (!response.ok) { await response.body?.cancel(); return; }
        const data = await response.json() as { colors?: CurrentPalette };
        for (const id of batch) {
          const value = data.colors?.[id];
          if (value === null) colors[id] = null;
          else if (twitchColor(value)) colors[id] = twitchColor(value)!;
        }
      } catch { /* Scores and the last verified colors remain available if Twitch is offline. */ }
    }));
  }
  return colors;
}
