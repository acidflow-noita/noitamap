import { env } from 'cloudflare:workers';
import schema from '../migrations/0015_stream_review_evidence.sql?raw';

export async function installEvidence() {
  for (const statement of schema.replace(/^\s*--.*$/gm, '').trim().split(/;\s*(?=CREATE |INSERT INTO stream_review_usage|$)/)) {
    if (statement.trim()) await env.DB.prepare(statement).run();
  }
}

export async function testReviewer() {
  const { publicKey, privateKey } = await crypto.subtle.generateKey({
    name: 'RSA-OAEP', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
  }, true, ['encrypt', 'decrypt']);
  const spki = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('spki', publicKey))));
  return { spki, privateKey, publicKey };
}

export interface TestBox {
  game_id: string;
  player_id: string;
  slot: number;
  expires_at: number;
  envelope: string;
}
const bytes = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
export async function openBox(privateKey: CryptoKey, row: TestBox) {
  const [v, wrapped, iv, ciphertext] = row.envelope.split('.');
  if (v !== 'v1') throw Error('Unsupported envelope');
  const dataKey = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, bytes(wrapped));
  const key = await crypto.subtle.importKey('raw', dataKey, 'AES-GCM', false, ['decrypt']);
  const additionalData = new TextEncoder().encode(JSON.stringify([
    'guessr-review-v1', row.game_id, row.player_id, row.slot, row.expires_at,
  ]));
  const body = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(iv), additionalData }, key, bytes(ciphertext));
  return JSON.parse(new TextDecoder().decode(body));
}
