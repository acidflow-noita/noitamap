import { showOpeningCamera } from './opening-camera';

/** A cold link can stall a second WebGL context for several seconds on
 * drivers without parallel compilation. Give an already requested preview
 * a short first turn. Late images wait asynchronously for the link instead of
 * blocking the page in getContext(). Each request owns its own queue. */
export function openingCameraQueue() {
  let preview: Promise<void> | undefined, linking: Promise<void> | undefined;
  return {
    show(viewer: any, world: string, signal: AbortSignal) {
      preview = showOpeningCamera(viewer, world, signal, () => linking).then(surface => {
        if (!surface || signal.aborted || document.hidden) return;
        // The compositor still needs to present the blit. Linking in the
        // same turn can stop frame callbacks even though JS timers run.
        return new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
      }).catch(() => {});
    },
    async link(start: () => Promise<void>) {
      if (preview) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([preview, new Promise<void>(resolve => { timer = setTimeout(resolve, 120); })]);
        } finally { clearTimeout(timer); }
      }
      linking = start();
      try { await linking; }
      finally { linking = undefined; }
    },
  };
}
