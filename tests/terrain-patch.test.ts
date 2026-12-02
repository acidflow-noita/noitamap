import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { corePath, coreShape, levelSize, makeParent, maxLevel, saveCore, writeOverlap } from "../build_scripts/terrain-pyramid.mjs";
import { patchWorldPyramid, selectPatchChunks } from "../build_scripts/terrain-patch.mjs";

describe("selective native terrain bake", () => {
  it("clips repeated chunk coordinates to the captured edges and includes biome edges across deployments", () => {
    const worlds = [{ world: "left", minX: -105*512, width: 73*512 }, { world: "middle", minX: -32*512, width: 64*512 },
      { world: "right", minX: 32*512, width: 73*512 }];
    const pixels = new Uint32Array(64 * 48);
    pixels[14 * 64 + 63] = 0xff010203;
    const planes = { "0": { biomeData: { pixels } }, "-1": { biomeData: { pixels: new Uint32Array(64*48) } },
      "1": { biomeData: { pixels: new Uint32Array(64*48) } } };
    const data = { worldTop: -62*512, height: 144*512, metadata: { worldSize: 64, worldCenter: 32, biomeDataH: 48 }, planes };
    const select = (scope: object) => selectPatchChunks(scope, data, worlds, [{ xmlName: "example", color: "0x010203" }])
      .map((span: { leaves: number[][] }) => span.leaves);
    expect(select({ chunks: [[-31, 0]] })).toEqual([[[10, 62]], [[1, 62]], [[1, 62], [65, 62]]]);
    const [left, middle, right] = select({ biomes: ["example"], worlds: [0] });
    expect(left).toHaveLength(0);
    expect(middle).toHaveLength(6);
    expect(right).toEqual([[0,61],[0,62],[0,63]]);
    expect(() => select({ chunks: [[31, 0]], worlds: [2] })).toThrow(/coverage/);
    expect(() => select({ chunks: [[1, 82]] })).toThrow(/extent/);
    expect(() => select({ biomes: ["typo"] })).toThrow(/Unknown biome/);
  });

  it("matches every tile of a fresh bake, including diagonal overlap and partial boundary tiles", async () => {
    const width = 1031, height = 517, world = "middle", max = maxLevel(width, height);
    const root = await mkdtemp(join(tmpdir(), "terrain-patch-test-"));
    const paths: string[] = [];
    async function leaf(cores: string, tx: number, ty: number, change: boolean) {
      const s = coreShape(width,height,tx,ty), bytes = Buffer.alloc(s.width*s.height*4);
      for (let y = 0; y < s.height; y++) for (let x = 0; x < s.width; x++) {
        const i = 4*(y*s.width+x);
        bytes[i] = change ? 17 : (x+tx)%255;
        bytes[i+1] = (y+ty)%255; bytes[i+2] = tx*40; bytes[i+3] = (x+y)%3 ? 255 : 114;
      }
      await saveCore(corePath(cores,world,max,tx,ty), bytes,s.width,s.height);
    }
    async function full(dir: string, change: boolean) {
      const cores = join(dir, "cores");
      for (let level=max;level>=0;level--) {
        const size=levelSize(width,height,max,level), child=levelSize(width,height,max,level+1);
        for (let ty=0;ty*512<size.height;ty++) for (let tx=0;tx*512<size.width;tx++) {
          if (level===max) await leaf(cores,tx,ty,change && tx===1 && ty===0);
          else await makeParent({cores,world,tx,ty,level,...coreShape(size.width,size.height,tx,ty),
            childWidth:child.width,childHeight:child.height,path:corePath(cores,world,level,tx,ty)});
        }
        for (let ty=0;ty*512<size.height;ty++) for (let tx=0;tx*512<size.width;tx++) {
          const relative = world+"/map_files/"+level+"/"+tx+"_"+ty+".webp";
          await writeOverlap({cores,world,tx,ty,level,levelWidth:size.width,levelHeight:size.height,path:join(dir,relative)});
          if (change) paths.push(relative);
        }
      }
    }
    try {
      const old=join(root,"old"), fresh=join(root,"full"), delta=join(root,"delta"), cores=join(root,"patch-cores");
      await full(old,false);
      await full(fresh,true);
      await leaf(cores,1,0,true);
      const options={width,height,world,max,leaves:[[1,0]],baseline:old,delta,cores};
      const {files} = await patchWorldPyramid(options);
      const changed = new Set(files.map(f => f.path));
      expect(changed.has(world+"/map_files/"+max+"/2_1.webp")).toBe(true);
      for (const path of paths) expect((await readFile(join(changed.has(path)?delta:old,path))).equals(await readFile(join(fresh,path))), path).toBe(true);
      const again = join(root,"retry-cores");
      await leaf(again,1,0,true);
      expect((await patchWorldPyramid({...options,baseline:fresh,cores:again,delta:join(root,"retry")})).files).toEqual([]);
    } finally { await rm(root,{recursive:true,force:true}); }
  });
});
