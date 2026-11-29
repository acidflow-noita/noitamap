import { expect, it, vi } from 'vitest';
import { verifiedChatColor } from '../workers/noitamap-auth/src/twitch-chat-color';

it('reads the official color with an app token when the player token is absent, and reuses it across player lookups', async () => {
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    const target = new URL(String(url));
    if (target.pathname === '/oauth2/token') return Response.json({ access_token: 'test-app', expires_in: 3600 });
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test-app');
    return Response.json({ data: [{ user_id: target.searchParams.get('user_id'), color: '#1e90ff' }] });
  });
  const secret = async () => 'test-secret';
  expect(await verifiedChatColor('200', 'app-test', undefined, secret, fetcher)).toBe('#1E90FF');
  expect(await verifiedChatColor('201', 'app-test', undefined, secret, fetcher)).toBe('#1E90FF');
  expect(await verifiedChatColor('200', 'app-test', undefined, secret, fetcher)).toBe('#1E90FF');
  expect(fetcher).toHaveBeenCalledTimes(3);
});
it('preserves a known color on a temporary outage and accepts Twitch explicitly clearing the color', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: [{ user_id: '200', color: '#123456' }] }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ data: [{ user_id: '200', color: '' }] }));
  const secret = async () => null;
  expect(await verifiedChatColor('200', 'cached-test', 'user', secret, fetcher, 1)).toBe('#123456');
  expect(await verifiedChatColor('200', 'cached-test', 'user', secret, fetcher, 1000000)).toBe('#123456');
  expect(await verifiedChatColor('200', 'cached-test', 'user', secret, fetcher, 1000001)).toBeUndefined();
});

it('uses a changed Twitch color on the next player lookup after the color cache expires', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: [{ user_id: '214', color: '#ffffff' }] }))
    .mockResolvedValueOnce(Response.json({ data: [{ user_id: '214', color: '#1e90ff' }] }));
  const lookup = (at: number) => verifiedChatColor('214', 'change-test', 'user', async () => null, fetcher, at);
  expect(await lookup(1)).toBe('#FFFFFF');
  expect(await lookup(60_000)).toBe('#FFFFFF');
  expect(await lookup(15 * 60_000 + 1)).toBe('#1E90FF');
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('batches archived players, preserves explicit clears, and only requests uncached IDs', async () => {
  const { verifiedChatColors } = await import('../workers/noitamap-auth/src/twitch-chat-color');
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    if (String(url).includes('/oauth2/token')) return Response.json({access_token:'app',expires_in:3600});
    const ids = new URL(String(url)).searchParams.getAll('user_id');
    return Response.json({data: ids.map(id => ({user_id:id,color:id === '1' ? '' : '#00ff00'}))});
  });
  const get = (ids:string[]) => verifiedChatColors(ids, 'archive-test', undefined, async () => 'test', fetcher, 1000);
  expect(await get(['1','2'])).toEqual({'1':null,'2':'#00FF00'});
  expect(await get(['2','3'])).toEqual({'2':'#00FF00','3':'#00FF00'});
  expect(new URL(String(fetcher.mock.calls[2][0])).searchParams.getAll('user_id')).toEqual(['3']);
  expect(await get(Array(101).fill('1'))).toEqual({});
  expect(fetcher).toHaveBeenCalledTimes(3);
});
