/** Bounded support evidence only. Never record tokens, URLs, payloads or guesses. */
export interface ConnectionDiagnostic {
  event: 'socket-close' | 'keepalive-timeout' | 'game-update-timeout' | 'subscription-failed' | 'subscription-revoked'
    | 'send-failed' | 'broadcast-retry' | 'broadcast-failed' | 'connected' | 'guess-map-failed' | 'guess-map-retry';
  status?: number;
  code?: string;
  attempt?: number;
  transport?: 'coordinator' | 'twitch';
}
const KEY = 'noitamap-guessr-connection-diagnostics-v1';
type DiagnosticRecord = ConnectionDiagnostic & { at: string };
let events: DiagnosticRecord[] | undefined;
const names = new Set(['socket-close', 'keepalive-timeout', 'game-update-timeout', 'subscription-failed', 'subscription-revoked',
  'send-failed', 'broadcast-retry', 'broadcast-failed', 'connected', 'guess-map-failed', 'guess-map-retry']);
function safeRecord(value: any): ConnectionDiagnostic & { at: string } | null {
  if (!value || !names.has(value.event) || typeof value.at !== 'string' || !Number.isFinite(Date.parse(value.at))) return null;
  const record: ConnectionDiagnostic & { at: string } = { at: value.at, event: value.event };
  if (Number.isSafeInteger(value.status)) record.status = value.status;
  if (typeof value.code === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value.code)) record.code = value.code;
  if (Number.isSafeInteger(value.attempt)) record.attempt = value.attempt;
  if (value.transport === 'coordinator' || value.transport === 'twitch') record.transport = value.transport;
  return record;
}
// Opening a board doesn't need a synchronous read of the previous error log.
function readDiagnostics(): DiagnosticRecord[] | undefined {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved && saved.length <= 16_000) {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed)) return parsed.slice(-60).map(safeRecord).filter(record => record !== null);
    }
  } catch { /* Storage is optional. */ }
}
export function connectionDiagnostic(value: ConnectionDiagnostic): void {
  events ??= readDiagnostics() ?? [];
  const record: ConnectionDiagnostic & { at: string } = { at: new Date().toISOString(), event: value.event };
  if (Number.isSafeInteger(value.status)) record.status = value.status;
  if (typeof value.code === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value.code)) record.code = value.code;
  if (Number.isSafeInteger(value.attempt)) record.attempt = value.attempt;
  if (value.transport === 'coordinator' || value.transport === 'twitch') record.transport = value.transport;
  events.push(record); if (events.length > 60) events.shift();
  try { localStorage.setItem(KEY, JSON.stringify(events)); } catch { /* Diagnostics never block play. */ }
}
export function connectionDiagnostics(): unknown[] {
  events = readDiagnostics() ?? events ?? [];
  return events.map(event => ({ ...event }));
}
if (typeof window !== 'undefined') Object.assign(window, { __noitaGuessrConnectionDiagnostics: connectionDiagnostics });
