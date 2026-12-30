import { PLANE_STRIDE } from '../worldgen/biome-layout';
import { WORLD_HEIGHT } from './terrain-metadata';

// Each mine needs all 512 rows. Liquid probes use one row per packed
// record and owned plane. Five horizontal worlds cover the main view
// and two extra worlds, with the ordinary renderer handling other spans.
type RetrySource = {
  chunks: Uint16Array;
  table: Float32Array;
  tableWidth: number;
  liquidRow: number;
  columns: number;
  maxSize: number;
};
export function retryPlan({chunks, table, tableWidth, liquidRow, columns, maxSize}: RetrySource) {
  const width=4096, chunkCount=columns*48, worldWidth=columns*512;
  if(width>maxSize || ![64,70].includes(columns) || chunks.length!==chunkCount ||
     tableWidth!==512 || !Number.isInteger(liquidRow) || liquidRow<0)
    throw Error('Unsupported engine layout');
  const offset=liquidRow*tableWidth*4;
  const records=(table.length-offset)/4;
  const header=new Uint8Array(width), batches: number[][]=[[],[],[]];
  let mineTiles=0,highRow=0;
  const read=(index: number,component: number)=>{
    if(index<0||index>=records)throw Error('Liquid record outside the engine table');
    const n=table[offset+index*4+component];
    if(!Number.isFinite(n))throw Error('Nonfinite pool field');
    return Math.trunc(n);
  };
  const add=(plane: number,dx: number,dy: number,w: number,h: number,sx: number,sy: number,kind: number)=>{
    if(dx<0||dy<1||dx+w>width||dy+h>maxSize||dy+h>16384||kind<0 || !Number.isInteger(kind))
      throw Error('Retry field exceeds footprint limit');
    const b=batches[plane+1];
    if(b.length>=7*131072)throw Error('Too many retry regions');
    b.push(dx,dy,w,h,sx-dx,sy-dy,kind);
    highRow=Math.max(highRow,dy+h);
  };
  for(let cell=0;cell<chunkCount;cell++){
    if((chunks[cell]&1023)!==397)continue;
    if(mineTiles>=256)throw Error('Too many mine chunks');
    const col=cell%columns,row=Math.floor(cell/columns);
    const x=(col-columns/2)*512, y=row*512-7168;
    const slot=mineTiles++;
    header[cell]=slot;
    // A vertically clamped external row could otherwise request a
    // different absolute support y than the stored tile.
    if (row===0 || row===47) throw Error('Unbounded mine edge');
    for(let pw=-2;pw<=2;pw++){
      const block=slot*5+pw+2;
      add(0,(block&7)*512,1+(block>>3)*512,512,512,x+pw*worldWidth,y,0);
    }
  }
  const liquidStart=1+Math.ceil(mineTiles*5/8)*512;
  if(liquidRow) for(let cell=0;cell<chunkCount;cell++){
    const n=read(cell,1), flags=read(cell,2);
    if(!n||!(flags&7))continue;
    const base=read(cell,0),reach=(flags&255)>>3;
    if((base-chunkCount)%2 || base<chunkCount || n<0 || base+2*n>records)
      throw Error('Invalid pool bin');
    const chunkX=(cell%columns-columns/2)*512, chunkY=Math.floor(cell/columns)*512-7168;
    for(let j=0;j<n;j++){
      const record=base+j*2, index=(record-chunkCount)>>1;
      const left=Math.max(chunkX,read(record,0)),right=Math.min(chunkX+512,read(record,1));
      const y=read(record,2), mat=read(record,3), source=read(record+1,0);
      const bottom=Math.max(y,source)+reach, start=Math.min(y,source)-reach;
      if(!mat||left>=right)continue;
      if(mat<0)throw Error('Negative liquid material');
      for(let plane=-1;plane<=1;plane++){
        const bit=1<<(plane+1), shift=plane*(PLANE_STRIDE-WORLD_HEIGHT);
        if(!(flags&bit)||bottom+shift<=chunkY||start+shift>=chunkY+512)continue;
        const targetRow=(bottom+shift+7168)>>9;
        if(targetRow<0||targetRow>=48||!(read(targetRow*columns+cell%columns,2)&bit))continue;
        for(let pw=-2;pw<=2;pw++){
          const block=(index*3+plane+1)*5+pw+2;
          add(plane,(block&7)*512+(left&511),liquidStart+(block>>3),right-left,1,
            left+pw*worldWidth,bottom+plane*PLANE_STRIDE,mat);
        }
      }
    }
  }
  const height=Math.max(1,highRow);
  if(height>maxSize||width*height>64*1024*1024)throw Error('Retry storage exceeds limit');
  return {width,height,header,liquidStart,batches:batches.map(b=>new Float32Array(b))};
}

