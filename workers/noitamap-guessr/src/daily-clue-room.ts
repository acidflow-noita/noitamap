import { DurableObject } from 'cloudflare:workers';
import { attempt, challenge, saveDailyGuess, type Env } from './index';
import { verifyGameTicket } from './tickets';
import { ClueAccess, type PrivateRoundImage } from './clue-access';
import { maximumScore } from '../../../src/guessr/rules';
import type { ClueViewRequest } from '../../../src/guessr/private-clue';
import type { ClueSource } from '../../../src/guessr/clue-camera';

interface Attachment {
  id: string;
  sub?: string;
  expires: number;
  since: number;
  count: number;
}
interface Round extends PrivateRoundImage {
  key: string;
  ordinal: number;
  opening: string;
}

/** One authenticated connection per Daily attempt. Its round submissions use
 * the same D1 idempotency and scoring rules as older attempts. */
export class DailyClueRoom extends DurableObject<Env> {
  private access: ClueAccess;
  private current?: Round;
  private changing = false;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.access = new ClueAccess(ctx.storage.sql);
  }
  async fetch(request: Request) {
    const id = /^\/api\/attempts\/([\w-]{1,100})\/socket$/.exec(new URL(request.url).pathname)?.[1];
    if (!id || request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket')
      return new Response('WebSocket required', { status: 426 });
    const pair = new WebSocketPair(),
      socket = pair[1],
      now = Date.now();
    socket.serializeAttachment({ id, expires: 0, since: now, count: 0 } satisfies Attachment);
    this.ctx.acceptWebSocket(socket);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  private async load(id: string, sub: string) {
    const a = await attempt(this.env, id, { sub });
    if (a.completed_at !== null || a.next_round >= 10) {
      this.current = undefined;
      return;
    }
    const key = id + '/' + a.next_round;
    if (this.current?.key === key) return this.current;
    const q = await this.env.DB.prepare('SELECT clue_json FROM questions WHERE challenge_id=? AND ordinal=?')
      .bind(a.challenge_id, a.next_round)
      .first<{ clue_json: string }>();
    if (!q?.clue_json) throw Error('Daily clue unavailable.');
    const { frames, opening } = JSON.parse(q.clue_json);
    const url = new URL(frames[0].image);
    const allowed = (this.env.DAILY_ASSET_HOSTS ?? '')
      .split(',')
      .map((h) => h.trim())
      .filter(Boolean);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      !allowed.some((host) => url.hostname.endsWith('.' + host)) ||
      !/^\/images\/[a-f0-9]{32}\.webp$/.test(url.pathname)
    )
      throw Error('Invalid Daily image source.');
    const root = url.origin + '/images';
    const value: Round = {
      key,
      ordinal: a.next_round,
      frames,
      root,
      opening: opening ?? (await this.access.images.opening(key, frames, root)).opening,
    };
    this.current = value;
    return value;
  }
  private serial<T>(fn: () => Promise<T>) {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }
  async endAttempt() {
    await this.serial(async () => {
      this.current = undefined;
      for (const socket of this.ctx.getWebSockets()) socket.close(1000, 'Attempt closed');
      await this.ctx.storage.deleteAll();
    });
  }
  async webSocketMessage(socket: WebSocket, raw: string | ArrayBuffer) {
    const a = socket.deserializeAttachment() as Attachment,
      now = Date.now();
    if (typeof raw !== 'string' || raw.length > 8192) {
      socket.close(1009, 'Message too large');
      return;
    }
    if (now - a.since >= 30000) {
      a.since = now;
      a.count = 0;
    }
    if (++a.count > 90) {
      socket.close(1008, 'Slow down');
      return;
    }
    socket.serializeAttachment(a);
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      socket.close(1007, 'Invalid message');
      return;
    }
    if (!m || typeof m !== 'object') {
      socket.close(1007, 'Invalid message');
      return;
    }
    if (m.type === 'authorize') {
      const user =
        typeof m.ticket === 'string' &&
        (await verifyGameTicket(m.ticket, this.env.GAME_TICKET_PUBLIC_KEY ?? '', now));
      if (!user || (a.sub && a.sub !== user.sub)) {
        socket.close(4001, 'Authorization required');
        return;
      }
      try {
        await this.serial(async () => {
          const round = await this.load(a.id, user.sub);
          this.access.initialize();
          a.sub = user.sub;
          a.expires = user.exp * 1000;
          socket.serializeAttachment(a);
          socket.send(
            JSON.stringify({
              type: 'daily-ready',
              expires: a.expires,
              roundId: round?.key,
              opening: round?.opening,
              progress: round ? this.access.grants(user.sub, round.key).progress : undefined,
            }),
          );
        });
      } catch {
        socket.close(4003, 'Daily attempt unavailable');
      }
      return;
    }
    if (!a.sub || a.expires <= now) {
      socket.close(4001, 'Authorization required');
      return;
    }
    if (m.type === 'clue-view') {
      // Hibernation preserves the socket attachment and SQL grants, not this cache.
      if (!this.current)
        try {
          await this.serial(() => this.load(a.id, a.sub!));
        } catch {
          socket.close(1011, 'Round unavailable');
          return;
        }
      await this.access.reveal(socket, a.sub, m as ClueViewRequest, () =>
        !this.changing &&
        a.expires > Date.now() &&
        socket.readyState === WebSocket.OPEN &&
        this.current?.key === m.roundId
          ? this.current
          : undefined,
      );
      return;
    }
    if (
      m.type !== 'daily-guess' ||
      typeof m.body?.requestId !== 'string' ||
      !/^[\w-]{16,80}$/.test(m.body.requestId)
    )
      return;
    await this.serial(async () => {
      this.changing = true;
      try {
        const user = { sub: a.sub! },
          saved = await attempt(this.env, a.id, user),
          daily = await challenge(this.env, saved.challenge_id);
        const maximum =
          m.body.round === saved.next_round && saved.next_round < 10
            ? maximumScore(this.access.grants(user.sub, a.id + '/' + m.body.round).progress)
            : 5000;
        const response = await saveDailyGuess(this.env, saved, daily, user, m.body, now, maximum);
        const state = await response.json<{ status: string; clue?: ClueSource }>();
        this.current = undefined;
        if (state.clue?.privateView && !state.clue.privateView.opening) {
          const next = await this.load(a.id, user.sub);
          if (next) state.clue.privateView.opening = next.opening;
        }
        socket.send(JSON.stringify({ type: 'daily-saved', request: m.body.requestId, state }));
        if (state.status === 'complete') await this.ctx.storage.deleteAll();
      } catch {
        socket.send(JSON.stringify({ type: 'daily-save-error', request: m.body.requestId }));
      } finally {
        this.changing = false;
      }
    });
  }
  webSocketClose(socket: WebSocket, code: number) {
    try {
      socket.close(code);
    } catch {}
  }
  webSocketError(socket: WebSocket) {
    try {
      socket.close(1011, 'Connection interrupted');
    } catch {}
  }
}
