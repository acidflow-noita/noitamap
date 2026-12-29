// The current linked program selects the primitive, including after a
// context restore or a permanent fallback to the ordinary terrain shader.
export function drawTerrainRect(gl: WebGL2RenderingContext, pointRect: WebGLUniformLocation | null,
  x: number, y: number, width: number, height: number) {
  gl.viewport(x, y, width, height);
  if (pointRect) {
    gl.uniform4i(pointRect, x, y, width, height);
    gl.drawArrays(gl.POINTS, 0, width * height);
  } else {
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
