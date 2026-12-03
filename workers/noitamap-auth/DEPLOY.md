# Deploy from a copied folder

For security v2, apply migrations and provision the new independent keys first,
as described in [README.md](README.md). Coordinate the client and Worker rollout;
copying the folder alone does not provision those resources.

The `noitamap-auth` folder contains its own game-ticket issuer and can be deployed
without the neighboring Guessr project. Copy `src/`, `migrations/`,
`wrangler.jsonc`, `package.json`, `package-lock.json` and `tsconfig.json`.
Also copy `check-cleanup.mjs`. Install dependencies on the destination machine
so its executable links match that system. Use Node.js 22.12.0 or later.
The lockfile pins Wrangler 4.160.1 with patched dependencies. The two required
binary install scripts are approved by exact package version in `package.json`.
Do not use `npm audit fix --force` or approve every dependency script.

On the Windows host, overwrite the matching files in
`C:\Users\Alex\Documents\git\Personal\noitamap\workers\noitamap-auth`.
Using the existing **primary account** login, run these PowerShell commands one
at a time and stop if a command fails:

```powershell
Set-Location 'C:\Users\Alex\Documents\git\Personal\noitamap\workers\noitamap-auth'
npm ci
npx wrangler d1 migrations apply ACCOUNT_DB --remote
npm run deploy
npm run deploy:dev
node .\check-cleanup.mjs
```

`npm ci` installs local dependencies; it does not deploy either Worker. The two
deploy commands upload production auth and the disabled dev configuration,
respectively. The migration command applies `0002_sessions.sql` if missing and
does nothing when it has already been applied. Keep the production keys already
created in Secrets Store; do not generate replacements during this file copy.

After deployment, the checker should report `productionAuthV2: true` and
`developmentAuthDisabled: true`. Legacy provider counts can remain nonzero until
scheduled migration at 05:17 UTC; this does not require a new login to the VM.
Keep the legacy provider key until migration is confirmed complete. Do not run
secret deletion commands while either deployment check is false.

For a build check without uploading, run `npm run deploy -- --dry-run`.

## Legacy credential inventory, December 3, 2026

The production audit covered every Worker version receiving traffic and both production and preview configurations for each Pages project.

| Account | Live Workers | Pages projects | Direct references to `JWT_SECRET_PROD` or the old `CF_API_TOKEN` store entry |
| --- | ---: | ---: | ---: |
| MAIN | 36 | 54 | 0 |
| ACID HELPER | 2 | 7 | 0 |

Both legacy entries still exist in MAIN Secrets Store and have the Workers scope. The production auth Worker reads its dedicated session-signing, credential-encryption and game-ticket keys. The Daily updater binds the local name `CF_API_TOKEN` to the store entry `NOITAMAP_SEED_DEPLOY_TOKEN`. Match the destination store and secret name when repeating this check.

GitLab's baker uses a protected `CLOUDFLARE_API_TOKEN` for publication. Guessr's publish step selects its own credentials. GitHub reported no deployment environments and no repository Actions secret with either legacy name in the map, Pro and Guessr repositories. The map repository inherits zero organization secrets. A personal account owns the other two repositories. A separate CI credential can still hold the same token value under a different name.

**Retirement decision.** No live Worker directly uses either legacy store entry. Keep the underlying Cloudflare deploy token active until its token ID has been compared with the credential used by the baker. Removing a store entry and revoking the API token inside it are separate operations. This inventory used binding metadata and CI source only.
Keep `.env` and `.dev.vars` files, plus the `.wrangler` and `node_modules`
directories, out of the transfer archive. Production secrets remain in Cloudflare.

## Guessr hard-puzzle poll

Apply `0003_guessr_polls.sql` to `ACCOUNT_DB` on the primary account and deploy the production auth Worker. This prepares voting without starting the clock.

After verifying that deployment, set `opensAt` in `public/guessr/polls/hard-puzzles-v1/window.json` to the announced UTC opening time in Unix seconds and deploy the dynamic map before that time. A null value keeps the invitation hidden. The banner reads the schedule from the site build. On the first ballot request the Worker reads that first-party file and registers the same window in D1. It closes exactly 259,200 seconds after opening. The unique poll ID keeps later requests from reopening or extending it.

Visitors can read the examples. A registered Twitch or Patreon site session can cast one final vote, including a free account. After the deadline the ballot returns aggregate totals. Individual choices are visible only to the signed-in voter and database administrators.
