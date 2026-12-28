/** Submit both shaders before asking the driver for any status. Firefox can
 * otherwise hold the page thread inside LINK_STATUS for the whole compile. */
export async function linkTerrainProgram(
  gl: WebGL2RenderingContext, program: WebGLProgram,
  vertex: string, fragment: string,
  { signal, initializeCanvas = false, statusAfter }: {
    signal?: AbortSignal; initializeCanvas?: boolean; statusAfter?: Promise<void>;
  } = {},
): Promise<void> {
  const parallel = gl.getExtension?.('KHR_parallel_shader_compile');
  const shaders: WebGLShader[] = [];
  let fence: WebGLSync | null = null;
  try {
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
      const shader = gl.createShader(type);
      if (!shader) throw new Error('Could not allocate terrain shader');
      shaders.push(shader);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    // When KHR is absent, put a fence behind the submitted link. Polling it
    // with a zero timeout lets cache and artwork callbacks run on the page.
    if (!parallel && gl.fenceSync) {
      fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      if (!fence) throw new Error('Could not fence terrain program link');
      // Firefox on ANGLE can leave a link-only fence idle for over a
      // second even after flush(). Initialize the blank startup target in
      // that same batch. A later link must preserve the displayed canvas.
      if (initializeCanvas) gl.clearBufferfv(gl.COLOR, 0, new Float32Array(4));
    }
    if (parallel || fence) {
      const started = performance.now();
      gl.flush();
      // Firefox can block on LINK_STATUS for a *different* program linking
      // on this context, even when our own fence has already signaled.
      if (statusAfter) await statusAfter;
      for (;;) {
        signal?.throwIfAborted();
        if (parallel) {
          if (gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR)) break;
        } else {
          // The link and fence were already flushed. Repeating the flush
          // during polling can block Firefox for the rest of a cold link.
          const status = gl.clientWaitSync(fence!, 0, 0);
          if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) break;
          if (status === gl.WAIT_FAILED) throw new Error('Terrain program fence failed');
        }
        if (gl.isContextLost() || performance.now() - started > 30_000)
          throw new Error('Terrain shader compilation did not complete');
        await new Promise<void>(resolve => setTimeout(resolve, 8));
      }
    }
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const logs = [gl.getProgramInfoLog(program), ...shaders.map(shader => gl.getShaderInfoLog(shader))];
      throw new Error('Terrain shader link failed: ' + logs.filter(Boolean).join('\n'));
    }
  } finally {
    if (fence) gl.deleteSync(fence);
    for (const shader of shaders) gl.deleteShader(shader);
  }
}
