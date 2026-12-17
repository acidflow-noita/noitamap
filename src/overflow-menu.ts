/**
 * overflow-menu.ts
 *
 * Relocates secondary controls into the "..." (more) dropdown on dynamic maps
 * and on static maps at narrow desktop widths. Wider static layouts and the
 * expanded mobile menu retain their overlay controls in the navbar.
 *
 * The controls are MOVED, not recreated: reparenting a live DOM node preserves
 * its event listeners and Bootstrap instances, so the delegated overlay handler
 * (main.ts) and every other listener keep
 * working unchanged.
 *
 * Each moved element leaves behind a placeholder comment node marking its
 * original navbar position, so it can be restored exactly where it was.
 */

import { isDynamicMap } from "./data_sources/tile_data";
const NARROW_DESKTOP_QUERY = "(min-width: 1024px) and (max-width: 1279.98px)";

// Navbar element ids to tuck into the more-menu on the dynamic map, in the
// order they should appear inside the menu. The overlay group is the bulky
// one; the rest are single icon buttons/dropdowns.
const OVERFLOW_IDS = [
  "spoilerFreeToggle", // the visible control is the sibling <label>, handled specially
  "shareButton",
  "dynamicNerdModeButton",
  "overlay-selector",
];

interface Relocated {
  el: HTMLElement;
  placeholder: Comment;
}

let relocated: Relocated[] = [];
let inMenu = false;
let hasSeedControls = false;
let narrowDesktop: MediaQueryList | undefined;

// The same controls are compact icons in the toolbar and named actions in More.
// A normal i18n span keeps the visible text current during language changes.
function suppressToolbarHelp(event: Event): void {
  event.preventDefault();
}

/** Move the v6 nested label/input as one control, preserving listeners and state. */
function resolveElements(id: string): HTMLElement[] {
  if (id === "spoilerFreeToggle") {
    const input = document.getElementById("spoilerFreeToggle");
    const label = document.querySelector<HTMLElement>('label[for="spoilerFreeToggle"]');
    return label?.contains(input) ? [label] : [input, label].filter((e): e is HTMLElement => !!e);
  }
  const el = document.getElementById(id);
  return el ? [el] : [];
}

function moveIntoMenu(): void {
  if (inMenu) return;
  const slot = document.getElementById("more-menu-controls");
  if (!slot) return;

  for (const id of OVERFLOW_IDS) {
    for (const el of resolveElements(id)) {
      const placeholder = document.createComment(`overflow:${el.id || id}`);
      el.parentNode?.insertBefore(placeholder, el);
      slot.appendChild(el);
      relocated.push({ el, placeholder });
    }
  }
  for (const action of slot.querySelectorAll<HTMLElement>(".icon-button[data-i18n-title]")) {
    const label = document.createElement("span");
    label.className = "more-action-label";
    label.dataset.i18n = action.dataset.i18nTitle;
    label.textContent = action.dataset.bsTitle ?? "";
    action.append(label);
  }
  slot.addEventListener("show.bs.popover", suppressToolbarHelp);
  inMenu = relocated.length > 0;
  toggleDivider(inMenu);
}

function restoreToNavbar(): void {
  if (!inMenu) return;
  const slot = document.getElementById("more-menu-controls");
  slot?.removeEventListener("show.bs.popover", suppressToolbarHelp);
  slot?.querySelectorAll(".more-action-label").forEach(label => label.remove());
  // Restore in reverse so earlier placeholders remain valid as later nodes move.
  for (let i = relocated.length - 1; i >= 0; i--) {
    const { el, placeholder } = relocated[i];
    placeholder.parentNode?.insertBefore(el, placeholder);
    placeholder.remove();
  }
  relocated = [];
  inMenu = false;
  toggleDivider(false);
}

/** Hide the slot + divider when nothing is tucked away, so the menu doesn't
 *  show an empty controls row with a stray divider on static maps. */
function toggleDivider(show: boolean): void {
  const slot = document.getElementById("more-menu-controls-slot");
  const divider = document.getElementById("more-menu-controls-divider");
  slot?.classList.toggle("d-none", !show);
  divider?.classList.toggle("d-none", !show);
}

/**
 * Sync the overflow menu to the active map. Call from the same choke point that
 * toggles dynamic-map UI visibility (updateDynamicUIVisibility).
 */
function syncOverflowMenu(): void {
  if (hasSeedControls || narrowDesktop?.matches) moveIntoMenu();
  else restoreToNavbar();
}

export function updateOverflowMenu(currentMap: string, classicLocked = false): void {
  hasSeedControls = classicLocked || isDynamicMap(currentMap);
  if (!narrowDesktop && typeof window.matchMedia === "function") {
    narrowDesktop = window.matchMedia(NARROW_DESKTOP_QUERY);
    narrowDesktop.addEventListener("change", syncOverflowMenu);
  }
  syncOverflowMenu();
}

/** Keep the existing boundaries toggle between Generate and Report. These
 * primary controls stay in the navbar when secondary overlays move to More. */
export function placeBiomeBoundariesButton(): void {
  const boundaries = document.getElementById("biome-boundaries-ui-wrapper");
  if (!boundaries) return;
  const generate = document.getElementById("dynamicGenerateWrapper");
  const report = document.getElementById("seed-report-ui-wrapper");
  if (generate?.parentElement) generate.after(boundaries);
  else if (report?.parentElement) report.before(boundaries);
  if (report && boundaries.parentElement) boundaries.after(report);
}

/**
 * Move the "..." button to the end of the navbar row so it sits after the
 * last-injected control (Get Pro / auth container). Call once, after all
 * runtime-injected navbar buttons (auth, drawing, seed report) exist.
 */
export function placeMoreMenuLast(): void {
  const menu = document.getElementById("more-menu");
  const container = menu?.parentElement;
  if (menu && container) container.appendChild(menu);
}
