/** Run on an existing machine outside the game Worker, using Node 22.18+.
 * Default is a read-only report. --apply writes the D1 snapshot, public JSON and selected edge rule. */
import { writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { MINUTE, WORKER_FREE_REQUESTS } from '../src/capacity-policy.ts';
import { observe, refreshCapacity } from './capacity-core.mjs';
export { usageQuery, observe, edgeExpression } from './capacity-core.mjs';

const heartbeat = MINUTE;
const identifier = /^[a-f0-9]{32}$/;
const iso = t => new Date(t).toISOString();
async function publishFile(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = path + '.' + crypto.randomUUID() + '.tmp';
  await writeFile(tmp, JSON.stringify(value) + '\n', { encoding: 'utf8', mode: 0o644 });
  await rename(tmp, path);
}
export async function refresh(config, apply, now = Date.now()) {
  if (!apply) {
    const s = await observe(config.account, config.script, config.analytics, now);
    console.log(JSON.stringify({
      measuredThrough: iso(s.measured_through),
      accountRequests: s.used_requests,
      freeDailyLimit: WORKER_FREE_REQUESTS,
      projectedBackgroundRequests: s.background_requests,
      peakPerMinute: s.peak_per_minute,
    }));
    return;
  }
  const status = await refreshCapacity(config, { now, publish: value => publishFile(config.path, value) });
  console.log(JSON.stringify({ state: status.state, checkAt: iso(status.retryAt) }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const apply = process.argv.includes('--apply'),
    watch = process.argv.includes('--watch');
  const config = {
    account: process.env.CLOUDFLARE_ACCOUNT_ID,
    db: process.env.GUESSR_DATABASE_ID,
    script: 'noitamap-guessr',
    analytics: process.env.GUESSR_ANALYTICS_TOKEN,
    control: process.env.GUESSR_CAPACITY_DB_TOKEN,
    path: process.env.GUESSR_PUBLIC_STATUS_FILE,
    host: process.env.GUESSR_API_HOST || 'guessr-api.sage-data.xyz',
    zone: process.env.GUESSR_ZONE_ID,
    ruleset: process.env.GUESSR_RULESET_ID,
    rule: process.env.GUESSR_START_RULE_ID,
    edgeToken: process.env.GUESSR_EDGE_TOKEN,
  };
  if (!identifier.test(config.account || '') || !config.analytics)
    throw Error('Set CLOUDFLARE_ACCOUNT_ID and GUESSR_ANALYTICS_TOKEN (Account Analytics Read).');
  if (
    apply &&
    (!config.db ||
      !config.control ||
      !config.path ||
      !config.edgeToken ||
      ![config.zone, config.ruleset, config.rule].every(v => identifier.test(v || '')))
  )
    throw Error(
      'Live protection requires the Guessr D1 binding, a published static status path, and the designated start-only Cloudflare edge rule.'
    );
  do {
    try {
      await refresh(config, apply);
    } catch (error) {
      console.error(error.message);
      if (!watch) {
        process.exitCode = 1;
        break;
      }
    }
    if (watch) await delay(heartbeat);
  } while (watch);
}