type Plane = -1 | 0 | 1;
type Textures = Record<string, WebGLTexture>;
type BakeOptions = {
  renderer: {
    gl: WebGL2RenderingContext;
    uniforms: Record<string, WebGLUniformLocation | null>;
    begin(w: number, h: number, zoom: number, edge: boolean, material: boolean, engine: boolean): void;
  };
  field: ReturnType<typeof retryPlan>;
  activate: (plane: Plane) => Textures;
};

/** Build a private support atlas from the same linked terrain program.
 * The caller owns the returned texture for precisely one generation.
 * No GPU readback or material approximations are needed. */
export function bakeTerrainRetries({ renderer, field, activate }: BakeOptions): WebGLTexture {
  const { gl, uniforms: u } = renderer;
  const { width, height, header, batches, liquidStart } = field;
  const maximum: Int32Array = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
  // A legal texture can exceed the largest viewport. A silent clamp
  // would leave valid support pixels uninitialized.
  if (width > maximum[0] || height > maximum[1]) throw Error('Terrain support viewport too small');
  const framebuffer = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING);
  const vao = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
  const buffer = gl.getParameter(gl.ARRAY_BUFFER_BINDING);
  const viewport: Int32Array = gl.getParameter(gl.VIEWPORT);
  const clipped = gl.isEnabled(gl.SCISSOR_TEST);
  const target = gl.createFramebuffer();
  const geometry = gl.createVertexArray();
  const vertices = gl.createBuffer();
  const texture = gl.createTexture();
  let complete = false;
  try {
    if (!target || !geometry || !vertices || !texture) throw Error('Terrain support buffer unavailable');
    if (clipped) gl.disable(gl.SCISSOR_TEST);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, width, height);
    if (gl.getError()) throw Error('Terrain support storage unavailable');
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, 1, gl.RED, gl.UNSIGNED_BYTE, header);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, target);
    gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.DRAW_FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
      throw Error('Terrain support target incomplete');
    gl.bindVertexArray(geometry);
    gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
    gl.viewport(0, 0, width, height);
    activate(0);
    gl.uniform1i(u.u_retryLiquidStart, liquidStart);
    gl.uniform2f(u.u_retrySize, width, height);
    gl.uniform1i(u.u_retryBake, 1);
    gl.uniform1i(u.u_materialIdOut, 0);
    gl.uniform1i(u.u_liquidMaskOut, 0);
    // u_retryTex is an unrelated valid float sampler until the last
    // rectangle finishes. Never sample the active render target.
    for (const plane of [-1, 0, 1] as const) {
      const data = batches[plane + 1];
      if (!data.length) continue;
      activate(plane);
      renderer.begin(width, height, 1, true, false, true);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STREAM_DRAW);
      const draw = (first: number, end: number, points: number) => {
        if (end === first) return;
        for (const location of [0, 1]) {
          gl.enableVertexAttribArray(location);
          gl.vertexAttribPointer(location, location === 0 ? 4 : 3, gl.FLOAT, false, 28,
            first * 4 + (location === 0 ? 0 : 16));
          gl.vertexAttribDivisor(location, 1);
        }
        gl.drawArraysInstanced(points ? gl.POINTS : gl.TRIANGLE_STRIP, 0, points || 4, (end - first) / 7);
      };
      if (u.u_pointRect) {
        // retryPlan emits full mine tiles first, then single liquid rows.
        // Keep both in the existing buffer and change the attribute offset.
        let firstRow = 0;
        while (firstRow < data.length && data[firstRow + 3] === 512) firstRow += 7;
        draw(0, firstRow, 512 * 512);
        draw(firstRow, data.length, 512);
      } else draw(0, data.length, 0);
    }
    gl.uniform1i(u.u_retryBake, 0);
    if (gl.getError() || gl.isContextLost()) throw Error('Terrain support draw failed');
    complete = true;
    return texture;
  } finally {
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, framebuffer);
    gl.viewport(viewport[0], viewport[1], viewport[2], viewport[3]);
    if (clipped) gl.enable(gl.SCISSOR_TEST);
    gl.deleteFramebuffer(target);
    gl.deleteVertexArray(geometry);
    gl.deleteBuffer(vertices);
    if (!complete) gl.deleteTexture(texture);
  }
}

