import { gzipSync } from 'node:zlib';

// NSP2 stores byte offsets relative to the end of the padded JSON header.
// Group similar blocks inside gzip's 32 KiB window without reordering
// scenes, changing image bytes, or invalidating the current cache identity.
export function groupSceneBlocks(pack) {
  const source = Buffer.from(pack.buffer, pack.byteOffset, pack.byteLength);
  if (source.length < 12 || source.readUInt32LE(0) !== 0x3250534e) return source;
  const header = source.readUInt32LE(4), start = 12 + header;
  if (start + source.readUInt32LE(8) !== source.length) return source;

  const metadata = JSON.parse(source.toString('utf8', 12, start));
  const blocks = new Map();
  function collect(record, kind) {
    for (const [name, value] of Object.entries(record)) {
      if (!value || typeof value !== 'object') continue;
      if (!value.$bytes) { collect(value, name); continue; }
      const [offset, size] = value.$bytes;
      if (size === 0) continue; // An empty buffer can share the following offset.
      const group = record.encoding === 'palette-runs' ? 0 : record.encoding === 'runs' ? 1 :
        kind === 'flat' ? 2 : 3;
      const block = blocks.get(offset) ?? {
        offset, size, group, width: record.width ?? 0, height: record.height ?? 0, references: [],
      };
      if (block.size !== size) throw Error('Inconsistent scene byte range');
      block.references.push(value.$bytes);
      blocks.set(offset, block);
    }
  }
  collect(metadata);
  const sorted = [...blocks.values()].sort((a, b) =>
    a.group - b.group || a.width - b.width || a.height - b.height || a.size - b.size);
  const output = Buffer.alloc(source.length);
  let position = 0;
  for (const { offset, size, references } of sorted) {
    source.copy(output, start + position, start + offset, start + offset + size);
    for (const range of references) range[0] = position;
    position += Math.ceil(size / 4) * 4;
  }
  if (start + position !== source.length) return source;
  // Existing cached packs must remain usable with the same byte count.
  const json = Buffer.from(JSON.stringify(metadata));
  if (json.length > header) return source;
  source.copy(output, 0, 0, 12);
  output.fill(32, 12, start);
  json.copy(output, 12);
  return output;
}

export function compressScenePack(pack) {
  const original = gzipSync(pack, { level: 9 });
  const grouped = gzipSync(groupSceneBlocks(pack), { level: 9, memLevel: 6 });
  return grouped.length < original.length ? grouped : original;
}
