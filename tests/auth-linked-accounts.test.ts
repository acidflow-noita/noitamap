import { testGameKeys } from './helpers/game-ticket-keys';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { build } from 'esbuild';
import { accountDatabase } from './helpers/auth-account-db';
import { verifyGameTicket } from '../workers/noitamap-guessr/src/tickets';

let worker: { fetch(request: Request, env: unknown): Promise<Response>; scheduled(event: unknown, env: unknown): Promise<void> };
let createWorker: () => typeof worker;
const secret = (value: string) => ({ get: async () => value });
const signingKey = 'local-only-account-link-test-secret-long-enough';
const gameKey = 'local-only-separate-game-ticket-secret-long-enough';
let db: ReturnType<typeof accountDatabase>;
let env: Record<string, unknown>;
let providerFetch: ReturnType<typeof vi.fn>;
type Person = { id: string; login: string; displayName?: string; subscriber: boolean; scope: string[]; campaign?: string; patronStatus?: string; amount?: number };
let people: Record<string, Person>;
let validation: Record<string, unknown> | null;

beforeAll(async () => {
  const result = await build({ entryPoints: ['workers/noitamap-auth/src/index.ts'], bundle: true, write: false,
    format: 'iife', globalName: 'AuthTest', platform: 'neutral', target: 'es2022' });
  createWorker = new Function(result.outputFiles[0].text + '\nreturn AuthTest.default;') as () => typeof worker;
});
beforeEach(async () => {
  worker = createWorker();
  db = accountDatabase();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  env = { SESSION_SIGNING_SECRET: secret(signingKey), CREDENTIAL_ENCRYPTION_SECRET: secret('local-only-separate-provider-credential-key'), ACCOUNT_DB: db.binding, GAME_TICKET_PRIVATE_KEY: (await testGameKeys(gameKey)).privateKey,
    PATREON_CLIENT_ID: secret('patreon-client'), PATREON_CLIENT_SECRET: secret('patreon-secret'),
    PATREON_CAMPAIGN_ID: secret('campaign'), CREATOR_USER_ID: secret('creator'),
    TWITCH_CLIENT_ID: secret('twitch-client'), TWITCH_CLIENT_SECRET: secret('twitch-secret'),
    WORKER_URL: 'https://auth.test', ALLOWED_ORIGINS: 'https://noitamap.test,https://dynamic-map.noitamap.test' };
  people = {
    patron: { id: 'patreon-1', login: 'PatronOne', subscriber: true, scope: [] },
    patron2: { id: 'patreon-2', login: 'PatronTwo', subscriber: false, scope: [] },
    twitch: { id: '12345', login: 'mychannel', subscriber: false, scope: [] },
    twitch2: { id: '67890', login: 'anotherchannel', subscriber: false, scope: [] },
  };
  validation = null;
  providerFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const auth = new Headers(init?.headers).get('Authorization') || '';
    if (url.pathname.endsWith('/token')) {
      const body = new URLSearchParams(String(init?.body));
      if (body.get('refresh_token') === 'broadcaster-refresh') return Response.json({ access_token: 'broadcaster-access', refresh_token: 'broadcaster-refresh', expires_in: 3600 });
      const key = body.get('code') || body.get('refresh_token')?.replace('refresh-', '') || '';
      const person = people[key];
      if (!person) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return Response.json({ access_token: `access-${key}`, refresh_token: `refresh-${key}`, expires_in: 3600,
        scope: url.hostname.includes('patreon') ? 'identity identity.memberships' : person.scope });
    }
    if (url.pathname === '/helix/subscriptions') {
      expect(auth).toBe('Bearer broadcaster-access');
      expect(url.searchParams.get('user_id')).toBe(people.twitch.id);
      return Response.json({ data: people.twitch.subscriber ? [{ user_id: people.twitch.id }] : [] });
    }
    const key = auth.replace(/^(Bearer|OAuth) access-/, '');
    const person = people[key];
    if (!person) throw new Error(`Unknown provider token: ${url.href}`);
    if (url.pathname.endsWith('/identity')) return Response.json({
      data: { id: person.id, type: 'user', attributes: { vanity: person.login } },
      included: [{ type: 'member', id: 'membership', attributes: {
        patron_status: person.patronStatus || (person.subscriber ? 'active_patron' : 'declined_patron'),
        currently_entitled_amount_cents: person.amount ?? (person.subscriber ? 100 : 0),
      }, relationships: { campaign: { data: { id: person.campaign || 'campaign', type: 'campaign' } } } }],
    });
    if (url.pathname === '/helix/users') return Response.json({ data: [{ id: person.id, login: person.login, display_name: person.displayName ?? person.login }] });
    if (url.pathname === '/helix/chat/color') {
      expect(url.searchParams.getAll('user_id')).toEqual([person.id]);
      return Response.json({ data: [{ user_id: person.id, color: '#008080' }] });
    }
    if (url.pathname === '/oauth2/validate') return Response.json(validation || {
      client_id: 'twitch-client', user_id: person.id, login: person.login, scopes: person.scope, expires_in: 3500,
    });
    throw new Error(`Unexpected provider request: ${url.href}`);
  });
  vi.stubGlobal('fetch', providerFetch);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); db.sqlite.close(); });

