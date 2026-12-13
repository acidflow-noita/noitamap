const encoder = new TextEncoder();

// Cache only the operator's public key. Reject private material and other
// algorithms. A missing or malformed key never enables plaintext storage.
let cached: { value: string; key: Promise<CryptoKey | undefined> } | undefined;
export function reviewKey(value?: string): Promise<CryptoKey | undefined> {
  if (!value || value.length > 1024 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(value)) return Promise.resolve(undefined);
  if (cached?.value === value) return cached.key;
  const key = (async () => {
    const spki = Uint8Array.from(atob(value), c => c.charCodeAt(0));
    const result = await crypto.subtle.importKey('spki', spki, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
    const bits = (result.algorithm as RsaHashedKeyAlgorithm).modulusLength;
    return bits === 3072 || bits === 4096 ? result : undefined;
  })().catch(() => undefined);
  cached = { value, key };
  return key;
}

function base64(bytes: Uint8Array) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
}

/** One fresh data key per row. Bind the ciphertext to its game, player,
 * slot and expiry so copying a record to a different row invalidates it. */
export async function sealEvidence(publicKey: CryptoKey, game: string, player: string, slot: number,
  expires: number, payload: unknown): Promise<string> {
  const bytes = encoder.encode(JSON.stringify(payload));
  if (bytes.length > 70 * 1024) throw Error('Review record exceeds its budget');
  const aad = encoder.encode(JSON.stringify(['guessr-review-v1', game, player, slot, expires]));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const raw = crypto.getRandomValues(new Uint8Array(32));
  try {
    const [key, wrapped] = await Promise.all([
      crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']),
      crypto.subtle.encrypt({ name: 'RSA-OAEP' }, publicKey, raw),
    ]);
    const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, bytes);
    return ['v1', base64(new Uint8Array(wrapped)), base64(iv), base64(new Uint8Array(body))].join('.');
  } finally { raw.fill(0); bytes.fill(0); }
}
