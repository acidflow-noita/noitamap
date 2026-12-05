/** Each input row is one player's published total for one game. */
export const boardPageSize = 100;
const resetAt = Date.parse('2026-12-05T02:55:00Z');

/** Switch every board at the same instant, including already-warm workers. */
export function leaderboardSince(now: number): number {
  return now >= resetAt ? resetAt : 0;
}
export type BoardRow = {
  name: string;
  games: number;
  averageGame: number;
  averageRound: number;
  rank: number;
  playerId?: string;
  color?: string | null;
  wins?: number | null;
  eligibleGames?: number | null;
  perfectRounds?: number | null;
  beatStreamer?: number | null;
  comparisons?: number;
  streamerTies?: number;
  zeroRate?: number | null;
};
export type BoardPage = { rows: BoardRow[]; more: boolean };

export const boardColumns = {
  rank: 'Rank', name: 'Player', games: 'Games finished', averageGame: 'Average per game', averageRound: 'Average per round',
} as const;
export const statColumns = {
  rank: 'Rank', name: 'Player', wins: 'Wins', perfectRounds: 'Perfect rounds', beatStreamer: 'Beat the streamer', zeroRate: 'Zero-point rounds',
} as const;
export type BoardColumn = keyof typeof boardColumns | keyof typeof statColumns;
export type BoardOrder = { column: BoardColumn; direction: 'asc' | 'desc' };
export function initialDirection(column: BoardColumn): BoardOrder['direction'] {
  return column === 'rank' || column === 'name' || column === 'zeroRate' ? 'asc' : 'desc';
}
export function readBoardOrder(params: URLSearchParams, daily = false): BoardOrder | undefined {
  const key = params.get('sort') ?? 'rank';
  const view = params.get('view') ?? 'scores';
  if (view !== 'scores' && view !== 'stats') return;
  if (!Object.hasOwn(view === 'stats' ? statColumns : boardColumns, key) || daily && (key === 'wins' || key === 'beatStreamer')) return;
  const column = key as BoardColumn;
  const direction = params.get('dir') ?? initialDirection(column);
  if (direction === 'asc' || direction === 'desc') return { column, direction };
}

export function rankedScoresQuery(scoreRows: string, labels: 'daily' | 'twitch' | 'local', order: BoardOrder, stats = false): string {
  const identity = labels === 'daily' ? '' : labels === 'twitch'
    ? ', id AS playerId, COALESCE((SELECT color FROM stream_player_colors WHERE player_id=id), lastColor) AS color'
    : ', id AS playerId, lastColor AS color';
  const achievements = stats ? `,
      SUM(won) AS wins, SUM(eligible) AS eligibleGames,
      CASE WHEN COUNT(perfect)=COUNT(*) THEN SUM(perfect) END AS perfectRounds,
      ROUND(100.0 * SUM(against=1) / COUNT(against),1) AS beatStreamer,
      COUNT(against) AS comparisons, COALESCE(SUM(against=0),0) AS streamerTies,
      CASE WHEN COUNT(zeroes)=COUNT(*) THEN ROUND(100.0*SUM(zeroes)/SUM(rounds),1) END AS zeroRate` : '';
  const statFields = stats ? ',wins,eligibleGames,perfectRounds,beatStreamer,comparisons,streamerTies,zeroRate' : '';
  const sort = order.column === 'name' ? 'name COLLATE NOCASE' : order.column;
  return `WITH scores AS (${scoreRows}), named AS (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY id ORDER BY at DESC, game DESC) AS recent,
      FIRST_VALUE(color) OVER (PARTITION BY id ORDER BY color IS NULL, at DESC, game DESC) AS lastColor
    FROM scores WHERE rounds > 0
  ), averages AS (
    SELECT id, MAX(CASE WHEN recent=1 THEN name END) AS name, MAX(lastColor) AS lastColor,
      COUNT(*) AS games, ROUND(AVG(points),1) AS averageGame, ROUND(1.0*SUM(points)/SUM(rounds),1) AS averageRound${achievements}
    FROM named GROUP BY id
  ) SELECT name, games, averageGame, averageRound, RANK() OVER (ORDER BY averageRound DESC) AS rank ${identity}${statFields}
    FROM averages ORDER BY ${sort} ${order.direction} NULLS LAST, rank ASC, games DESC, name COLLATE NOCASE, id LIMIT ? OFFSET ?`;
}

export function boardPage(rows: BoardRow[]): BoardPage {
  return { rows: rows.slice(0, boardPageSize), more: rows.length > boardPageSize };
}
