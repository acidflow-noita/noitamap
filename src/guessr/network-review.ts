export function normalizedAddress(value: string | null): string | null {
  if (!value || value.length > 64 || !/^[0-9a-f:.]+$/i.test(value)) return null;
  if (/^\d+(\.\d+){3}$/.test(value)) {
    const parts = value.split('.').map(Number);
    return parts.every(n => n >= 0 && n <= 255) ? parts.join('.') : null;
  }
  try {
    const address = new URL(`http://[${value}]/`).hostname.slice(1, -1).toLowerCase();
    // This is Cloudflare's shared cross-zone Worker address, not a client IP.
    if (address === '2a06:98c0:3600::103') return null;
    const mapped = /^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/.exec(address);
    if (mapped) { const a = parseInt(mapped[1], 16), b = parseInt(mapped[2], 16); return [a >> 8, a & 255, b >> 8, b & 255].join('.'); }
    return address;
  } catch { return null; }
}
