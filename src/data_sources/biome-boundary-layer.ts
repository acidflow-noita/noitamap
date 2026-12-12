import { biomeBoundaries } from '../drawing/biome-boundaries';
import { describeBiome } from './biome-names';
import { biomePathBounds } from './biome-path-bounds';

// Search and drawing share the same authored world coordinates. The source
// order also determines which names are returned by creature spawn links.
export const biomeGeometry = biomeBoundaries.map(boundary => ({
  ...boundary, bounds: biomePathBounds(boundary.path),
}));

// Global tooltip element for biome names
let biomeTooltip: HTMLDivElement | null = null;

function getBiomeTooltip(): HTMLDivElement {
  if (!biomeTooltip?.isConnected) {
    biomeTooltip = document.createElement('div');
    biomeTooltip.id = 'biome-tooltip';
    biomeTooltip.style.position = 'fixed';
    biomeTooltip.style.pointerEvents = 'none';
    biomeTooltip.style.backgroundColor = 'rgba(0, 0, 0, 0.85)';
    biomeTooltip.style.color = '#ffffff';
    biomeTooltip.style.padding = '8px 12px';
    biomeTooltip.style.borderRadius = '4px';
    biomeTooltip.style.fontSize = '14px';
    biomeTooltip.style.fontWeight = 'bold';
    biomeTooltip.style.zIndex = '10000';
    biomeTooltip.style.display = 'none';
    biomeTooltip.style.whiteSpace = 'nowrap';
    biomeTooltip.style.border = '2px solid rgba(255, 255, 255, 0.3)';
    biomeTooltip.style.boxShadow = '0 2px 8px rgba(0, 0, 0, 0.5)';
    document.body.appendChild(biomeTooltip);
  }
  return biomeTooltip;
}

export function hideBiomeTooltip(): void {
  if (biomeTooltip) biomeTooltip.style.display = 'none';
}

const pending = new WeakMap<HTMLElement, () => void>();

/** Materialize synchronously for a toggle, creature link or console filter.
 * A discarded map drops its own pending layer with its OSD wrapper. */
export function ensureBiomeBoundaries(root: HTMLElement): void {
  for (const layer of root.querySelectorAll<HTMLElement>('.overlay.biomeBoundaries')) {
    pending.get(layer)?.();
  }
}

/** All polygons already use absolute game coordinates, so one OSD rectangle
 * can track the camera for the entire layer, even when the layer is hidden. */
export function createBiomeBoundaryLayer(mapName: string) {
  const regions = biomeGeometry.filter(region => region.maps.includes(mapName) && region.bounds);
  if (!regions.length) return;
  // Preserve the original OSD overlay paint order, including ties.
  regions.sort((a, b) => a.bounds!.y - b.bounds!.y);
  const x = Math.min(...regions.map(region => region.bounds!.x));
  const y = regions[0].bounds!.y;
  const width = Math.max(...regions.map(region => region.bounds!.x + region.bounds!.width)) - x;
  const height = Math.max(...regions.map(region => region.bounds!.y + region.bounds!.height)) - y;
  const element = document.createElement('div');
  element.className = 'overlay biomeBoundaries';
  element.style.pointerEvents = 'none';

  function populate() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', [x, y, width, height].join(' '));
    svg.style.cssText = 'position:absolute; inset:0; width:100%; height:100%; overflow:visible; pointer-events:none';
    for (const { text, biomeName, color, path } of regions) {
      const group = document.createElementNS(ns, 'g');
      group.classList.add('biome-overlay-path');
      group.dataset.biomeName = text;
      if (biomeName) group.dataset.biomeSlug = biomeName.replace(/^biome_/, '');
      // Separate polygons preserve both the fill rule and the hover hit area.
      for (const command of path.split(/(?=M)/)) {
        const polygon = command.trim();
        if (!polygon) continue;
        const shape = document.createElementNS(ns, 'path');
        shape.setAttribute('d', polygon);
        shape.style.color = color;
        group.appendChild(shape);
      }
      group.addEventListener('mouseenter', () => {
        const tooltip = getBiomeTooltip();
        const description = describeBiome(text, biomeName ?? '');
        const filename = document.createElement('span');
        filename.style.cssText = "font-family: Inter, sans-serif; font-feature-settings: 'tnum', 'zero', 'cv09', 'cv02', 'cv03', 'cv04'; font-weight: 400; opacity: 0.7;";
        filename.textContent = '(' + description.internalName + ')';
        tooltip.replaceChildren(document.createTextNode(description.displayName), document.createElement('br'), filename);
        tooltip.style.display = 'block';
      });
      group.addEventListener('mouseleave', hideBiomeTooltip);
      svg.appendChild(group);
    }
    svg.addEventListener('mousemove', event => {
      const tooltip = getBiomeTooltip();
      tooltip.style.left = event.clientX + 20 + 'px';
      tooltip.style.top = event.clientY - 60 + 'px';
    });
    element.appendChild(svg);
    pending.delete(element);
  }

  // Map changes can retain the previous layer's visibility.
  if (document.getElementById('osContainer')?.classList.contains('show-biomeBoundaries')) populate();
  else pending.set(element, populate);
  return { element, bounds: { x, y, width, height } };
}
