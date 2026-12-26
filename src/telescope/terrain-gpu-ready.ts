// Firefox on Windows can leave an otherwise complete draw behind a pending
// ANGLE fence for over a second. A second flush alone does not wake it.
// A zero-draw occlusion query submits real work without touching the image.
// Both occlusion targets share a slot. Leave an existing query untouched.
function submitPendingFrame(gl: WebGL2RenderingContext) {
  if (typeof navigator === 'undefined' || !/Windows.*Firefox\//.test(navigator.userAgent)) return;
  if (gl.getQuery(gl.ANY_SAMPLES_PASSED, gl.CURRENT_QUERY) ||
      gl.getQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, gl.CURRENT_QUERY)) return;
  const query = gl.createQuery();
  if (!query) return;
  try {
    gl.beginQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, query);
    gl.endQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE);
  } finally {
    gl.deleteQuery(query);
  }
  gl.flush();
}

/** Wait for first-use GPU work without making Canvas drawImage synchronously
 * wait for driver compilation. Readiness and cancellation control the wait. */
export async function waitForTerrainGPU(gl: WebGL2RenderingContext, signal?: AbortSignal, nextPoll?: () => Promise<void>): Promise<void> {
  signal?.throwIfAborted();
  const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  if (!fence) throw new Error('Terrain GPU fence unavailable');
  gl.flush();
  const deadline = performance.now() + 30_000;
  let pending = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      if (gl.isContextLost()) throw new Error('Terrain GPU context lost');
      const status = gl.clientWaitSync(fence, 0, 0);
      if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) return;
      if (status === gl.WAIT_FAILED) throw new Error('Terrain GPU frame failed');
      // Check the fence first so a completed draw in a suspended tab still wins.
      if (performance.now() >= deadline) throw new Error('Terrain GPU frame timed out');
      // Only a stalled first frame on the main thread needs this once.
      // Completion still depends on the original fence signalling.
      if (!nextPoll && ++pending === 5) submitPendingFrame(gl);
      if (nextPoll) await nextPoll();
      else await new Promise<void>((resolve, reject) => {
        // A tab receiving a mod URL may have a one-Hz animation clock.
        // The fence, not the timer, decides whether the image is complete.
        const tick = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          resolve();
        };
        const frame = requestAnimationFrame(tick);
        const timer = setTimeout(() => { cancelAnimationFrame(frame); tick(); }, 16);
        const abort = () => {
          clearTimeout(timer);
          cancelAnimationFrame(frame);
          reject(signal?.reason);
        };
        signal?.addEventListener('abort', abort, { once: true });
      });
    }
  } finally { gl.deleteSync(fence); }
}
