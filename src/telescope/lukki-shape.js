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