async function request(path: string, token?: string, body?: unknown, origin = 'https://noitamap.test') {
  return worker.fetch(new Request('https://auth.test' + path, { method: body === undefined ? 'GET' : 'POST',
    headers: { Origin: origin, ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }), env);
}
async function oauth(start: Response, person: string, cookie = true) {
  expect(start.status).toBe(302);
  const auth = new URL(start.headers.get('Location')!);
  const callback = new URL(auth.searchParams.get('redirect_uri')!);
  callback.searchParams.set('state', auth.searchParams.get('state')!);
  callback.searchParams.set('code', person);
  const response = await worker.fetch(new Request(callback, { headers: cookie ? { Cookie: start.headers.get('Set-Cookie')!.split(';')[0] } : {} }), env);
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get('Location')!);
  return { location, fragment: new URLSearchParams(location.hash.slice(1)) };
}
async function login(provider: 'patreon' | 'twitch', person = provider === 'patreon' ? 'patron' : 'twitch', chat = false, announcements = false) {
  const start = await request(`/auth/${provider === 'twitch' ? 'twitch/login' : 'login'}?redirect=https://noitamap.test/guess/?auth_nonce=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa${chat ? '&chat=1' : ''}${announcements ? '&announcements=1' : ''}`);
  const result = await oauth(start, person);
  expect(result.fragment.get('auth')).toBe('success');
  return { token: result.fragment.get('token')!, refresh: result.fragment.get('refresh_token')! };
}
async function beginLink(token: string, provider: string, chat = false, announcements = false) {
  const begin = await request('/auth/link/start', token, { provider, chat, announcements, redirect: 'https://noitamap.test/guess/?auth_nonce=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
  expect(begin.status).toBe(200);
  const { url } = await begin.json() as { url: string };
  return worker.fetch(new Request(url), env);
}
async function link(token: string, provider: string, person: string, chat = false) {
  const result = await oauth(await beginLink(token, provider, chat), person);
  expect(result.fragment.get('auth')).toBe('linked');
  expect(result.fragment.has('token')).toBe(false);
  return request('/auth/link/complete', token, { linkToken: result.fragment.get('link_token'), confirmed: true });
}
const check = async (token: string) => (await request('/auth/check', token)).json() as Promise<any>;

it.each([['twitch', '/auth/twitch/login', 'id.twitch.tv'], ['patreon', '/auth/login', 'www.patreon.com']])(
  'starts a direct %s link on the map and redirects a tab-bound first request to the provider', async (provider, path, host) => {
    const entry = await request(path);
    expect(entry.status).toBe(302);
    expect(entry.headers.get('Location')).toBe('https://noitamap.test/guess/?signin=' + provider);
    expect((await request(path + '?redirect=https://noitamap.test/guess/')).status).toBe(400);
    const get = vi.fn().mockRejectedValueOnce(new Error('transient')).mockResolvedValue(signingKey);
    env.SESSION_SIGNING_SECRET = { get };
    const start = await request(path + '?redirect=' + encodeURIComponent('https://noitamap.test/guess/?auth_nonce=' + 'a'.repeat(64)));
    expect(start.status).toBe(302);
    expect(new URL(start.headers.get('Location')!).hostname).toBe(host);
    expect(start.headers.get('Set-Cookie')).toContain('__Host-noitamap_oauth_state');
    expect(get).toHaveBeenCalledTimes(2);
  }
);

describe('Hard puzzle ballot', () => {
  const path = '/auth/polls/hard-puzzles-v1';
  beforeEach(() => {
    const now = Math.floor(Date.now() / 1000);
    db.sqlite.prepare('INSERT INTO guessr_polls (id, opens_at, closes_at) VALUES (?, ?, ?)')
      .run('hard-puzzles-v1', now - 60, now - 60 + 3 * 86400);
  });

  it('takes the published opening time once and closes exactly 72 hours later', async () => {
    db.sqlite.exec('DELETE FROM guessr_polls');
    const start = Math.floor(Date.now() / 1000) + 600;
    providerFetch.mockResolvedValueOnce(Response.json({ opensAt: start }));
    const scheduled = await (await request(path)).json();
    expect(scheduled).toMatchObject({ phase: 'scheduled', opensAt: start, closesAt: start + 259200, vote: null });
    expect(providerFetch).toHaveBeenCalledExactlyOnceWith(
      'https://dynamic-map.noitamap.com/guessr/polls/hard-puzzles-v1/window.json',
      expect.objectContaining({ redirect: 'manual' }),
    );
    await request(path);
    expect(providerFetch).toHaveBeenCalledOnce();
    const voter = await login('twitch');
    expect((await request(path, voter.token, { choice: 'yes' })).status).toBe(409);
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM guessr_votes').get()?.n).toBe(0);
  });

  it('rejects a redirected schedule without registering a voting window', async () => {
    db.sqlite.exec('DELETE FROM guessr_polls');
    providerFetch.mockResolvedValueOnce(Response.json({ opensAt: Math.floor(Date.now() / 1000) },
      { status: 302, headers: { Location: 'https://fixture.invalid/other-window.json' } }));
    expect((await request(path)).status).toBe(503);
    expect(providerFetch).toHaveBeenCalledOnce();
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM guessr_polls').get()?.n).toBe(0);
  });

  it('accepts one final vote from a free account and returns the original receipt on retry', async () => {
    const anonymous = await (await request(path)).json();
    expect(anonymous).toMatchObject({ phase: 'open', vote: null });
    expect(anonymous).not.toHaveProperty('totals');
    expect((await request(path, undefined, { choice: 'yes' })).status).toBe(401);
    const free = await login('twitch');
    expect((await request(path, free.token, { choice: 'yes', accountId: 'other' })).status).toBe(400);
    const first = await (await request(path, free.token, { choice: 'yes' })).json();
    expect(first).toMatchObject({ phase: 'open', vote: 'yes' });
    expect(await (await request(path, free.token, { choice: 'no' })).json()).toMatchObject({ phase: 'open', vote: 'yes' });
    expect(await (await request(path, free.token)).json()).toMatchObject({ phase: 'open', vote: 'yes' });
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM guessr_votes').get()?.n).toBe(1);
    db.sqlite.exec('UPDATE guessr_polls SET opens_at = opens_at - 259200, closes_at = closes_at - 259200');
    expect(await (await request(path)).json()).toMatchObject({ phase: 'closed', vote: null, totals: { yes: 1, no: 0 } });
    expect((await request(path, (await login('patreon')).token, { choice: 'no' })).status).toBe(409);
  });

  it('keeps the earliest ballot when previously separate Twitch and Patreon accounts link', async () => {
    const patreon = await login('patreon'), twitch = await login('twitch');
    await request(path, twitch.token, { choice: 'no' });
    await request(path, patreon.token, { choice: 'yes' });
    const merged = await (await link(patreon.token, 'twitch', 'twitch')).json() as { token: string };
    expect(await (await request(path, merged.token)).json()).toMatchObject({ vote: 'no' });
    expect(await (await request(path, merged.token, { choice: 'yes' })).json()).toMatchObject({ vote: 'no' });
    expect(db.sqlite.prepare('SELECT yes_count, no_count FROM guessr_polls').get()).toMatchObject({ yes_count: 0, no_count: 1 });
  });

  it('returns the same stored choice to simultaneous submissions from two tabs', async () => {
    const voter = await login('twitch');
    const results = await Promise.all(['yes', 'no'].map(async choice => {
      const response = await request(path, voter.token, { choice });
      expect(response.status).toBe(200);
      return (await response.json() as { vote: string }).vote;
    }));
    expect(['yes', 'no']).toContain(results[0]);
    expect(results[0]).toBe(results[1]);
    expect(db.sqlite.prepare('SELECT yes_count + no_count AS total FROM guessr_polls').get()?.total).toBe(1);
  });
});

it('refreshes a new Twitch subscription on the same free account, with a shared cooldown', async () => {
  env.TWITCH_BROADCASTER_ID = secret('broadcaster'); env.TWITCH_BROADCASTER_REFRESH_TOKEN = secret('broadcaster-refresh');
  const session = await login('twitch'), before = await check(session.token);
  expect(before.isSubscriber).toBe(false);
  people.twitch.subscriber = true;
  db.sqlite.prepare('UPDATE auth_identities SET checked_at=?').run(Date.now() - 60000);
  const refreshed = await request('/auth/membership/refresh', session.token, {});
  expect(refreshed.status).toBe(200);
  const data = await refreshed.json() as any;
  expect(data).toMatchObject({ authenticated: true, isSubscriber: true, accountId: before.accountId });
  expect(data.refresh_token).toBeUndefined();
  const calls = providerFetch.mock.calls.length;
  expect((await request('/auth/membership/refresh', data.token, {})).status).toBe(200);
  expect(providerFetch).toHaveBeenCalledTimes(calls);
  expect((await request('/auth/game-ticket', data.token, {})).status).toBe(200);
});

it('recognizes a linked Patreon upgrade and a later downgrade without a new sign-in', async () => {
  const patron = await login('patreon', 'patron2');
  const linked = await (await link(patron.token, 'twitch', 'twitch')).json() as any;
  expect(linked.isSubscriber).toBe(false);
  people.patron2.subscriber = true;
  db.sqlite.prepare("UPDATE auth_identities SET checked_at=? WHERE provider='patreon'").run(Date.now() - 60000);
  const upgraded = await (await request('/auth/membership/refresh', linked.token, {})).json() as any;
  expect(upgraded).toMatchObject({ isSubscriber: true, accountId: linked.accountId });
  people.patron2.subscriber = false;
  db.sqlite.prepare("UPDATE auth_identities SET checked_at=? WHERE provider='patreon'").run(Date.now() - 60000);
  const downgraded = await (await request('/auth/membership/refresh', upgraded.token, {})).json() as any;
  expect(downgraded).toMatchObject({ isSubscriber: false, accountId: linked.accountId });
  expect((await request('/auth/game-ticket', downgraded.token, {})).status).toBe(403);
});

it('reports a membership provider outage without converting cached Pro into a negative result', async () => {
  const session = await login('patreon');
  db.sqlite.prepare('UPDATE auth_identities SET checked_at=?').run(Date.now() - 60000);
  providerFetch.mockRejectedValueOnce(Error('Provider unavailable'));
  const failed = await request('/auth/membership/refresh', session.token, {});
  expect(failed.status).toBe(503);
  expect(await check(session.token)).toMatchObject({ isSubscriber: true, authenticated: true });
});

it('rate-limits membership refresh and rejects missing authentication', async () => {
  expect((await request('/auth/membership/refresh', undefined, {})).status).toBe(401);
  const session = await login('patreon');
  env.SESSION_RATE_LIMIT = { limit: async () => ({ success: false }) };
  providerFetch.mockClear();
  expect((await request('/auth/membership/refresh', session.token, {})).status).toBe(429);
  expect(providerFetch).not.toHaveBeenCalled();
});

describe('durable linked Pro accounts', () => {
  it('preserves Patreon Pro when connecting an unsubscribed Twitch and uses verified Twitch ticket claims', async () => {
    const patron = await login('patreon');
    const before = await check(patron.token);
    const response = await link(patron.token, 'twitch', 'twitch');
    expect(response.status).toBe(200);
    const linked = await response.json() as any;
    expect(linked).toMatchObject({ accountId: before.accountId, provider: 'patreon', isSubscriber: true });
    expect(linked.linkedAccounts).toMatchObject([
      { provider: 'patreon', membershipStatus: 'active', isSubscriber: true },
      { provider: 'twitch', userId: '12345', login: 'mychannel', membershipStatus: 'inactive', isSubscriber: false },
    ]);
    const calls = providerFetch.mock.calls.length;
    await check(linked.token); await check(linked.token);
    const ticket = await (await request('/auth/game-ticket', linked.token, {})).json() as any;
    expect(await verifyGameTicket(ticket.token, (await testGameKeys(gameKey)).publicKey)).toMatchObject({
      sub: `account:${before.accountId}`, name: 'mychannel', twitchUserId: '12345', twitchLogin: 'mychannel', twitchColor: '#008080', pro: true,
    });
    expect(providerFetch.mock.calls.slice(calls).map(([input]) => new URL(input).pathname)).toEqual(['/helix/chat/color']);
    const decoded = JSON.parse(Buffer.from(linked.token.split('.')[1], 'base64url').toString());
    expect(decoded.is_subscriber).toBe(true); // Existing Pro asset Worker contract.
    const credentials = db.sqlite.prepare('SELECT credentials FROM auth_identities').all();
    expect(JSON.stringify(credentials)).not.toContain('refresh-patron');
    expect(JSON.stringify(credentials)).not.toContain('access-twitch');
    expect(JSON.stringify(JSON.parse(Buffer.from(linked.refresh_token.split('.')[1], 'base64url').toString()))).not.toContain('refresh-patron');
    const signedInWithTwitch = await login('twitch');
    expect(await check(signedInWithTwitch.token)).toMatchObject({ accountId: before.accountId, isSubscriber: true });
  });

  it.each(['', 'PatreonAlias'])('uses the linked Twitch display name while keeping Patreon Pro (vanity: %s)', async vanity => {
    people.patron.login = vanity;
    people.twitch.displayName = 'MyChannel';
    const patron = await login('patreon');
    const standaloneTicket = await (await request('/auth/game-ticket', patron.token, {})).json() as { token: string };
    expect(await verifyGameTicket(standaloneTicket.token, (await testGameKeys(gameKey)).publicKey)).toMatchObject({ name: vanity || 'Patron', pro: true });
    const linked = await (await link(patron.token, 'twitch', 'twitch')).json() as { token: string; accountId: string };
    const calls = providerFetch.mock.calls.length;
    const ticket = await (await request('/auth/game-ticket', linked.token, {})).json() as { token: string };
    expect(await verifyGameTicket(ticket.token, (await testGameKeys(gameKey)).publicKey)).toMatchObject({
      sub: `account:${linked.accountId}`, name: 'MyChannel', twitchUserId: '12345', twitchLogin: 'mychannel', twitchColor: '#008080', pro: true,
    });
    expect(providerFetch.mock.calls.slice(calls).map(([input]) => new URL(input).pathname)).toEqual(['/helix/chat/color']);
    expect(await check(linked.token)).toMatchObject({ provider: 'patreon', isSubscriber: true });
  });

  it('merges independently signed-in single-provider accounts only after both ownership proofs', async () => {
    const patron = await login('patreon');
    const twitch = await login('twitch');
    const response = await link(patron.token, 'twitch', 'twitch');
    expect(response.status).toBe(200);
    expect(await check(twitch.token)).toEqual({ authenticated: false });
    expect(await check(patron.token)).toEqual({ authenticated: false });
    expect((await check((await response.json() as any).token)).linkedAccounts).toHaveLength(2);
  });

  it('requires the original authenticated account to complete a link and rejects replay', async () => {
    const owner = await login('patreon');
    const other = await login('patreon', 'patron2');
    const result = await oauth(await beginLink(owner.token, 'twitch'), 'twitch');
    const body = { linkToken: result.fragment.get('link_token'), confirmed: true };
    expect((await request('/auth/link/complete', undefined, body)).status).toBe(401);
    expect((await request('/auth/link/complete', other.token, body)).status).toBe(409);
    expect((await request('/auth/link/complete', owner.token, body)).status).toBe(200);
    expect((await request('/auth/link/complete', owner.token, body)).status).toBe(401);
    expect((await check(other.token)).linkedAccounts).toHaveLength(1);
  });

  it('binds OAuth callbacks to the browser cookie and requires allowed-origin authenticated starts', async () => {
    const owner = await login('patreon');
    expect((await request('/auth/link/start', undefined, { provider: 'twitch' })).status).toBe(401);
    expect((await request('/auth/link/start', owner.token, { provider: 'twitch' }, 'https://attacker.test')).status).toBe(403);
    const response = await oauth(await beginLink(owner.token, 'twitch'), 'twitch', false);
    expect(response.location.searchParams.get('auth_error')).toBe('invalid_state');
    expect((await check(owner.token)).linkedAccounts).toHaveLength(1);
  });

  it('strips session credentials from a caller-supplied return URL before link completion', async () => {
    const owner = await login('patreon');
    const start = await request('/auth/link/start', owner.token, { provider: 'twitch',
      redirect: 'https://noitamap.test/guess/?auth_nonce=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&auth=success&token=injected&refresh_token=injected&link_token=injected&mode=stream' });
    const { url } = await start.json() as any;
    const returned = await oauth(await worker.fetch(new Request(url), env), 'twitch');
    expect(returned.location.searchParams.get('mode')).toBe('stream');
    expect([...returned.location.searchParams.keys()].sort()).toEqual(['auth_nonce', 'mode']);
    expect(returned.fragment.get('auth')).toBe('linked');
  });

  it('does not fall back to stateless sessions without the account database', async () => {
    delete env.ACCOUNT_DB;
    const start = await request('/auth/login?redirect=https://noitamap.test/guess/?auth_nonce=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(start.status).toBe(503);
  });

  it('rejects replacing an existing provider identity and does not absorb another multi-provider account', async () => {
    const first = await login('patreon');
    const linked = await (await link(first.token, 'twitch', 'twitch')).json() as any;
    expect((await link(linked.token, 'twitch', 'twitch2')).status).toBe(409);
    const second = await login('patreon', 'patron2');
    expect((await link(second.token, 'twitch', 'twitch')).status).toBe(409);
    expect((await check(linked.token)).linkedAccounts[1].userId).toBe('12345');
    expect((await check(second.token)).linkedAccounts).toHaveLength(1);
  });

  it.each(['patreon', 'twitch'] as const)('keeps the remaining sign-in and revokes old sessions after disconnecting %s', async provider => {
    const owner = await login('patreon');
    expect((await request('/auth/unlink', owner.token, { provider: 'patreon' })).status).toBe(409);
    const linked = await (await link(owner.token, 'twitch', 'twitch')).json() as any;
    const result = await request('/auth/unlink', linked.token, { provider });
    const remaining = await result.json() as any;
    const kept = provider === 'patreon' ? 'twitch' : 'patreon';
    const state = { authenticated: true, accountId: linked.accountId, provider: kept, isSubscriber: kept === 'patreon',
      linkedAccounts: [expect.objectContaining({ provider: kept })] };
    expect(result.status).toBe(200);
    expect(remaining).toMatchObject(state);
    expect(await check(remaining.token)).toMatchObject(state);
    const renewed = await (await request('/auth/refresh', remaining.refresh_token, {})).json() as any;
    expect(renewed).toMatchObject(state);
    expect(await check(renewed.token)).toMatchObject(state);
    expect(await check(linked.token)).toEqual({ authenticated: false });
    expect(await (await request('/auth/refresh', linked.refresh_token, {})).json()).toEqual({ authenticated: false });
    expect((await request('/auth/unlink', renewed.token, { provider: kept })).status).toBe(409);
    if (kept === 'twitch') expect((await request('/auth/game-ticket', renewed.token, {})).status).toBe(403);
  });

  it.each([
    { campaign: 'unrelated', patronStatus: 'active_patron', amount: 100 },
    { campaign: 'campaign', patronStatus: 'declined_patron', amount: 100 },
    { campaign: 'campaign', patronStatus: 'active_patron', amount: 0 },
  ])('preserves the existing campaign/status/payment gate: %o', async (membership) => {
    Object.assign(people.patron, membership);
    const patron = await login('patreon');
    expect(await check(patron.token)).toMatchObject({ isSubscriber: false });
  });

  it('fails closed when the configured Patreon campaign is missing', async () => {
    env.PATREON_CAMPAIGN_ID = secret('');
    expect((await request('/auth/login?redirect=' + encodeURIComponent('https://noitamap.test/?auth_nonce=' + 'a'.repeat(64)))).status).toBe(500);
    expect(providerFetch).not.toHaveBeenCalled();
  });

  it('rechecks cached membership on renewal, removing cancelled Pro and keeping provider IDs stable', async () => {
    const patron = await login('patreon');
    const linked = await (await link(patron.token, 'twitch', 'twitch')).json() as any;
    const later = Date.now() + 25 * 3600000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    people.patron.subscriber = false;
    const renewed = await (await request('/auth/refresh', linked.refresh_token, {})).json() as any;
    expect(renewed).toMatchObject({ authenticated: true, isSubscriber: false, accountId: linked.accountId });
    expect(renewed.linkedAccounts.every((row: any) => row.membershipStatus === 'inactive')).toBe(true);
    people.patron.id = 'different-provider-owner';
    vi.spyOn(Date, 'now').mockReturnValue(later + 25 * 3600000);
    const mismatch = await (await request('/auth/refresh', renewed.refresh_token, {})).json() as any;
    expect(mismatch.linkedAccounts[0]).toMatchObject({ userId: 'patreon-1', membershipStatus: 'reconnect', isSubscriber: false });
  });
});

describe('explicit Twitch chat consent', () => {
  it.each([false, true])('requests announcement scope only when selected (%s), preserving Patreon Pro', async announcements => {
    const patron = await login('patreon');
    const linked = await (await link(patron.token, 'twitch', 'twitch')).json() as any;
    expect((await request('/auth/twitch/chat-session', linked.token)).status).toBe(409);
    const start = await beginLink(linked.token, 'twitch', true, announcements);
    const authorize = new URL(start.headers.get('Location')!);
    const scopes = ['user:write:chat', ...(announcements ? ['moderator:manage:announcements'] : [])];
    expect(authorize.searchParams.get('scope')).toBe(scopes.join(' '));
    expect(authorize.searchParams.get('force_verify')).toBe('true');
    people.twitch.scope = scopes;
    const returned = await oauth(start, 'twitch');
    const result = await request('/auth/link/complete', linked.token, { linkToken: returned.fragment.get('link_token'), confirmed: true });
    const connected = await result.json() as any;
    expect(connected.isSubscriber).toBe(true);
    const response = await request('/auth/twitch/chat-session', connected.token);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(await response.json()).toMatchObject({ accessToken: 'access-twitch', clientId: 'twitch-client', userId: '12345', login: 'mychannel',
      scopes });
  });

  it.each([false, true])('keeps the same optional scope choice for a direct Twitch sign-in (%s)', async announcements => {
    const start = await request(`/auth/twitch/login?redirect=https://noitamap.test/guess/?auth_nonce=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&chat=1&announcements=${announcements ? '1' : '0'}`);
    const scope = new URL(start.headers.get('Location')!).searchParams.get('scope');
    expect(scope).toBe('user:write:chat' + (announcements ? ' moderator:manage:announcements' : ''));
    const ordinary = await request('/auth/twitch/login?redirect=https://noitamap.test/guess/?auth_nonce=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&announcements=1');
    expect(new URL(ordinary.headers.get('Location')!).searchParams.get('scope')).toBe('');
  });

  it.each([
    { client_id: 'wrong-client' }, { user_id: 'different-owner' },
    { scopes: ['user:read:chat', 'channel:manage:broadcast'] }, { scopes: [] }, { expires_in: 0 },
  ])('refuses a token with invalid owner/client/scope/lifetime: %o', async (override) => {
    people.twitch.scope = ['user:write:chat'];
    const twitch = await login('twitch', 'twitch', true);
    validation = { client_id: 'twitch-client', user_id: '12345', login: 'mychannel', scopes: ['user:write:chat'], expires_in: 3500, ...override };
    expect((await request('/auth/twitch/chat-session', twitch.token)).status).toBe(409);
  });

  it('rotates an expired chat credential server-side and never returns its refresh token', async () => {
    people.twitch.scope = ['user:write:chat'];
    const twitch = await login('twitch', 'twitch', true);
    const later = Date.now() + 2 * 3600000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    const response = await request('/auth/twitch/chat-session', twitch.token);
    expect(response.status).toBe(200);
    const session = await response.json() as any;
    expect(session).toMatchObject({ accessToken: 'access-twitch', userId: '12345' });
    expect(session.expiresAt).toBeGreaterThan(later);
    expect(JSON.stringify(session)).not.toContain('refresh');
    expect(providerFetch.mock.calls.some(([, options]) => String(options?.body).includes('grant_type=refresh_token'))).toBe(true);
  });

  it('keeps existing chat consent when signing in normally with Twitch later', async () => {
    people.twitch.scope = ['user:write:chat'];
    await login('twitch', 'twitch', true);
    const old = db.sqlite.prepare("SELECT credentials FROM auth_identities WHERE provider = 'twitch'").get()!.credentials;
    people.twitch.scope = [];
    await login('twitch');
    expect(db.sqlite.prepare("SELECT credentials FROM auth_identities WHERE provider = 'twitch'").get()!.credentials).toBe(old);
  });
});


describe('session and return security boundaries', () => {
  it('reviews identities without credentials and requires explicit confirmation before consuming a link', async () => {
    const owner = await login('patreon');
    const result = await oauth(await beginLink(owner.token, 'twitch'), 'twitch');
    const linkToken = result.fragment.get('link_token');
    const review = await request('/auth/link/review', owner.token, { linkToken });
    expect(await review.json()).toEqual({ current: [{ provider: 'patreon', userId: 'patreon-1', name: 'PatronOne' }],
      target: { provider: 'twitch', userId: '12345', name: 'mychannel' } });
    expect((await request('/auth/link/complete', owner.token, { linkToken })).status).toBe(400);
    expect((await check(owner.token)).linkedAccounts).toHaveLength(1);
    expect((await request('/auth/link/complete', owner.token, { linkToken, confirmed: true })).status).toBe(200);
  });
  it('cannot upgrade access tokens to refresh tokens and invalidates both tokens on logout', async () => {
    const owner = await login('patreon');
    expect((await request('/auth/refresh', owner.token, {})).status).toBe(401);
    const checked = await check(owner.token); expect(checked).not.toHaveProperty('refresh_token');
    expect((await request('/auth/logout', owner.refresh, {})).status).toBe(204);
    expect(await check(owner.token)).toEqual({ authenticated: false });
    expect((await request('/auth/refresh', owner.refresh, {})).status).toBe(401);
  });
  it('rejects old signed sessions even when their key and account still exist', async () => {
    const owner = await login('patreon');
    const claims = JSON.parse(Buffer.from(owner.token.split('.')[1], 'base64url').toString());
    delete claims.v; delete claims.sid; delete claims.aud;
    const input = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url') + '.' + Buffer.from(JSON.stringify(claims)).toString('base64url');
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(signingKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const legacy = input + '.' + Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input))).toString('base64url');
    expect(await check(legacy)).toEqual({ authenticated: false });
    expect((await request('/auth/refresh', legacy, {})).status).toBe(401);
  });
  it.each(['https://attacker.test/', 'https://noitamap.test/assets/evil.html', 'https://noitamap.test/guess/twitch-callback.html', 'https://noitamap.test/guess/'])('rejects unsafe or nonce-free OAuth return: %s', async redirect => {
    if (!redirect.endsWith('/guess/')) redirect += '?auth_nonce=' + 'a'.repeat(64);
    expect((await request('/auth/twitch/login?redirect=' + encodeURIComponent(redirect))).status).toBe(400);
    expect(providerFetch).not.toHaveBeenCalled();
  });
  it('limits expensive operations in the existing invocation and keeps disabled dev environments closed', async () => {
    env.AUTH_ENABLED = 'false'; expect((await request('/auth/check')).status).toBe(503);
    env.AUTH_ENABLED = 'true'; env.AUTH_RATE_LIMIT = { limit: async () => ({ success: false }) };
    expect((await request('/auth/check')).status).toBe(429); expect(providerFetch).not.toHaveBeenCalled();
  });
  it('accepts the one-time setup key only in a POST header and binds its cookie to the host', async () => {
    expect((await request('/auth/twitch/broadcaster-setup', undefined, {})).status).toBe(404);
    const setupKey = 'test-only-setup-key-with-at-least-thirty-two-characters'; env.TWITCH_SETUP_KEY = secret(setupKey);
    expect((await request('/auth/twitch/broadcaster-setup?key=' + setupKey)).status).toBe(405);
    expect((await request('/auth/twitch/broadcaster-setup?key=' + setupKey, undefined, {})).status).toBe(403);
    const response = await worker.fetch(new Request('https://auth.test/auth/twitch/broadcaster-setup', { method: 'POST', headers: { 'X-Noitamap-Setup-Key': setupKey } }), env);
    expect(response.status).toBe(200);
    expect(response.headers.get('Set-Cookie')).toMatch(/^__Host-noitamap_oauth_state=/);
    expect(response.headers.get('Set-Cookie')).toContain('Path=/');
    expect(response.headers.get('Set-Cookie')).toContain('Secure');
    expect(await response.text()).not.toContain(setupKey);
  });
  it('encrypts legacy broadcaster KV data during maintenance without returning credentials', async () => {
    const state = { accessToken: 'private-access', accessTokenExpiresAt: Date.now() + 3600000, refreshToken: 'private-refresh' };
    let stored = JSON.stringify(state); env.TWITCH_TOKEN_STORE = { get: async () => stored, put: async (_key: string, value: string) => { stored = value; } };
    await worker.scheduled({}, env);
    expect(stored).toMatch(/^c2\.1\./); expect(stored).not.toContain('private-refresh');
    const { decryptCredential } = await import('../workers/noitamap-auth/src/crypto');
    expect(JSON.parse((await decryptCredential(stored, { key: 'local-only-separate-provider-credential-key', id: '1' }))!)).toEqual(state);
  });
});
