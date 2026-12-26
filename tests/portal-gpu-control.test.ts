// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../src/spoiler-free',()=>({isSpoilerFree:()=>false,onSpoilerFreeChange:vi.fn()}));
vi.mock('../src/portals/suns/overlay',()=>({SunOverlay:class{
  constructor(...args:any[]){runtime.sun(...args);} setEnabled(on:boolean){runtime.sunEnabled(on);}destroy(){runtime.sunDestroy();}stats(){return {};}
}}));
const runtime=vi.hoisted(()=>({load:vi.fn(),create:vi.fn(),construct:vi.fn(),destroy:vi.fn(),enabled:vi.fn(),sunEnabled:vi.fn(),sun:vi.fn(),sunDestroy:vi.fn()}));
vi.mock('../src/portals/overlay',()=>({
  loadPortalResources:runtime.load,createGPURuntime:runtime.create,
  PortalGPUOverlay:class{
    constructor(...args:any[]){runtime.construct(...args);}
    setEnabled(v:boolean){runtime.enabled(v);}
    destroy(){runtime.destroy();}
    stats(){return {mode:'experimental-gpu-particles',total:1,visible:1,active:1,capped:0,particles:0,visibleParticles:0,cpuMS:0,gpuMS:null,fps:0,simFPS:0,deliveryMS:0,gpuWaitMS:0,estimatedGPUBytes:0,canvasPixels:100,device:'test GPU',suspended:false};}
  },
}));
import { clearPortalAnimations,getPortalGPUState,installPortalAnimations,setPortalGPUEnabled,setSunUnlocks } from '../src/portals';
import { isPortalAnimations,setPortalAnimations } from '../src/portal-animations';
const viewer=()=>({addHandler:vi.fn(),removeHandler:vi.fn(),addTiledImage:vi.fn(),world:{addHandler:vi.fn(),removeHandler:vi.fn(),removeItem:vi.fn(),getItemCount:vi.fn(()=>0),getItemAt:vi.fn(),setItemIndex:vi.fn()}});
const seed={seed:42,worldSize:70,worldCenter:35,pixelScenesByPW:{'0,0':[{key:'temple/altar_top',name:'altar_top',x:0,y:984},{key:'general/moon',name:'moon',x:0,y:-26112},{key:'general/moon_dark',name:'moon_dark',x:0,y:37512}]}};
beforeEach(()=>{setPortalGPUEnabled(false);clearPortalAnimations();vi.clearAllMocks();runtime.load.mockResolvedValue({});runtime.construct.mockReset();});
afterEach(()=>{setPortalGPUEnabled(false);clearPortalAnimations();document.body.replaceChildren();});
describe('GPU-only portal renderer driven by the performance setting',()=>{
  it('rejects stale and uninstalled map updates and accepts both Moon flags on the live map',()=>{
    expect(setSunUnlocks(['sun'],42)).toBe(false);
    installPortalAnimations(viewer(),seed);
    expect(setSunUnlocks(['dark_sun'],41)).toBe(false);
    expect(runtime.sun).toHaveBeenCalledOnce();
    for(const effects of [['sun'],['sun','dark_sun'],['dark_sun'],[]] as const) {
      expect(setSunUnlocks(effects,42)).toBe(true);
      expect(runtime.sun.mock.calls.at(-1)?.[4]).toEqual(effects);
    }
    expect(setSunUnlocks([],42)).toBe(true);
    expect(runtime.sun).toHaveBeenCalledTimes(5);
    clearPortalAnimations();
    expect(setSunUnlocks(['sun'],42)).toBe(false);
  });
  it('leaves legacy flattened bakes intact through animation and quest changes',()=>{
    installPortalAnimations(viewer(),seed,['sun','dark_sun'],false);
    setPortalGPUEnabled(true);setSunUnlocks(['dark_sun']);setPortalGPUEnabled(false);
    expect(runtime.sun).not.toHaveBeenCalled();
    installPortalAnimations(viewer(),{...seed,seed:43},['dark_sun'],true);
    expect(runtime.sun.mock.calls.at(-1)?.slice(3,5)).toEqual([false,['dark_sun']]);
  });
  it('keeps both foregrounds independent of animation and updates unlocks without restarting portals',async()=>{
    installPortalAnimations(viewer(),seed);
    expect(runtime.sun.mock.calls[0].slice(3,5)).toEqual([false,[]]);
    setPortalGPUEnabled(true);
    await vi.waitFor(()=>expect(runtime.construct).toHaveBeenCalledOnce());
    expect(runtime.sunEnabled).toHaveBeenLastCalledWith(true);
    setSunUnlocks(['sun']);setSunUnlocks(['sun']);
    expect(runtime.sun.mock.calls.map(call=>call[4])).toEqual([[],['sun']]);
    setSunUnlocks(['dark_sun']);
    expect(runtime.sun.mock.calls.at(-1)?.[4]).toEqual(['dark_sun']);
    expect(runtime.destroy).not.toHaveBeenCalled();
    setPortalGPUEnabled(false);
    expect(runtime.sunEnabled).toHaveBeenLastCalledWith(false);
    installPortalAnimations(viewer(),{...seed,seed:43});
    expect(runtime.sun.mock.calls.at(-1)?.slice(3,5)).toEqual([false,[]]);
  });
  it('installs only sites present in this mode and ignores parallel-world or duplicate records',()=>{
    const upper={key:'general/moon',x:0,y:-26112}, lower={key:'general/moon_dark',x:0,y:37512};
    installPortalAnimations(viewer(),{...seed,pixelScenesByPW:{'0,0':[upper,upper],'-1,0':[lower]}},['sun','dark_sun']);
    expect(runtime.sun.mock.calls.at(-1)?.[5].map((site:{effect:string})=>site.effect)).toEqual(['sun']);
    const count=runtime.sun.mock.calls.length;
    installPortalAnimations(viewer(),{...seed,pixelScenesByPW:{'0,0':[]}},['sun','dark_sun']);
    expect(runtime.sun).toHaveBeenCalledTimes(count);
  });
  it('is on by default and updates only the current URL',()=>{
    expect(isPortalAnimations()).toBe(true);
    setPortalAnimations(false);expect(isPortalAnimations()).toBe(false);
    expect(new URLSearchParams(location.search).get('pa')).toBe('0');
    setPortalAnimations(true);expect(isPortalAnimations()).toBe(true);
    expect(new URLSearchParams(location.search).has('pa')).toBe(false);
  });
  it('does not load resources or construct a renderer when a map opens while the toggle is off',async()=>{
    installPortalAnimations(viewer(),seed);await Promise.resolve();
    expect(getPortalGPUState().enabled).toBe(false);expect(runtime.load).not.toHaveBeenCalled();expect(runtime.construct).not.toHaveBeenCalled();
  });
  it('toggles through the setting without a map reload and tears down immediately when switched off',async()=>{
    installPortalAnimations(viewer(),seed);
    setPortalAnimations(true);
    await vi.waitFor(()=>expect(runtime.construct).toHaveBeenCalledOnce());
    expect(getPortalGPUState().enabled).toBe(true);
    setPortalAnimations(false);expect(runtime.destroy).toHaveBeenCalledOnce();
    expect(getPortalGPUState().status).toBe('off');
  });
  it('passes a lazy resource loader only to the current overlay and replaces it on a new seed', async () => {
    installPortalAnimations(viewer(), seed);
    setPortalGPUEnabled(true);
    await vi.waitFor(() => expect(runtime.construct).toHaveBeenCalledOnce());
    expect(runtime.construct.mock.calls[0][3]).toBe(runtime.load);
    expect(runtime.load).not.toHaveBeenCalled();
    const report = runtime.construct.mock.calls[0][5];
    report({ suspended: false, frames: 0 });
    expect(getPortalGPUState().status).toBe('loading');
    report({ suspended: false, frames: 1 });
    expect(getPortalGPUState().status).toBe('running');
    installPortalAnimations(viewer(), { ...seed, seed: 43 });
    await vi.waitFor(() => expect(runtime.construct).toHaveBeenCalledTimes(2));
    expect(runtime.destroy).toHaveBeenCalledOnce();
    expect(runtime.construct.mock.calls[1][2]).toBe(43);
  });
  it('reports unavailable WebGL2 as an error, never an atlas/CPU fallback',async()=>{
    runtime.construct.mockImplementationOnce(()=>{throw new Error('WebGL 2 unavailable');});
    installPortalAnimations(viewer(),seed);setPortalGPUEnabled(true);
    await vi.waitFor(()=>expect(getPortalGPUState().status).toBe('error'));
    expect(getPortalGPUState().error).toBe('WebGL 2 unavailable');expect(runtime.construct).toHaveBeenCalledOnce();
  });
  it('restores captured room imagery when the portal toggle goes off and ignores stale frame callbacks',async()=>{
    const v=viewer();
    installPortalAnimations(v,{...seed,pixelScenesByPW:{'0,0':[{key:'excavationsite/cube_chamber',name:'cube_chamber',x:-4608,y:2048}]}});
    setPortalGPUEnabled(true);
    await vi.waitFor(()=>expect(runtime.construct).toHaveBeenCalledOnce());
    expect(v.addTiledImage).not.toHaveBeenCalled();
    const args=runtime.construct.mock.calls[0];
    const showBackgrounds=args[7] as (ids:string[])=>void;
    showBackgrounds([args[1][0].id]);
    expect(v.addTiledImage).toHaveBeenCalledOnce();
    const item={setOpacity:vi.fn()};v.addTiledImage.mock.calls[0][0].success({item});
    expect(item.setOpacity).toHaveBeenCalledWith(1);
    setPortalGPUEnabled(false);
    expect(v.world.removeItem).toHaveBeenCalledWith(item);
    showBackgrounds([args[1][0].id]);
    expect(v.addTiledImage).toHaveBeenCalledOnce();
  });
  it('can be enabled before seed metadata arrives',async()=>{
    setPortalGPUEnabled(true);expect(getPortalGPUState().status).toBe('waiting');
    installPortalAnimations(viewer(),seed);await vi.waitFor(()=>expect(runtime.construct).toHaveBeenCalledOnce());
  });
});
