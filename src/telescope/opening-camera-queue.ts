import { canRestoreOpeningTerrain, showOpeningCamera } from './opening-camera';

async function allowTime(work: Promise<void>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([work, new Promise<void>(resolve => { timer = setTimeout(resolve, ms); })]);
  } finally { clearTimeout(timer); }
}

/** A cold link can stall a second WebGL context for several seconds on
 * drivers without parallel compilation. Give an already requested preview
 * a short first turn. Late images wait asynchronously for the link instead of
 * blocking the page in getContext(). Each request owns its own queue. */
export function openingCameraQueue() {
  let preview: Promise<void> | undefined, plane: Promise<void> | undefined, linking: Promise<void> | undefined;
  return {
    show(viewer: any, world: string, signal: AbortSignal) {
      preview = showOpeningCamera(viewer, world, signal, () => linking).then(surface => {
        if (!surface || signal.aborted || document.hidden || linking) return;
        // The compositor still needs to present the blit. Linking in the
        // same turn can stop frame callbacks even though JS timers run.
        const present = () => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
        if (typeof surface === 'object') {
          plane = surface.mounted.then(attached => {
            if (attached && !signal.aborted && !document.hidden) return present();
          });
          return;
        }
        return present();
      }).catch(() => {});
    },
    async link(start: () => Promise<void>) {
      if (preview) {
        // Misses resolve at once. A slow decode on Windows Firefox can
        // otherwise lose the GL upload to a link lasting several seconds.
        await allowTime(preview, canRestoreOpeningTerrain() ? 320 : 120);
        // A lone GL plane needs the current rooms before it can be mounted.
        // A missing or rejected layer must never hold up the live renderer.
        if (plane) await allowTime(plane, 550);
      }
      linking = start();
      try { await linking; }
      finally { linking = undefined; }
    },
  };
}
