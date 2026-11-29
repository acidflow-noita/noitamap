type Fetcher = typeof fetch;
const helix = 'https://api.twitch.tv/helix/chat/color';
const tokens = new Map<string, { value: string; until: number }>();
const colors = new Map<string, { value: string | null; until: number }>();

async function appToken(clientId: string, clientSecret: () => Promise<string | null | undefined>, fetcher: Fetcher, now: number) {
  const cached = tokens.get(clientId);
  if (cached && cached.until > now) return cached.value;
  const secret = await clientSecret();
  if (!secret) return;
  const response = await fetcher('https://id.twitch.tv/oauth2/token', {
    method: 'POST', body: new URLSearchParams({ client_id: clientId, client_secret: secret, grant_type: 'client_credentials' }),
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) { await response.body?.cancel(); return; }
  const data = await response.json() as { access_token?: string; expires_in?: number };
  if (!data.access_token || !Number.isFinite(data.expires_in) || data.expires_in! <= 0) return;
  tokens.set(clientId, { value: data.access_token, until: now + Math.max(0, data.expires_in! - 60) * 1000 });
  return data.access_token;
}

/** Twitch accepts up to 100 IDs. A returned null means Twitch explicitly reported no chosen color. */
export async function verifiedChatColors(ids: string[], clientId: string, userToken: string | undefined,
  clientSecret: () => Promise<string | null | undefined>, fetcher: Fetcher = fetch, now = Date.now()) {
  const palette: Record<string, string | null> = {};
  if (!clientId || ids.length > 100 || ids.some(id => !/^\d{1,30}$/.test(id))) return palette;
  const missing = new Set<string>();
  for (const id of ids) {
    const entry = colors.get(clientId + '/' + id);
    if (entry) palette[id] = entry.value;
    if (!entry || entry.until <= now) missing.add(id);
  }
  if (!missing.size) return palette;
  const url = new URL(helix);
  for (const id of missing) url.searchParams.append('user_id', id);
  const request = (token: string) => fetcher(url.href, {
    headers: { Authorization: 'Bearer ' + token, 'Client-Id': clientId }, signal: AbortSignal.timeout(3000),
  });
  try {
    let response = userToken ? await request(userToken) : undefined;
    if (!response || response.status === 401 || response.status === 403) {
      await response?.body?.cancel();
      const token = await appToken(clientId, clientSecret, fetcher, now);
      if (!token) return palette;
      response = await request(token);
      if (response.status === 401) tokens.delete(clientId);
    }
    if (!response.ok) { await response.body?.cancel(); return palette; }
    const data = await response.json() as { data?: { user_id: string; color: string }[] };
    for (const row of data.data ?? []) {
      if (!missing.has(row.user_id) || typeof row.color !== 'string' || row.color && !/^#[\da-f]{6}$/i.test(row.color)) continue;
      const value = row.color.toUpperCase() || null;
      palette[row.user_id] = value;
      const key = clientId + '/' + row.user_id;
      if (colors.size >= 4096 && !colors.has(key)) colors.delete(colors.keys().next().value!);
      colors.set(key, { value, until: now + 15 * 60_000 });
    }
  } catch { /* A temporary Twitch failure preserves the last verified color. */ }
  return palette;
}

export async function verifiedChatColor(userId: string, clientId: string, userToken: string | undefined,
  clientSecret: () => Promise<string | null | undefined>, fetcher: Fetcher = fetch, now = Date.now()) {
  return (await verifiedChatColors([userId], clientId, userToken, clientSecret, fetcher, now))[userId] ?? undefined;
}
