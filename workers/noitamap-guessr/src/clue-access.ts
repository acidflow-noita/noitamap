import {
  grantView,
  newGrants,
  packClueImage,
  type ClueGrants,
  type ClueViewRequest,
} from '../../../src/guessr/private-clue';
import type { PreparedFrame } from '../../../src/guessr/clue-camera';
import { ClueImages } from './clue-images';

export interface PrivateRoundImage {
  frames: PreparedFrame[];
  root: string;
}

/** Per-player allowances are durable. Compressed crops can be shared within
 * the same game without sharing the right to see them. */
export class ClueAccess {
  readonly images = new ClueImages();
  constructor(private sql: SqlStorage) {}
  initialize(): void {
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS clue_grants (round TEXT, player TEXT, data TEXT NOT NULL, PRIMARY KEY(round,player))',
    );
  }
  grants(player: string, round: string): ClueGrants {
    const row = this.sql
      .exec<{ data: string }>('SELECT data FROM clue_grants WHERE round=? AND player=?', round, player)
      .toArray()[0];
    return row ? JSON.parse(row.data) : newGrants();
  }
  async reveal(
    socket: WebSocket,
    player: string,
    command: ClueViewRequest,
    active: () => PrivateRoundImage | undefined,
  ) {
    const { request, roundId, from, camera } = command;
    if (typeof request !== 'string' || !/^[a-f0-9-]{36}$/.test(request)) return;
    try {
      const source = active();
      if (!source || !grantView(this.grants(player, roundId), from, camera)) throw Error('View unavailable.');
      const bytes = await this.images.render(roundId, source.frames, source.root, camera);
      // Time and other submissions may have advanced during tile I/O. Commit
      // against the latest grant, then reply. Failed renders never incur a cost.
      if (!active()) throw Error('Round closed.');
      const saved = this.grants(player, roundId),
        next = grantView(saved, from, camera);
      if (!next) throw Error('View unavailable.');
      if (JSON.stringify(next) !== JSON.stringify(saved))
        this.sql.exec(
          'INSERT INTO clue_grants(round,player,data) VALUES(?,?,?) ON CONFLICT(round,player) DO UPDATE SET data=excluded.data',
          roundId,
          player,
          JSON.stringify(next),
        );
      socket.send(packClueImage(request, next.progress, bytes));
    } catch {
      try {
        socket.send(JSON.stringify({ type: 'clue-view-error', request }));
      } catch {
        /* Disconnected during the reveal. */
      }
    }
  }
}
