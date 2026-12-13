import type { PrivatePlayerReview } from '../../../src/guessr/network-review';

/** A browser can misreport its form factor. These hints never affect game rules. */
export interface JoinHints {
  deviceHint?: 'mobile' | 'tablet' | 'desktop';
  countryGroup?: string;
}

export interface PlayerReview extends PrivatePlayerReview {
  joinedFrom?: JoinHints;
  firstPinMs?: Record<number, number>;
}

export interface GrantReview {
  firstPaidMs: number;
  widest?: number;
  widestMs?: number;
}

function formFactor(headers: Headers): JoinHints['deviceHint'] {
  const ua = (headers.get('User-Agent') ?? '').slice(0, 512);
  if (/iPad|Tablet|Kindle|Silk\//i.test(ua)) return 'tablet';
  if (headers.get('Sec-CH-UA-Mobile') === '?1' || /iPhone|iPod|Mobile/i.test(ua)) return 'mobile';
  if (/Android/i.test(ua)) return 'tablet';
  if (/Windows NT|Macintosh|X11|CrOS/i.test(ua)) return 'desktop';
}

/** The edge supplies the country. A random game key prevents matching the
 * group across games. Never retain the original country or browser string. */
export async function joinHints(request: Request, gameKey: string): Promise<JoinHints> {
  const hints: JoinHints = { deviceHint: formFactor(request.headers) };
  const country = request.cf?.country;
  if (typeof country !== 'string' || !/^[A-Z]{2}$/.test(country) || country === 'XX' ||
      !/^[a-f0-9]{64}$/.test(gameKey)) return hints;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(gameKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = await crypto.subtle.sign('HMAC', key, encoder.encode('guessr-country-v1\n' + country));
  hints.countryGroup = Array.from(new Uint8Array(digest, 0, 8), b => b.toString(16).padStart(2, '0')).join('');
  return hints;
}

/** Explicit allowlist. The live player's network tags, other rounds and
 * full timestamps must never be copied into the replay archive. */
export function roundReview(player: PlayerReview | undefined, round: number, grant?: GrantReview) {
  const review = {
    deviceHint: player?.joinedFrom?.deviceHint,
    countryGroup: player?.joinedFrom?.countryGroup,
    firstPinMs: player?.firstPinMs?.[round],
    firstPaidMs: grant?.firstPaidMs,
    widest: grant?.widest,
    widestMs: grant?.widestMs,
  };
  return Object.values(review).some(value => value !== undefined) ? review : undefined;
}
