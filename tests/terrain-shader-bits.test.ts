import { createHash } from 'node:crypto';
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { compactTerrainNoise, correctEdgeMaterialTypes, correctTerrainShaderBits, POLKA_FLOAT_BITS, TOPOLOGY_WARP_FLOAT_BITS, standaloneTerrainShaders, shareTerrainMaterialResolve } from "../build_scripts/vite-terrain-shaders";
const root=resolve(import.meta.dirname,"..");
const original=readFileSync(resolve(root,"lib/noita-telescope-vm/js/gl/shaders.js"),"utf8");
const float=(bits:number)=>new Float32Array(new Uint32Array([bits]).buffer)[0];
const bits=(value:number)=>new Uint32Array(new Float32Array([value]).buffer)[0];
it('classifies settled, loose and liquid materials from the native cell properties', () => {
  const source = readFileSync(resolve(root, 'lib/noita-telescope-vm/js/engine_resolve/edge_data.js'), 'utf8');
  const materials = JSON.parse(readFileSync(resolve(root, 'public/assets/full_materials.json'), 'utf8'));
  const corrected = correctEdgeMaterialTypes(source, materials);
  const types = JSON.parse(corrected.match(/^export const MATERIAL_TYPE_BY_NAME = (.+);$/m)![1]);
  for (const name of ['soil', 'mud', 'soil_dead', 'snow_static']) expect(types[name]).toBe(types.rock_static_intro);
  expect(new Set([types.rock_static_intro, types.sand, types.water, types.water_static]).size).toBe(4);
});
it('shares the expensive material resolve while retaining both color and encoded-id outputs', () => {
 const source=correctTerrainShaderBits(original);
 const main=source.slice(source.indexOf('void main() {',source.indexOf('export const TERRAIN_FS')));
 expect(main.match(/mat = engTopo2\(slot, w\);/g)).toHaveLength(1);
 expect(main.match(/mat = engTopo0\(slot, physSlot, leftSlot, w\);/g)).toHaveLength(1);
 expect(main).toContain('if (u_materialIdOut)');
 expect(main).toContain('int code = mat + 1;');
 expect(main).toContain('if (mat > 0) engMaterialColor(mat, w);');
 expect(shareTerrainMaterialResolve(source)).toBe(source);
});
it('requires review if the pinned upstream material branch changes', () => {
 expect(()=>shareTerrainMaterialResolve(original.replace('int mat = -1;', 'int mat = -2;')))
   .toThrow('Review changed Telescope material resolve');
});
it('uses a single cell resolver in the retry loop and preserves every signed noise gradient', () => {
 const source=compactTerrainNoise(standaloneTerrainShaders(resolve(root,'lib/noita-telescope-vm/js')));
 const fs:string=new Function(source.replace(/export (?=const |function )/g,'')+'\nreturn TERRAIN_FS;')();
 const main=fs.slice(fs.indexOf('void main()'));
 expect(main.match(/engResolveCell\(/g)).toHaveLength(1);
 expect(main.indexOf('engResolveCell(')).toBeGreaterThan(main.indexOf('for (int pass = 0;'));
 expect(main).toContain('if (pass == 0)');
 expect(main).toContain('u_materialIdOut && !u_liquidMaskOut');
 expect(fs.match(/engBandSelect\(/g)).toHaveLength(2); // declaration and the shared call
 expect(fs.match(/engSurfaceTop\(/g)).toHaveLength(2);
 expect(fs.match(/pairAt\(/g)).toHaveLength(5); // declaration and four neighbors
 expect(fs).not.toContain('probes[8]');
 expect(fs).not.toContain('engCarveVNSmooth');
 expect(fs.length).toBeLessThan(36_000);
 const signs=fs.match(/const int SIGNS\[48\] = int\[48\]\(([^;]+)\);/)![1].split(',').map(Number);
 const gradients=fs.match(/const vec2 GRAD8\[8\] = vec2\[8\]\(([^;]+)\);/)![1];
 const rows=[...gradients.matchAll(/vec2\((-?[01])\.,(-?[01])\.\)/g)];
 expect(rows).toHaveLength(8);
 const check=(token:string, expected:number[][], count:number) => {
   const lookups=[...fs.matchAll(new RegExp('float\\(\\(\\((\\d+) >> \\(('+token+') \\* 2\\)\\) & 3\\) - 1\\)', 'g'))];
   expect(lookups).toHaveLength(count);
   const tables=[...new Set(lookups.map(m=>Number(m[1])))].map(bits=>
     expected[0].map((_,i)=>((bits >>> (2*i)) & 3) - 1));
   expect(tables).toEqual(expect.arrayContaining(expected));
 };
 check('m12',[0,1].map(axis=>signs.filter((_,i)=>i%4===axis)),6);
 check('g[01][01]',[1,2].map(axis=>rows.map(row=>Number(row[axis]))),8);
});

it('requires review of changed coverage and surface rules before substituting the compact shader', () => {
 const source=standaloneTerrainShaders(resolve(root,'lib/noita-telescope-vm/js'));
 for (const signature of ['float engMaterialEdge(', 'float topY = engSurfaceTop(', 'float engCarveVNSmooth(']) {
   expect(() => compactTerrainNoise(source.replace(signature, signature + '/* changed */')))
     .toThrow('Review changed terrain shader block');
 }
});

it('preserves floor division and positive wrap for west worlds and all texture sizes', () => {
 for (const b of [1,2,3,8,10,64,70,96,512,2457,3276,3584,32760,35840])
   for (const a of [-2147483648,-53761,-35841,-35840,-32768,-513,-512,-1,0,1,511,512,32760,53760,2147483647]) {
     const sign=-(a>>>31), magnitude=(a^sign)>>>0;
     const q=Math.floor(magnitude/b)^sign;
     const r=((magnitude % b)^sign)+(sign & b);
     expect(q).toBe(Math.floor(a/b));
     expect(r).toBe(a-q*b);
   }
});
it('makes prewarm shader sources independent of archive and generator imports', () => {
 const source=standaloneTerrainShaders(resolve(root,'lib/noita-telescope-vm/js'));
 expect(source).not.toMatch(/^import\s/m);
 expect(source).not.toMatch(/\b(?:fetch|await)\s*\(/);
 const result=new Function(source.replace(/export (?=const |function )/g,'')+'\nreturn { TERRAIN_FS, TERRAIN_VS };')();
 expect(result.TERRAIN_FS).toContain('const int VIS_X = -5;');
 expect(result.TERRAIN_FS).toContain('uniform int u_verticalPlane;');
 expect(result.TERRAIN_FS).not.toContain('${');
 expect(result.TERRAIN_VS).toContain('gl_VertexID');
});
describe("Noita rare-material shader constants",()=>{
 it("uses the binary's exact constants, also used by the CPU port",()=>{
  const cpu=readFileSync(resolve(root,"lib/noita-telescope-vm/js/engine_resolve/band_select.js"),"utf8");
  for(const value of Object.values(POLKA_FLOAT_BITS))expect(cpu).toContain(`0x${value.toString(16)}`);
  expect(float(POLKA_FLOAT_BITS.PK_SCALAR)).toBe(0.00101319863460958);
  const fixed=correctTerrainShaderBits(original);
  for(const [name,value] of Object.entries(POLKA_FLOAT_BITS))expect(fixed).toContain(`const float ${name} = uintBitsToFloat(0x${value.toString(16)}u);`);
  expect(correctTerrainShaderBits(fixed)).toBe(fixed);
 });
 it("regresses the wrong upstream values rather than pretending this is ordinary float rounding",()=>{
  // Recorded from the hosted terrain shader before this fix.
  for(const [name,value] of Object.entries({PK_SCALAR:0.0010132591396197677,PK_V0:0.0010514580644667149,PK_V1:0.0015553091652691364,PK_V2:0.0012450951617211103}))
   expect(bits(value)).not.toBe(POLKA_FLOAT_BITS[name as keyof typeof POLKA_FLOAT_BITS]);
 });
});

describe("Noita topology coordinate shader constants",()=>{
 it("rounds the binary's double coefficients to their correct GLSL float encodings",()=>{
  const cpu=readFileSync(resolve(root,"lib/noita-telescope-vm/js/engine_resolve/topo2_resolve.js"),"utf8");
  const doubles={
   ENG_WARP_CX:[0x3fc18e21,0x9652bd3c],
   ENG_WARP_CY:[0x3fc18ec9,0x5bff0457],
   ENG_F2:[0x3fbc71c7,0x20000000],
  };
  const fixed=correctTerrainShaderBits(original);
  for(const [name,[hi,lo]] of Object.entries(doubles)){
   const value=TOPOLOGY_WARP_FLOAT_BITS[name as keyof typeof TOPOLOGY_WARP_FLOAT_BITS];
   const view=new DataView(new ArrayBuffer(8));view.setUint32(0,hi);view.setUint32(4,lo);
   expect(bits(view.getFloat64(0))).toBe(value);
   expect(cpu).toContain(`dblFromHex(0x${hi.toString(16)}, 0x${lo.toString(16)})`);
   expect(fixed).toContain(`const float ${name} = uintBitsToFloat(0x${value.toString(16)}u);`);
  }
 });
 it("rejects the recorded incorrect coefficients and fails closed when upstream declarations change",()=>{
  const recorded={ENG_WARP_CX:0.13715155947046348,ENG_WARP_CY:0.13717455323209457,ENG_F2:0.11111110448837280273};
  for(const [name,value] of Object.entries(recorded)){
   expect(bits(value)).not.toBe(TOPOLOGY_WARP_FLOAT_BITS[name as keyof typeof TOPOLOGY_WARP_FLOAT_BITS]);
   expect(()=>correctTerrainShaderBits(original.replace(`const float ${name}`,`const float renamed_${name}`))).toThrow(name);
  }
 });
});

it('emits only the approved liquid lookup for each platform', () => {
  const source = compactTerrainNoise(standaloneTerrainShaders(resolve(root, 'lib/noita-telescope-vm/js')), true);
  const render = new Function('navigator', source.replace(/export (?=const |function )/g, '') + '\nreturn TERRAIN_FS;');
  // These exact shader bytes passed the Windows GPU comparison. Small source
  // changes have moved hard-rock boundaries even with equivalent arithmetic.
  const hash = (shader: string) => createHash('sha256').update(shader).digest('hex');
  const standard = render(undefined);
  expect(hash(standard)).toBe('c2a39e23b0985c3814bfce02cd0347406b689ff08bdfc9d4a520aa1bf3b52a39');
  for (const userAgent of ['Windows NT 10.0 Chrome/145', 'X11 Linux Firefox/145', 'Android Firefox/145'])
    expect(render({ userAgent })).toBe(standard);
  const windows = render({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Gecko/20100101 Firefox/145.0' });
  expect(hash(windows)).toBe('a507a665a70e080c9468b6b147af1db043db3840ff1cbc37b32b4cb077d15d7d');
  const body = /vec4 nmLiquidRecord\(int index\) \{[^}]+\}/;
  expect(windows.replace(body, '')).toBe(standard.replace(body, ''));
  expect(windows).toContain('uint offset = uint(index);');
  expect(standard).toContain('if (width == 512) return engTable(index & 511');
});

it('keeps floored chunk addresses and parity across negative and positive worlds', () => {
  const source = standaloneTerrainShaders(resolve(root, 'lib/noita-telescope-vm/js'));
  const program = compactTerrainNoise(source, true);
  expect(program).toContain('((w.x + u_centerPx) >> 9)');
  expect(program).toContain('((wy) & 511)');
  expect(program).toContain('pmod(((wx + u_centerPx) >> 9), u_mapWidth)');
  expect(program).not.toMatch(/(?:pmod|fdiv)\([^,;\n]+, CHUNK\)/);
  for (const chunk of [-4194304, -141, -70, -64, -1, 0, 1, 64, 70, 141, 4194303]) {
    for (const offset of [0, 1, 41, 42, 470, 471, 510, 511]) {
      const x = chunk * 512 + offset;
      expect(x >> 9).toBe(Math.floor(x / 512));
      expect(x & 511).toBe(((x % 512) + 512) % 512);
      expect((x >> 9) & 1).toBe(((chunk % 70 + 70) % 70) & 1);
    }
  }
});

it('requires review before changing the liquid lookup specialization', () => {
  const source = standaloneTerrainShaders(resolve(root, 'lib/noita-telescope-vm/js'));
  expect(() => compactTerrainNoise(source.replace('width == 512', 'width == 256'), true))
    .toThrow('Review changed Telescope surface rule');
});
