import { createGPUViewportCompositor } from "../../src/telescope/gpu-viewport-compositor";
import { releaseTerrainImage } from "../../src/telescope/terrain-frame";
import { generateDynamicMap, releaseParallelWorlds } from '../../src/telescope/telescope-adapter';
import * as bridge from '../../src/telescope/telescope-osd-bridge';
import { createPlaneOwnership, WORLD_TOP, WORLD_HEIGHT } from '../../src/telescope/terrain-policy';
import { SharedInstantTerrainResources } from '../../src/telescope/shared-instant-terrain';
import { createTerrainViewportCompositor, type TerrainViewportPlan } from '../../src/telescope/terrain-viewport-compositor';
import { createRetainedViewportRenderer } from '../../src/telescope/retained-viewport-renderer';
import { InstantTerrainCache } from '../../src/telescope/instant-terrain-cache';
import { GLTerrainRenderer } from 'noita-telescope-full-pixels/gl/terrain_renderer.js';
import { GENERATOR_CONFIG } from 'noita-telescope-full-pixels/generator_config.js';
import { createInstantClip } from '../../src/telescope/instant-terrain-clip';

export async function run() {
  window.location.search='?terrain=gpu';
  const gen=await generateDynamicMap({seed:74809133,parallelWorlds:[-1,0,1],unlocks:null});
  const masks: import("../../src/telescope/static-terrain-mask").StaticTerrainMask[]=await (bridge as any).__panSceneMasks(gen);
  const owners=[-1,0,1].map(plane=>createPlaneOwnership(gen.tileLayers,gen.biomeData.pixels,
    plane<0?gen.biomeData.heavenPixels:plane>0?gen.biomeData.hellPixels:gen.biomeData.pixels,GENERATOR_CONFIG,70,undefined,plane as -1|0|1));
  const resources=new SharedInstantTerrainResources(new GLTerrainRenderer());
  await resources.ensureResources(gen.tileLayers,gen.biomeData,{seed:gen.seed,isNGP:false,gameMode:'normal',generatorConfig:GENERATOR_CONFIG,
    lut:{recolorMaterials:true,clearSpawnPixels:true}});
  const cache: import('../../src/telescope/gpu-viewport-compositor').ViewportProgram = {};
  const create = () => createGPUViewportCompositor(resources.renderer, {owners,masks,center:35},
    {x:-53760,y:WORLD_TOP-WORLD_HEIGHT,width:107520,height:3*WORLD_HEIGHT},new AbortController().signal, undefined, cache);
  const first = await create(), linked = cache.program;
  first.dispose();
  const gpu = await create();
  if (!linked || linked !== cache.program) throw Error('Viewport shader was relinked');
  const samples:any[]=[];
  const ownership=createInstantClip(owners,[]);
  const read=(image:any)=>image.getContext('2d').getImageData(0,0,image.width,image.height).data;
  const gl = resources.renderer.gl;
  let sizeChecks = 0;
  const status = gl.checkFramebufferStatus.bind(gl);
  let checks = 0, rejected = 0, firstVisits = 0;
  gl.checkFramebufferStatus = (target: number) => {
    const answer = status(target);
    checks++;
    // Simulate a low-memory adapter refusing one optional cached image.
    if (checks === 3) { rejected++; return 0; }
    return answer;
  };
  try {
    for(const [cx,cy,scale] of [[-235,3581,3.073750362576023],[-2445,1522,.625],[-235,3581,1],[-2445,1522,.5],
      [198,-29083,1.25],[-160,20116,1.25],[-17920, -7168,2.125]]) {
      const reference = createTerrainViewportCompositor({owners,masks,center:35});
      const [w,h]=(globalThis as any).__terrainPanScreen??[768,432];
      const first={x:cx-w*scale/2,y:cy-h*scale/2,width:w*scale,height:h*scale,scale,pixelWidth:w,pixelHeight:h};
      const positions=[[0,0],[23,0],[46.5,17.25],[24.25,34.75],[1,17],[0,0]];
      try {
        for(let index=0;index<positions.length;index++) {
          const [x,y]=positions[index],vx=first.x+x*scale,vy=first.y+y*scale;
          // Match the production planner's outward rounding, including its
          // occasional extra row/column from double-precision subtraction.
          const pw=Math.ceil(((vx+first.width)-vx)/scale),ph=Math.ceil(((vy+first.height)-vy)/scale);
          const plan={...first,x:vx,y:vy,width:pw*scale,height:ph*scale,pixelWidth:pw,pixelHeight:ph};
          const before=performance.now(), referenceImage=reference.render(resources,plan), referenceMs=performance.now()-before;
          const b=new Uint8ClampedArray(read(referenceImage));
          // The final pan returns to the exact first camera after four other
          // draws. Compare its resident texture to the independent CPU clip.
          const returning=index===positions.length-1;
          const cached=returning ? gpu.covering(plan,plan.scale) : undefined;
          if(returning && (!cached || cached.x!==first.x || cached.y!==first.y)) throw new Error('Missing previously drawn GPU view');
          const beforeChecks = checks;
          const output = resources.renderer.canvas;
          if (!index || returning) { output.width = 1; output.height = 1; }
          const checked = {
            setPlane: resources.setPlane.bind(resources),
            render(view: any) {
              if (output.width !== pw || output.height !== ph) throw Error('Output resized after terrain submission');
              sizeChecks++;
              return resources.render(view);
            },
          };
          const start=performance.now(), image=gpu.present(checked,cached ?? plan), actualMs=performance.now()-start;
          if (output.width !== pw || output.height !== ph) throw Error('Wrong output size after cached draw');
          if (!returning) firstVisits += checks - beforeChecks;
          const a=read(image);
          let differences=0,maxDifference=0,visiblePixels=0,alphaDifferences=0;
          for(let i=0;i<a.length;i++)if(a[i]!==b[i]){differences++;maxDifference=Math.max(maxDifference,Math.abs(a[i]-b[i]));if(i%4===3)alphaDifferences++;}
          for(let i=3;i<b.length;i+=4)if(b[i])visiblePixels++;
          const examples:any[]=[];
          for(let i=0;i<a.length && examples.length<8;i+=4)if(a[i+3]!==b[i+3]) {
            const px=(i/4)%pw,py=Math.floor(i/4/pw),wx=plan.x+(px+.5)*plan.scale,wy=plan.y+(py+.5)*plan.scale;
            examples.push({px,py,wx,wy,got:[...a.slice(i,i+4)],expected:[...b.slice(i,i+4)],masks:masks.filter(m=>m.x<wx+plan.scale&&m.x+m.width>wx-plan.scale&&m.y<wy+plan.scale&&m.y+m.height>wy-plan.scale).map(m=>({x:m.x,y:m.y,w:m.width,h:m.height}))});
          }
          samples.push({cx,cy,scale,index,differences,maxDifference,alphaDifferences,visiblePixels,pixels:pw*ph,actualMs,referenceMs,examples});

        }
      } finally {reference.dispose();}
    }
    // A wide overview composites only occupied rectangles. Compare it to
    // narrower bands that use the full shader at exactly the same world
    // samples. The horizontal split crosses all three parallel worlds.
    const width = 1792, height = 960, scale = 60;
    const sparseOwners = [-1, 0, 1].map(() => ({ width: 70, owners: new Int16Array(70 * 48).fill(-1) }));
    for (let y = 15; y < 28; y++) sparseOwners[1].owners.fill(0, y * 70 + 29, y * 70 + 42);
    const limited = await createGPUViewportCompositor(resources.renderer, { owners: sparseOwners, masks, center: 35 },
      { x: -53760, y: WORLD_TOP - WORLD_HEIGHT, width: 107520, height: 3 * WORLD_HEIGHT }, new AbortController().signal,
      undefined, cache);
    const broad = { x: -53760, y: WORLD_TOP - WORLD_HEIGHT, width: width * scale, height: height * scale,
      scale, pixelWidth: width, pixelHeight: height };
    const use = gl.useProgram.bind(gl), scissor = gl.scissor.bind(gl);
    let clipping = false, sparse = 0;
    gl.useProgram = (p: WebGLProgram | null) => { clipping = p === linked; use(p); };
    gl.scissor = (x: number, y: number, w: number, h: number) => {
      if (clipping) sparse++;
      scissor(x, y, w, h);
    };
    try {
      const full = new Uint8ClampedArray(read(limited.render(resources, broad)));
      if (!sparse || !full.some(value => value !== 0)) throw Error('Sparse terrain was not rendered');
      const blank = read(limited.render(resources, { ...broad, x: 1000000 }));
      if (blank.some((value: number) => value !== 0)) throw Error('Previous world leaked into an empty camera');
      sparse = 0;
      for (let row = 0; row < height; row += 320) {
        const band = { ...broad, y: broad.y + row * scale, pixelHeight: 320, height: 320 * scale, samplingPlan: broad };
        const pixels = read(limited.render(resources, band));
        const offset = row * width * 4;
        if (sparse || pixels.some((value: number, i: number) => value !== full[offset + i]))
          throw Error('Sparse and full terrain clipping disagree at row ' + row);
      }
    } finally { gl.useProgram = use; gl.scissor = scissor; limited.dispose(); }
    return {seed:gen.seed,samples,checks,rejected,firstVisits,sizeChecks,scope:'Native software GLES: GPU clipping versus existing Canvas composition; no hardware performance claim.'};
  } finally {gpu.dispose();gl.deleteProgram(linked);ownership.dispose();resources.invalidate();releaseParallelWorlds();}
}