// Rows 0..47 and 48..95 retain the original chunk and foreground
// bytes for the plain renderer. The next 50 rows hold one bit per
// direction for the engine, overlay and exception checks. Include the
// two exterior rows because a neighbour lookup clamps AFTER offsetting.
export function stackedEdgeChunk(
  chunk: Uint8Array, foreground: Uint8Array, width: number, plane: Plane, engine: Uint16Array,
) {
  const rows = 48, height = rows * 3 + 2;
  if (chunk.length !== width * rows * 4 || foreground.length !== chunk.length || engine.length !== width * rows)
    throw Error('Unexpected terrain edge layout');
  const packed = new Uint8Array(width * height * 4);
  packed.set(chunk);
  packed.set(foreground, chunk.length);
  const at = (x: number, y: number) => Math.max(0, Math.min(rows - 1, y)) * width +
    (x < 0 ? width - 1 : x === width ? 0 : x);
  function different(a: number, b: number) {
    a *= 4;
    b *= 4;
    return chunk[a] !== chunk[b] || chunk[a + 1] !== chunk[b + 1] || chunk[a + 2] !== chunk[b + 2];
  }
  const flag = (i: number) => chunk[i * 4 + 3];
  const planeY = plane * rows;
  // The upper and lower planes repeat one colour row. Coverage can
  // still change per cell, so only share masks if all edge flags match.
  let repeat = plane !== 0;
  for (let i = width; repeat && i < engine.length; i++) {
    repeat = ((engine[i] ^ engine[i - width]) & 1024) === 0 &&
      !different(i, i - width) && flag(i) === flag(i - width);
  }
  // Up-right tests vertical before horizontal. All other corners try
  // horizontal first. The original shader tests a diagonal only last.
  function neighbor(x: number, y: number, dx: number, dy: number) {
    const base = at(x, y);
    const h = at(x + dx, y);
    const v = at(x, y + dy);
    if (dx === 1 && dy === -1 && different(base, v)) return 2;
    if (different(base, h)) return 1;
    if (different(base, v)) return 2;
    return dx && dy && different(base, at(x + dx, y + dy)) ? 3 : 0;
  }
  // Row-major NW,N,NE,W,E,SW,S,SE matches prepareEdges in the shader.
  let dst = chunk.length * 2;
  for (let row = -1; row <= rows; row++) {
    if (repeat && row >= 0) {
      packed.copyWithin(dst, dst - width * 4, dst);
      dst += width * 4;
      continue;
    }
    const raw = row + planeY;
    const clamped = Math.max(0, Math.min(rows - 1, raw));
    for (let x = 0; x < width; x++) {
      const home = flag(at(x, raw));
      let engineMask = 0, overlayMask = 0, ignoredMask = 0, bit = 1;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const probe = neighbor(x, raw, dx, dy);
        if (probe && (engine[at(x + (probe & 1 ? dx : 0), row + (probe & 2 ? dy : 0))] & 1024)) engineMask |= bit;
        if (!(home & 2)) {
          if ((dx && (flag(at(x + dx, raw)) & 2)) || (dy && (flag(at(x, raw + dy)) & 2))) {
            ignoredMask |= bit;
          } else if (!(home & 4)) {
            const overlay = clamped === raw ? probe : neighbor(x, clamped, dx, dy);
            if (overlay && !(flag(at(x + (overlay & 1 ? dx : 0), clamped + (overlay & 2 ? dy : 0))) & 4))
              overlayMask |= bit;
          }
        }
        bit <<= 1;
      }
      packed[dst++] = engineMask;
      packed[dst++] = overlayMask;
      packed[dst++] = ignoredMask;
      dst++; // Unused alpha channel.
    }
  }
  return { width, height, chunk: packed };
}
