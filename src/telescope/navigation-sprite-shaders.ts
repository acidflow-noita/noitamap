/** With smoothing disabled, some engines still interpolate a reduced
 * sprite. Test the same software Canvas used for the stationary foreground.
 * This tiny probe runs when linking the overlay program, never per frame. */
export function filtersReducedImages() {
  if (typeof OffscreenCanvas === 'undefined') return false;
  try {
    const source = new OffscreenCanvas(2, 2);
    const paint = source.getContext('2d', { willReadFrequently: true });
    const target = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
    if (!paint || !target) return false;
    paint.fillStyle = 'red'; paint.fillRect(0, 0, 2, 1);
    paint.fillStyle = 'blue'; paint.fillRect(0, 1, 2, 1);
    target.imageSmoothingEnabled = false;
    target.drawImage(source, 0, 0, 1, 1);
    const pixel = target.getImageData(0, 0, 1, 1).data;
    return pixel[0] > 0 && pixel[2] > 0;
  } catch { return false; }
}

/** A subpixel sprite can cover a pixel without covering its centre. Expand
 * the quad by half a device pixel and measure the original rectangle in the
 * fragment shader. The ordinary rotated/affine drawer has its own shaders. */
export function navigationSpriteShaders() {
  const vertex = `#version 300 es
layout(location=0) in vec4 rect;
layout(location=1) in vec4 region;
uniform mat3 camera;
uniform vec2 screen;
flat out vec4 area;
flat out vec4 bounds;
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vec2 size = region.z < 0. ? rect.wz : rect.zw;
  vec2 scale = vec2(camera[0].x, camera[1].y);
  vec2 start = (rect.xy + .5 * (rect.zw - size)) * scale + camera[2].xy;
  vec2 extent = size * scale;
  vec2 p = start + corner * extent + (corner - .5);
  gl_Position = vec4((2. * p / screen - 1.) * vec2(1., -1.), 0., 1.);
  area = vec4(start, extent);
  bounds = region;
}`;
  const fragment = `#version 300 es
precision highp float;
uniform vec2 screen;
uniform sampler2D sheet;
flat in vec4 area;
flat in vec4 bounds;
out vec4 color;
const bool filtered = ${filtersReducedImages()};
vec4 sampleAt(vec2 p, vec2 size) {
  // Clamp each tap independently. The atlas gutter is only one pixel wide.
  return texelFetch(sheet, ivec2(bounds.xy + clamp(p, vec2(0.), size - 1.)), 0);
}
void main() {
  vec2 p = vec2(gl_FragCoord.x, screen.y - gl_FragCoord.y) - area.xy;
  float alpha = 255.;
  if (filtered || min(area.z, area.w) < 1.) {
    vec2 covered = min(area.zw, p + .5) - max(vec2(0.), p - .5);
    if (min(covered.x, covered.y) <= 0.) discard;
    alpha = floor(covered.x * covered.y * 255.);
  } else if (any(lessThanEqual(p, vec2(0.))) || any(greaterThan(p, area.zw))) discard;
  vec2 uv = p / area.zw;
  if (bounds.z < 0.) uv = vec2(1. - uv.y, uv.x);
  vec2 size = abs(bounds.zw);
  // Device-sized edge patches are already sampled. Avoid moving a
  // texel off its exact centre through a divide/multiply round trip.
  vec2 texel = all(equal(area.zw, bounds.zw)) ? p : uv * size;
  if (!filtered) {
    color = sampleAt(ceil(texel) - 1., size) * (alpha / 255.);
    return;
  }
  // Match the four-bit interpolation weights and byte rounding of native
  // filtered draws. Interpolating the packed texture would bleed neighbours.
  vec2 base = floor(texel - .5), weight = floor(fract(texel - .5) * 16.) / 16.;
  vec4 a = mix(sampleAt(base, size), sampleAt(base + vec2(1., 0.), size), weight.x);
  vec4 b = mix(sampleAt(base + vec2(0., 1.), size), sampleAt(base + 1., size), weight.x);
  vec4 bytes = floor(mix(a, b, weight.y) * 255. + .0001);
  color = floor(bytes * ((alpha + 1.) / 256.)) / 255.;
}`;
  return [vertex, fragment] as const;
}
