import type { POITextTable } from './poi-text-index';

export type TextTable = ReturnType<POITextTable['finish']>;
export type TextReceipt = { revision: string; order: Uint8Array };
export type SavedText = TextReceipt & { table: TextTable };
export const textPart = 'search-text/v1';

// Feed SHA-256 the same JSON array without making a multi-megabyte string.
// Generated IDs are ASCII with no escapes. Budget two quotes and a comma
// per ID, plus one extra byte for the two brackets in place of a comma.
function orderBytes(ids: string[]) {
  const encoder = new TextEncoder();
  const batch = 512;
  if (ids.length < batch || !encoder.encodeInto) return encoder.encode(JSON.stringify(ids));
  let size = 1;
  for (const id of ids) {
    if (typeof id !== 'string') return encoder.encode(JSON.stringify(ids));
    size += id.length + 3;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (let i = 0; i < ids.length; i += batch) {
    const part = JSON.stringify(ids.slice(i, i + batch));
    const { read, written } = encoder.encodeInto(part, bytes.subarray(offset));
    // UTF-8 or JSON escapes can exceed the ASCII budget for custom IDs.
    if (read !== part.length) return encoder.encode(JSON.stringify(ids));
    // Replace the two adjacent closing/opening brackets with one comma.
    if (i) bytes[offset] = 44;
    offset += written - 1;
  }
  return bytes;
}

/** The immutable world owns the inventory. Its search labels also depend
 * on the build, map, locale and exact ordered IDs after user filtering. */
export async function identifySearchText(map: string, locale: string, pois: readonly { id: string }[],
  afterBuild?: Promise<void>) {
  if (!locale || !globalThis.crypto?.subtle) return;
  try {
    const ids = pois.map(p => p.id);
    if (afterBuild) await afterBuild;
    const bytes = orderBytes(ids);
    const order = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const build = typeof __BUILD_VERSION__ === 'string' ? __BUILD_VERSION__ : import.meta.url;
    return { revision: JSON.stringify([build, map, locale]), order };
  } catch { return; }
}

export function sameSearchText(saved: TextReceipt, key: TextReceipt) {
  return saved.revision === key.revision && saved.order.length === key.order.length &&
    key.order.every((byte, i) => byte === saved.order[i]);
}

export function validSearchText(saved: SavedText | undefined): saved is SavedText {
  if (!saved || typeof saved.revision !== 'string' || !(saved.order instanceof Uint8Array) ||
      saved.order.length !== 32) return false;
  const table = saved.table;
  if (!table || !(table.groups instanceof Int32Array) || !Array.isArray(table.texts) ||
      !table.texts.length || table.texts.length > table.groups.length) return false;
  for (const text of table.texts) if (typeof text !== 'string') return false;
  const groups = table.groups;
  for (let i = 0; i < groups.length; i++) if (groups[i] < -1 || groups[i] >= table.texts.length) return false;
  return true;
}
