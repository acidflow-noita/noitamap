// Stable leg IDs for the marker cache and baked worlds. Distances are
// fractions of IKLimbComponent.length. The static variants share an origin.
export const directions = 20;
export const extensions = [.12, .19, .28, .38, .49, .63, .80, .94];

// IKLimbSystem (dev build 2025-01-25, 00c4bb50 and 00c4b890). The
// two equal circles are centered at 1/4 and 3/4 of the root-to-foot line.
// The map uses the settled side. During motion the game interpolates it.
export function limbJoint(length, x, y, side = x < 0 ? 1 : 0, extra = 2) {
  const d = Math.hypot(x, y);
  if (!d) return [extra, 0];
  const bend = (2 * side - 1) * Math.sqrt(Math.max(0, length * length - d * d)) / 4;
  return [x * .5 + (extra * x - bend * y) / d, y * .5 + (extra * y + bend * x) / d];
}

export function legShape(slot, extension, length) {
  const angle = (slot + .5) * (2 * Math.PI / directions);
  const x = Math.cos(angle) * extension * length, y = Math.sin(angle) * extension * length;
  return [...limbJoint(length, x, y), x, y];
}

// Build only. Round the tip away from the body so the last occupied
// texel, including a left-facing tip, stays on the near side of a wall.
export function contactTable(lengths) {
  return lengths.map(length => Array.from({ length: directions * extensions.length }, (_, code) => {
    const joint = legShape(Math.floor(code / extensions.length), extensions[code % extensions.length], length);
    return joint.map((p, i) => Math.round((i < 2 ? p : Math.sign(p) * Math.ceil(Math.abs(p))) * 25.6));
  }));
}

// A thin foot can lose its last texel during rotation. Measure the painted
// endpoint, and the range of whole-pixel shifts that keep the other end
// on the body. Preserve the original limb pixels and the spawn anchor.
export function footTable(sprites) {
  const byName = new Map(sprites.map(s => [s.key, s]));
  const rays = Array.from({ length: directions }, (_, slot) => {
    const [, , x, y] = legShape(slot, 1, 1);
    const scale = 256 / Math.max(Math.abs(x), Math.abs(y));
    return [Math.round(x * scale), Math.round(y * scale)];
  });
  const tips = {};
  for (const { key, lukki } of sprites) {
    if (!lukki) continue;
    const [length] = lukki, body = byName.get(key + '/body');
    const positions = [], tucked = [];
    for (const [slot, [u, v]] of rays.entries()) for (const [step, reach] of extensions.entries()) {
      const leg = byName.get(key + '/' + (slot * extensions.length + step));
      const [kx, ky, x, y] = legShape(slot, reach, length);
      let tip = Infinity, footX, footY, root = Infinity, rootX, rootY;
      for (let j = 0; j < leg.height; j++) for (let i = 0; i < leg.width; i++) {
        if (!leg.data[(j * leg.width + i) * 4 + 3]) continue;
        const dx = i - leg.xmlData.offset_x, dy = j - leg.xmlData.offset_y;
        const dist = (dx + .5 - x) ** 2 + (dy + .5 - y) ** 2;
        if (dist < tip) { tip = dist; footX = dx; footY = dy; }
        const d = (dx + .5) ** 2 + (dy + .5) ** 2;
        if (d < root) { root = d; rootX = dx; rootY = dy; }
      }
      function attached(sx, sy) {
        const i = rootX + body.xmlData.offset_x + sx, j = rootY + body.xmlData.offset_y + sy;
        return i >= 0 && j >= 0 && i < body.width && j < body.height &&
          body.data[(j * body.width + i) * 4 + 3] && Math.hypot(footX + sx, footY + sy) <= length;
      }
      // A blocked spider may have only its spawn pocket to fold a leg
      // into. Store the shortest connected pose with the foot at the rim.
      if (!step) {
        const radius = lukki[3] || 0;
        let best = Infinity, px = 0, py = 0;
        for (let j = -radius; j <= radius; j++) for (let i = -radius; i <= radius; i++) {
          if (!attached(i, j)) continue;
          const foot = Math.hypot(footX + i, footY + j);
          if (foot >= radius) continue;
          const score = Math.max(0, Math.hypot(kx + i, ky + j) + 3 - radius) + radius - foot;
          if (score < best) { best = score; px = i; py = j; }
        }
        tucked.push(px, py);
      }
      positions.push(footX, footY);
      for (const [dx, dy] of [[u, v], [256, 0], [0, 256]]) {
        for (const sign of [-1, 1]) {
          let n = 0;
          while (Math.abs(n) < 15 && attached((dx * (n + sign) + 128) >> 8, (dy * (n + sign) + 128) >> 8)) n += sign;
          positions.push(n);
        }
      }
    }
    tips[key] = positions.concat(tucked);
  }
  return { rays, tips };
}
