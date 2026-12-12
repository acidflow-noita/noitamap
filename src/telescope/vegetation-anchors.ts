/**
 * Pyramid ceiling vegetation, before scene stamps and cell simulation.
 * Derived from Noita 9dbd52c (i386) and data/biome/pyramid.xml, lines 148–183.
 * The addresses below identify the native rules. No art or game code is
 * embedded. The repository's license applies, see LICENSE.
 */
const F = Math.fround;
const CHUNK = 512;
const MODULUS = 2147483647;
const components = [
  { seed: 1248, width: F(110.123), probability: F(0.24571) },
  { seed: 4575, width: F(11.123), probability: F(0.54571) },
];
const radiusLow = F(0.146757), radiusSpan = F(F(0.635286) - radiusLow);

/** The first grid draw (+0x30), distinct from the surface height phase
 * (+0x48). MINSTD ctor 0x44d070 then one draw at 0x87a9a6–0x87aa54. */
function vegetationPhase(seed: number): number {
  let n = seed >>> 0;
  if (n >= MODULUS) n = Math.trunc(n / 2);
  for (let i = 0; i < 2; i++) n = (n * 16807) % MODULUS || MODULUS;
  return F(F(F(n * 4.656612875e-10) * 9999) + 1);
}

const floatBits = (bits: number) => new Float32Array(Uint32Array.of(bits).buffer)[0];
const inv71 = floatBits(0x3c66c2b4);
const probabilityScale = floatBits(0x3a84cd4e);
const positionScale = floatBits(0x3a89ce48);
const radiusScale = floatBits(0x3aa32fcf);
const fraction = (n: number) => n - Math.floor(n);

/** 0x86d560 emits one candidate per successful noise interval. The scalar
 * probability hash uses 69, while the vector hash at 0x86fe30 takes 1612
 * as its second coordinate. The two inputs deliberately differ. */
export function pyramidCeilingColumns(seed: number, x0: number): number[] {
  const phase = vegetationPhase(seed) * 0.002401;
  const columns = new Set<number>();
  for (const component of components) {
    const offset = phase * component.seed;
    for (let x = x0; x < x0 + CHUNK; x += component.width) {
      const index = Math.floor(F((offset + x) / component.width));
      const u = index - Math.floor(F(index * inv71)) * 71 + 26;
      const square = F(u * u);
      if (fraction(F(F(square * (161 + 69) ** 2) * probabilityScale)) >= component.probability) continue;
      const base = F(square * (161 + 1612 % 71) ** 2);
      const position = fraction(F(base * positionScale));
      const radius = F(F(radiusSpan * fraction(F(base * radiusScale))) + radiusLow);
      const center = F(index + F(radius + F(F(1 - 2 * radius) * position)));
      if (center === 0) continue;
      const column = Math.trunc(center * component.width - offset);
      if (column >= x0 && column < x0 + CHUNK) columns.add(column);
    }
  }
  // Both XML entries emit the same material. The row scan tests a matching
  // column once, even if both components proposed the same integer x.
  return [...columns].sort((a, b) => a - b);
}

type CellTest = (worldX: number, worldY: number) => boolean;

/** Supply one physical chunk's absolute pixel origin and pre-scene terrain.
 * No halo is needed. isPyramidAt must use the wobbled biome lookup.
 * 0x73b3ee–0x73b550 initializes the chunk. 0x73b748–0x73b8de checks air
 * below a solid cell, in row order. A later successful hit replaces the
 * previous anchor for the same column. The biome check is AFTER the draw. */
export function pyramidCeilingAnchors(
  seed: number, x0: number, y0: number, solidAt: CellTest, isPyramidAt: CellTest,
): { x: number; y: number }[] {
  if (!isPyramidAt(x0 + CHUNK / 2, y0 + CHUNK / 4)) return [];
  const columns = pyramidCeilingColumns(seed, x0);
  const above = new Uint8Array(columns.length);
  const selected = new Uint16Array(columns.length);
  let initial = (y0 + 2) * x0 * (x0 - 3) * y0 + 1;
  while (initial >= MODULUS) initial *= 0.5;
  let state = Math.trunc(initial) ^ 12;
  for (let row = 0; row < CHUNK - 2; row++) {
    const y = y0 + row;
    for (let i = 0; i < columns.length; i++) {
      const x = columns[i];
      const solid = solidAt(x, y);
      if (!solid && above[i]) {
        state = (Math.imul(state, 214013) + 2531011) >>> 0;
        const draw = F(((state >>> 16) & 32767) / 32767);
        if (draw < F(0.33) && isPyramidAt(x, y)) selected[i] = row;
      }
      above[i] = solid ? 1 : 0;
    }
  }
  const result = [];
  for (let i = 0; i < columns.length; i++) {
    if (selected[i]) result.push({ x: columns[i], y: y0 + selected[i] });
  }
  return result;
}
