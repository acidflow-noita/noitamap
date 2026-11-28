import type { GameApi, RankedState } from './api';
import { ClueChannel } from './clue-channel';
import type { ReadClueView } from './private-clue';
import type { Point } from './rules';

type Submission = { round: number; guess: Point | null; requestId: string; maximum?: number };
export class DailyClueConnection {
  private socket?: WebSocket;
  private ready?: Promise<void>;
  private refresh?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private opening?: { roundId: string; opening: string };
  private views = new ClueChannel((message) => {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  });
  private saves = new Map<string, { success(state: RankedState): void; fail(): void }>();
  constructor(
    private api: GameApi,
    readonly id: string,
  ) {}
  private connect(): Promise<void> {
    if (this.disposed) return Promise.reject(Error('Connection closed'));
    if (this.ready) return this.ready;
    const url = new URL('/api/attempts/' + encodeURIComponent(this.id) + '/socket', this.api.origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = (this.socket = new WebSocket(url));
    socket.binaryType = 'arraybuffer';
    this.ready = new Promise<void>((resolve, reject) => {
      const current = () => this.socket === socket && !this.disposed;
      const authorize = (renew = false) =>
        void this.api
          .transportTicket(renew)
          .then((ticket) => {
            if (current() && socket.readyState === WebSocket.OPEN)
              socket.send(JSON.stringify({ type: 'authorize', ticket }));
          })
          .catch(() => socket.close(4001, 'Authorization unavailable'));
      const timeout = setTimeout(() => {
        reject(Error('Connection unavailable. Reconnecting…'));
        socket.close();
      }, 15000);
      socket.onopen = () => authorize();
      socket.onmessage = (e) => {
        if (!current()) return;
        if (e.data instanceof ArrayBuffer) {
          void this.views.receive(e.data).catch(() => socket.close(1007));
          return;
        }
        if (typeof e.data !== 'string' || e.data.length > 3 * 1024 * 1024) return;
        let m;
        try {
          m = JSON.parse(e.data);
        } catch {
          return;
        }
        if (m.type === 'daily-ready') {
          clearTimeout(timeout);
          clearTimeout(this.refresh);
          if (m.roundId && m.progress) {
            this.opening = { roundId: m.roundId, opening: m.opening };
            this.views.restore(m.roundId, m.progress);
          }
          this.refresh = setTimeout(() => authorize(true), Math.max(1000, m.expires - Date.now() - 60000));
          resolve();
        } else if (m.type === 'clue-view-error') this.views.fail(m.request);
        else if (m.type === 'daily-saved') this.saves.get(m.request)?.success(m.state);
        else if (m.type === 'daily-save-error') this.saves.get(m.request)?.fail();
      };
      socket.onerror = () => socket.close();
      socket.onclose = () => {
        clearTimeout(timeout);
        reject(Error('Connection unavailable. Reconnecting…'));
        if (this.socket !== socket) return;
        clearTimeout(this.refresh);
        this.ready = undefined;
        this.socket = undefined;
        this.views.disconnect();
        for (const save of this.saves.values()) save.fail();
      };
    });
    return this.ready;
  }
  read: ReadClueView = async (clue, camera, from) => {
    await this.connect();
    const opening = clue.opening || (this.opening?.roundId === clue.roundId ? this.opening.opening : '');
    return this.views.read({ ...clue, opening }, camera, from);
  };
  resume = async (round:string,local:import('./clue-camera').Camera) => {
    await this.connect();
    return this.views.resume(round,local);
  };
  async submit(body: Submission): Promise<RankedState> {
    await this.connect();
    return new Promise((resolve, reject) => {
      const clean = () => {
        clearTimeout(timer);
        this.saves.delete(body.requestId);
      };
      const fail = () => {
        clean();
        reject(Error('Your guess was not confirmed. Retry to save it.'));
      };
      const timer = setTimeout(fail, 15000);
      this.saves.set(body.requestId, {
        success: (state) => {
          clean();
          resolve(state);
        },
        fail,
      });
      if (this.socket?.readyState !== WebSocket.OPEN) fail();
      else this.socket.send(JSON.stringify({ type: 'daily-guess', body }));
    });
  }
  dispose() {
    this.disposed = true;
    clearTimeout(this.refresh);
    this.views.disconnect();
    this.socket?.close();
  }
}
