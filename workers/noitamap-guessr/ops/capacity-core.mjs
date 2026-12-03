import { DAY_MS, MINUTE, MAX_AGE, utcStart, disposition } from '../src/capacity-policy.ts';

import { cf, sql } from './cloudflare-api.mjs';
const iso = t => new Date(t).toISOString();
const identifier = /^[a-f0-9]{32}$/;
export function usageQuery(account, script, now) {
  if (!identifier.test(account) || !/^[-a-z0-9_]+$/.test(script)) throw Error('Invalid account ID or Worker name.');
  const day = utcStart(now),
    through = Math.max(day, Math.floor(now / MINUTE) * MINUTE - 2 * MINUTE);
  const range = (from, until) =>
    'datetime_geq:' + JSON.stringify(iso(from)) + ',datetime_lt:' + JSON.stringify(iso(until));
  const sum = (label, from, until) =>
    label + ':workersInvocationsAdaptive(limit:1,filter:{' + range(from, until) + '}){sum{requests}}';
  const latest = sum('lastHour', through - 60 * MINUTE, through);
  const peak =
    'peak:workersInvocationsAdaptive(limit:1,filter:{' +
    range(through - 60 * MINUTE, through) +
    '},orderBy:[sum_requests_DESC]){dimensions{datetimeMinute} sum{requests}}';
  const fields = [peak, latest, sum('remainderYesterday', through - DAY_MS, day)];
  if (through > day) fields.push(sum('today', day, through));
  return {
    day,
    through,
    query: '{viewer{accounts(filter:{accountTag:' + JSON.stringify(account) + '}){' + fields.join(' ') + '}}}',
  };
}
export async function observe(account, script, token, now = Date.now()) {
  const { day, through, query } = usageQuery(account, script, now);
  const response = await cf('/graphql', token, { method: 'POST', body: JSON.stringify({ query }) });
  const accounts = response.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || accounts.length !== 1) throw Error('No authorized account usage measurement.');
  const n = key => {
    const rows = accounts[0][key];
    if (!Array.isArray(rows) || rows.length > 1) throw Error('Incomplete usage measurement.');
    const value = rows.length ? rows[0]?.sum?.requests : 0;
    if (!Number.isSafeInteger(value) || value < 0) throw Error('Invalid usage measurement.');
    return value;
  };
  return {
    day_start: day,
    measured_through: through,
    checked_at: now,
    used_requests: through === day ? 0 : n('today'),
    background_requests: Math.max(
      n('remainderYesterday'),
      Math.ceil((n('lastHour') * (day + DAY_MS - now)) / (60 * MINUTE))
    ),
    peak_per_minute: n('peak'),
  };
}
export const startPaths = ['/api/streams/sessions', '/api/games/sessions', '/api/attempts/new'];
export function edgeExpression(host) {
  if (!/^[a-z0-9.-]+$/.test(host)) throw Error('Invalid game API hostname.');
  return (
    '(http.host eq ' +
    JSON.stringify(host) +
    ' and http.request.method in {"POST" "OPTIONS"} and http.request.uri.path in {' +
    startPaths.map(x => JSON.stringify(x)).join(' ') +
    '})'
  );
}
export async function startRule(config) {
  const base = '/zones/' + config.zone + '/rulesets/' + config.ruleset;
  const current = (await cf(base, config.edgeToken)).result?.rules?.find(rule => rule.id === config.rule);
  const expression = edgeExpression(config.host);
  if (current?.ref !== 'guessr_pause_game_starts' || current.action !== 'block' || current.expression !== expression)
    throw Error('The configured rule must match only new game starts on the Guessr API.');
  return current;
}
async function closeEdge(config, closed) {
  const current = await startRule(config);
  const expression = current.expression;
  const base = '/zones/' + config.zone + '/rulesets/' + config.ruleset;
  if ((current.enabled !== false) === closed) return;
  const update = {
    action: current.action,
    expression,
    ref: current.ref,
    description: current.description,
    enabled: closed,
  };
  for (const field of ['action_parameters', 'logging', 'ratelimit'])
    if (current[field]) update[field] = current[field];
  await cf(base + '/rules/' + config.rule, config.edgeToken, { method: 'PATCH', body: JSON.stringify(update) });
}

export async function capacityRow(config) {
  const [row] = await sql(config, 'SELECT * FROM guessr_capacity WHERE id=1');
  return row;
}

export function publicStatus(row, now) {
  const status = disposition(row, now);
  if (status.state !== 'open') return { ...status, validUntil: status.retryAt };
  const validUntil = Math.min(row.checked_at + MAX_AGE, row.measured_through + 2 * MAX_AGE, row.day_start + DAY_MS);
  if (validUntil <= now) {
    const retryAt = now + MINUTE;
    return { state: 'checking', retryAt, validUntil: retryAt };
  }
  return { ...status, validUntil };
}

async function measure(config, now) {
  const s = await observe(config.account, config.script, config.analytics, now);
  await sql(
    config,
    `UPDATE guessr_capacity SET day_start=?,measured_through=?,checked_at=?,used_requests=CASE WHEN day_start=? THEN max(used_requests,?) ELSE ? END,
    background_requests=?,peak_per_minute=? WHERE id=1 AND checked_at<=? AND measured_through<=?`,
    [
      s.day_start,
      s.measured_through,
      s.checked_at,
      s.day_start,
      s.used_requests,
      s.used_requests,
      s.background_requests,
      s.peak_per_minute,
      now,
      s.measured_through,
    ]
  );
  const current = await capacityRow(config);
  const status = publicStatus(current, Date.now());
  if (current?.checked_at > now) return { status, superseded: true };
  if (status.state === 'paused' && current.paused_until < status.retryAt)
    await sql(config, 'UPDATE guessr_capacity SET paused_until=? WHERE id=1 AND day_start=? AND checked_at=?', [
      status.retryAt,
      s.day_start,
      now,
    ]);
  return { status, superseded: false };
}

/** A newer observation owns the gate if two invocations overlap. */
export async function refreshCapacity(config, { now = Date.now(), publish, enforce = true } = {}) {
  let status;
  try {
    const result = await measure(config, now);
    status = result.status;
    if (result.superseded) return status;
  } catch (error) {
    console.error('Capacity update unavailable:', error.message);
    const current = await capacityRow(config).catch(() => null);
    if (current?.checked_at > now) return publicStatus(current, Date.now());
    status = publicStatus(current, Date.now());
  }
  // Publish a closure before blocking starts. Reopen the rule before announcing availability.
  if (status.state === 'open') {
    if (enforce) await closeEdge(config, false);
    if (publish) await publish(status);
  } else {
    try {
      if (publish) await publish(status);
    } finally {
      if (enforce) await closeEdge(config, true);
    }
  }
  return status;
}
