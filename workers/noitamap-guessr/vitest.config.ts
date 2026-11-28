import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { testGameKeys, signGameTicket } from '../../tests/helpers/game-ticket-keys';

const fixtureKey='local-private-clue-tests';
const {publicKey}=await testGameKeys(fixtureKey);
const {token}=await signGameTicket('twitch:clue-player','Player',fixtureKey);

export default defineConfig({
  plugins: [cloudflareTest({
    wrangler: { configPath: './wrangler.jsonc' },
    remoteBindings: false,
    miniflare: {
      bindings: { GAME_CAPACITY_GUARD: 'fixture', STREAM_IMAGE_ROOT: '/images', STREAM_SIGNING_SECRET: 'runtime-test-socket-key-never-used-in-production',
        GAME_TICKET_PUBLIC_KEY:publicKey, FIXTURE_DAILY_TICKET:token },
      outboundService(request) {
        const url=new URL(request.url);
        if(url.origin==='https://a1b2c3d4.noitaguessr-tiles.pages.dev' && /^\/images\/[ab]{32}\.webp$/.test(url.pathname)){
          const image=url.pathname.startsWith('/images/a')?'UklGRi4AAABXRUJQVlA4TCIAAAAv/8F/AAfQjkZ0pf8BgUCyv/cMRfQ/4z//+c9//vOf//wf'
            :'UklGRi4AAABXRUJQVlA4TCIAAAAv/8F/AAdQs2pVrv8BgUCyv/cMRfQ/4z//+c9//vOf//wf';
          return new Response(Buffer.from(image,'base64'),{headers:{'Content-Type':'image/webp'}});
        }
        return new Response(null,{status:404});
      }
    },
  })],
  test: {
    // Keep runtime tests out of the repository's Node-only Vitest 3 suite.
    include: ['test/**/*.runtime.ts'],
    fileParallelism: false,
  },
});
