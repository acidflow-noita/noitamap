/** Each input row is one player's published total for one game. */
export const boardPageSize = 100;
export type BoardRow = {
  name: string;
  games: number;
  averageGame: number;
  averageRound: number;
  rank: number;
  playerId?: string;
  color?: string;
};
export type BoardPage = { rows: BoardRow[]; more: boolean };

export const boardColumns = {
  rank: 'Rank', name: 'Player', games: 'Games finished', averageGame: 'Average per game', averageRound: 'Average per round',
} as const;
export type BoardColumn = keyof typeof boardColumns;
export type BoardOrder = { column: BoardColumn; direction: 'asc' | 'desc' };
export function initialDirection(column: BoardColumn): BoardOrder['direction'] {
  return column === 'rank' || column === 'name' ? 'asc' : 'desc';
}
export function readBoardOrder(params: URLSearchParams): BoardOrder | undefined {
  const key = params.get('sort') ?? 'rank';
  if (!Object.hasOwn(boardColumns, key)) return;
  const column = key as BoardColumn;
  const direction = params.get('dir') ?? initialDirection(column);
  if (direction === 'asc' || direction === 'desc') return { column, direction };
}

export function rankedScoresQuery(scoreRows: string, labels: 'daily' | 'twitch' | 'local', order: BoardOrder): string {
  const identity = labels === 'daily' ? '' : labels === 'twitch'
    ? ', id AS playerId, COALESCE((SELECT color FROM stream_player_colors WHERE player_id=id), lastColor) AS color'
    : ', id AS playerId, lastColor AS color';
  const sort = order.column === 'name' ? 'name COLLATE NOCASE' : order.column;
  return `WITH scores AS (${scoreRows}), named AS (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY id ORDER BY at DESC, game DESC) AS recent,
      FIRST_VALUE(color) OVER (PARTITION BY id ORDER BY color IS NULL, at DESC, game DESC) AS lastColor
    FROM scores WHERE rounds > 0
  ), averages AS (
    SELECT id, MAX(CASE WHEN recent=1 THEN name END) AS name, MAX(lastColor) AS lastColor,
      COUNT(*) AS games, ROUND(AVG(points),1) AS averageGame, ROUND(1.0*SUM(points)/SUM(rounds),1) AS averageRound
    FROM named GROUP BY id
  ) SELECT name, games, averageGame, averageRound, RANK() OVER (ORDER BY averageRound DESC) AS rank ${identity}
    FROM averages ORDER BY ${sort} ${order.direction}, rank ASC, games DESC, name COLLATE NOCASE, id LIMIT ? OFFSET ?`;
}

export function boardPage(rows: BoardRow[]): BoardPage {
  return { rows: rows.slice(0, boardPageSize), more: rows.length > boardPageSize };
}
