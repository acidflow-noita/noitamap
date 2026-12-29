import { TRANSPARENT_MATTE_COLOR } from '../../portals/suns/runtime/alpha.mjs';
import { DEFAULT_LIGHTING, LIGHTING_CONSTANTS, NOITA_LIGHTING_GLSL } from '../../portals/suns/runtime/noita-lighting.mjs';

// The map has its own background. Choose direct light so zero emission
// preserves the original map colors, then keep the output premultiplied.
const { ambient } = DEFAULT_LIGHTING;
const { gamma, directPower, directScale, glowCutoff } = LIGHTING_CONSTANTS;
const exposure = (1 - ambient) ** (gamma / directPower) / directScale;
const matte = [16, 8, 0].map(shift => (TRANSPARENT_MATTE_COLOR >> shift) & 255).join(', ');
const lighting = `
${NOITA_LIGHTING_GLSL}
vec3 previewGlow = vec3(0.);
void lightPreview() {
    if (!any(greaterThan(previewGlow, vec3(0.)))) return;
    // Use the same transparent reference surface as unmatteRGBA. The
    // background remains visible behind air and translucent pool edges.
    vec3 bg = vec3(${matte}) / 255.;
    vec3 rgb = noitaComposite(outColor, previewGlow, bg, true, vec3(${exposure}),
                               vec3(0.), ${ambient}, vec3(1.));
    vec3 coverage = max((rgb - bg) / (1. - bg), (bg - rgb) / bg);
    float a = max(outColor.a, max(coverage.r, max(coverage.g, coverage.b)));
    outColor = vec4(rgb - bg * (1. - a), a);
}
`;

export const previewLighting = { lighting, glowCutoff };
