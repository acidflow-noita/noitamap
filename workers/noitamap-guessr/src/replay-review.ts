/** This data stays in the room and is excluded from game snapshots. */
export interface PlayerReview {
  audit: {
    connections: number;
    pins: Record<number, number[][]>;
    truncated?: true;
  };
}

export interface GrantReview {
  views: number[][];
  truncated?: true;
}

/** A browser can misreport its form factor. This hint never affects game rules. */
export function formFactor(headers: Headers): 'mobile' | 'tablet' | 'desktop' | undefined {
  const ua = (headers.get('User-Agent') ?? '').slice(0, 512);
  if (/iPad|Tablet|Kindle|Silk\//i.test(ua)) return 'tablet';
  if (headers.get('Sec-CH-UA-Mobile') === '?1' || /iPhone|iPod|Mobile/i.test(ua)) return 'mobile';
  if (/Android/i.test(ua)) return 'tablet';
  if (/Windows NT|Macintosh|X11|CrOS/i.test(ua)) return 'desktop';
}
