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
  const sampling = `const bool filtered = ${filtersReducedImages()};
// Match the software raster's separate float product and sum. A fused
// operation can choose the adjacent texel at large world coordinates.
vec2 projected(vec2 point, vec2 scale) {
  vec2 product = point * scale;
  return sign(product) * abs(product);
}`;
  const vertex = `#version 300 es
layout(location=0) in vec4 rect;
layout(location=1) in vec4 region;
uniform mat3 camera;
uniform vec4 screen;
flat out vec4 area;
flat out vec4 sampleMatrix;
flat out vec4 bounds;
${sampling}
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vec2 scale = vec2(camera[0].x, camera[1].y);
  vec2 start, extent;
  if (all(equal(region.zw, rect.zw))) {
    start = projected(rect.xy, scale) + camera[2].xy;
    vec2 end = projected(rect.xy + rect.zw, scale) + camera[2].xy;
    extent = end - start;
    sampleMatrix = vec4(screen.zw, -start * screen.zw);
  } else {
    vec2 size = region.z < 0. ? rect.wz : rect.zw;
    start = (rect.xy + .5 * (rect.zw - size)) * scale + camera[2].xy;
    extent = size * scale;
    sampleMatrix = vec4(0.);
  }
  vec2 p = start + corner * extent + (corner - .5);
  gl_Position = vec4((2. * p / screen.xy - 1.) * vec2(1., -1.), 0., 1.);
  area = vec4(start, extent);
  bounds = region;
}`;
  const fragment = `#version 300 es
precision highp float;
uniform vec4 screen;
uniform sampler2D sheet;
uniform vec2 viewportOrigin;
flat in vec4 area;
flat in vec4 sampleMatrix;
flat in vec4 bounds;
out vec4 color;
${sampling}
vec4 sampleAt(vec2 p, vec2 size) {
  // Clamp each tap independently. The atlas gutter is only one pixel wide.
  return texelFetch(sheet, ivec2(bounds.xy + clamp(p, vec2(0.), size - 1.)), 0);
}
void main() {
  vec2 center = vec2(gl_FragCoord.x, screen.y - gl_FragCoord.y) + viewportOrigin;
  vec2 p = center - area.xy;
  float alpha = 255.;
  // Classify one-pixel markers before subtracting their rounded edges.
  bool subpixel = sampleMatrix.x > 0. ? any(lessThan(bounds.zw, sampleMatrix.xy)) : min(area.z, area.w) < 1.;
  if (filtered || subpixel) {
    vec2 covered = min(area.zw, p + .5) - max(vec2(0.), p - .5);
    if (min(covered.x, covered.y) <= 0.) discard;
    alpha = floor(covered.x * covered.y * 255.);
  } else if (any(lessThanEqual(p, vec2(0.))) || any(greaterThan(p, area.zw))) discard;
  vec2 size = abs(bounds.zw);
  vec2 texel;
  if (sampleMatrix.x > 0.) {
    // Project the first visible pixel once, then step across the row in
    // source pixels. Filtered spans include the partially covered edge.
    float first = max(0., floor(area.x + (filtered ? 0. : .5))) + .5;
    if (subpixel && !filtered) first = center.x;
    texel = projected(vec2(first, center.y), sampleMatrix.xy) + sampleMatrix.zw;
    texel.x += (center.x - first) * sampleMatrix.x;
  } else {
    vec2 uv = p / area.zw;
    if (bounds.z < 0.) uv = vec2(1. - uv.y, uv.x);
    texel = all(equal(area.zw, bounds.zw)) ? p : uv * size;
  }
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
