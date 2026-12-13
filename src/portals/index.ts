import { isSpoilerFree, onSpoilerFreeChange } from '../spoiler-free';
import { isPortalAnimations, onPortalAnimationsChange } from '../portal-animations';
import type { PortalSeed } from './placements';
import type { PortalGPUOverlay, PortalGPUStats } from './overlay';
import type { PortalBackgroundPatches } from './background-patches';
import { prepareSunPreviews, SunOverlay, type SunPreviews } from './suns/overlay';
import { questSunSites, type SunEffect, type SunPlacement } from './suns/placements';
export interface PortalGPUState {
  enabled:boolean; status:'off'|'waiting'|'loading'|'running'|'error'; error:string|null; stats:PortalGPUStats|null;
}
let state:PortalGPUState={enabled:isPortalAnimations(),status:isPortalAnimations()?'waiting':'off',error:null,stats:null};
const listeners=new Set<(state:PortalGPUState)=>void>();
let backgrounds:PortalBackgroundPatches|null=null;
let suns:SunOverlay|null=null;
let sunUnlocks:readonly SunEffect[]=[];
let sunSites:readonly SunPlacement[]=[];
let overlay:PortalGPUOverlay|null=null,revision=0,owner:any=null,seed:PortalSeed|null=null,request:AbortController|null=null;
function publish(next:Partial<PortalGPUState>){state={...state,...next};for(const listener of listeners)listener(state);}
export function getPortalGPUState():PortalGPUState{return state;}
export function onPortalGPUChange(listener:(state:PortalGPUState)=>void):()=>void{listeners.add(listener);return()=>listeners.delete(listener);}
function stop(){revision++;request?.abort();request=null;overlay?.destroy();overlay=null;backgrounds?.destroy();backgrounds=null;}
function fail(error:unknown){
  stop();const message=error instanceof Error?error.message:String(error);
  console.warn('[portals] animated portals disabled:',message);
  publish({status:'error',error:message,stats:null});
}
async function start(){
  stop();
  if(!state.enabled)return;
  if(!owner||!seed){publish({status:'waiting',error:null,stats:null});return;}
  const ticket=revision,viewer=owner,current=seed,controller=new AbortController();request=controller;
  publish({status:'loading',error:null,stats:null});
  try {
    const [{PortalGPUOverlay,loadPortalResources,createGPURuntime},{collectPortals},{PortalBackgroundPatches}]=await Promise.all([import('./overlay'),import('./placements'),import('./background-patches')]);
    if(ticket!==revision)return;
    const resources=await loadPortalResources(controller.signal);
    if(ticket!==revision||controller.signal.aborted)return;
    const portals=collectPortals(current);
    backgrounds=new PortalBackgroundPatches(viewer,portals,error=>{if(ticket===revision)fail(error);});
    overlay=new PortalGPUOverlay(viewer,portals,current.seed,resources,
      createGPURuntime,
      stats=>{if(ticket===revision)publish({status:stats.suspended?'waiting':'running',stats});},
      error=>{if(ticket===revision)fail(error);},
      ids=>{if(ticket===revision)backgrounds?.showForPortals(ids);},!isSpoilerFree());
    publish({status:overlay.stats().suspended?'waiting':'loading',stats:overlay.stats()});
  } catch(error){if(ticket===revision&&!controller.signal.aborted)fail(error);}
  finally {if(request===controller)request=null;}
}
/** Follows the persisted "Animated portals" performance setting (default on).
 * Persistence lives in ../portal-animations; this only drives the renderer. */
export function setPortalGPUEnabled(enabled:boolean):void {
  if(state.enabled===enabled)return;
  publish({enabled,error:null,stats:null,status:enabled?'waiting':'off'});
  suns?.setEnabled(enabled && sunAnimationsAllowed());
  if(enabled)void start();else stop();
}
function sunAnimationsAllowed(){return new URLSearchParams(location.search).get('sunEffects')!=='0';}
export function prepareVisibleSuns(viewer: any, current: PortalSeed, effects: readonly SunEffect[]) {
  if (isSpoilerFree() || !effects.length) return;
  return prepareSunPreviews(viewer, questSunSites(current.pixelScenesByPW?.['0,0'] ?? []), effects);
}

function startSuns(previews?: SunPreviews){
  suns?.destroy();suns=null;
  if(owner&&seed&&sunSites.length)
    suns=new SunOverlay(owner,seed.seed,undefined,state.enabled&&sunAnimationsAllowed(),isSpoilerFree()?[]:sunUnlocks,sunSites,previews);
}
/** Unlock changes are presentation-only and must not restart portal workers. */
export function setSunUnlocks(effects:readonly SunEffect[]):void {
  if(effects.length===sunUnlocks.length&&effects.every(effect=>sunUnlocks.includes(effect)))return;
  sunUnlocks=[...effects];
  startSuns();
}
export function clearPortalAnimations():void {
  suns?.destroy();suns=null;
  sunUnlocks=[];
  sunSites=[];
  stop();owner?.removeHandler('destroy',clearPortalAnimations);owner=null;seed=null;
  publish({status:state.enabled?'waiting':'off',stats:null,error:null});
}
/** A neutral terrain surface always gets its quest foregrounds. The setting only controls animation. */
export function installPortalAnimations(viewer:any,current:PortalSeed,effects:readonly SunEffect[]=[],neutralMoons=true,previews?:SunPreviews):void {
  clearPortalAnimations();owner=viewer;seed=current;owner.addHandler('destroy',clearPortalAnimations);
  sunUnlocks=[...effects];
  sunSites=neutralMoons?questSunSites(current.pixelScenesByPW?.['0,0']??[]):[];
  startSuns(previews);
  if(state.enabled)void start();
}
onPortalAnimationsChange(setPortalGPUEnabled);
onSpoilerFreeChange(()=>{overlay?.setEnabled(!isSpoilerFree());startSuns();if(overlay)publish({stats:overlay.stats()});});
export function getPortalAnimationStats(){return overlay?.stats()??state;}
if(typeof window!=='undefined')(window as any).__portalOverlayStats=getPortalAnimationStats;
export function getSunAnimationStats(){return suns?.stats()??{status:'disabled'};}
if(typeof window!=='undefined')(window as any).__sunOverlayStats=getSunAnimationStats;
