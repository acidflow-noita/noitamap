import { createNGPlusLevelPicker } from './ng-plus-level-picker';
import * as bootstrap from "./bootstrap";
/**
 * dynamic_ui.ts
 *
 * Builds and manages the dynamic map toolbar.
 * Shown on maps with seed generation.
 */

import i18next from "i18next";
import { fetchDailySeed, fetchPreviousDailySeed, getCachedDailySeedIdentity, subscribeDailySeedIdentity } from "./data_sources/daily_seed";
import { updateURLWithSeed, updateURLWithNGPlus } from "./data_sources/url";
import { getCurrentDynamicSeed, getCompletedDynamicSeed, runDynamicMap, runDynamicMapFromURL } from "./dynamic-map";
import type { DynamicMapOptions } from "./dynamic-map";
import { isSpoilerFree } from "./spoiler-free";
import { CLASSIC_SEED } from "./start-map";
import { updateOverflowMenu } from "./overflow-menu";
import { dailyMapPrefix, getDailyBakeStatus, getDailyBakeProgress, refreshDailyBakeProgress, subscribeDailyBakeStatus } from './telescope/daily-bake-status';
import { localBakeTime, scheduledBakeReadyAt } from './telescope/daily-bake-progress';

const NERD_MODE_URL = "https://lymm37.github.io/noita-telescope/";
import { isDynamicMap, NG_PLUS_MAP, NIGHTMARE_DEFAULT_SEED } from "./data_sources/tile_data";

// Noita seeds are 32-bit signed ints; valid range is 1 .. 2147483647.
const MIN_SEED = 1;
const MAX_SEED = 2147483647;

/** Tri-state for seed-input flavouring. "daily" = today's daily, drawn teal.
 *  "previousDaily" = yesterday's daily, drawn yellow. "custom" = arbitrary
 *  user-entered seed, default colour. */
export type SeedKind = "daily" | "previousDaily" | "custom";

// ─── State ───────────────────────────────────────────────────────────────────

let toolbarEl: HTMLElement | null = null;
let toolbarItems: HTMLElement[] = [];
let classicLocked = false;
let seedInput: HTMLInputElement | null = null;
let ngPlusPicker: ReturnType<typeof createNGPlusLevelPicker> | null = null;
let generateBtn: HTMLButtonElement | null = null;
let dailySeedBtn: HTMLButtonElement | null = null;
let prevDailySeedBtn: HTMLButtonElement | null = null;
let dynamicOpts: DynamicMapOptions | null = null;
let isBusy = false;
let pendingToolbarLookup = false;
let toolbarRequestId = 0;
let generatePopoverInstance: any = null;
let resolvedInputSeed: number | null = null;
let seedInputEdited = false;
let unsubscribeDailyIdentity: (() => void) | undefined;
let unsubscribeDailyBakeStatus: (() => void) | undefined;
let loadingStripRevision = 0;
let loadingStripHideTimer: ReturnType<typeof setTimeout> | undefined;
let loadingStripHideElement: HTMLElement | undefined;

// ─── Build ───────────────────────────────────────────────────────────────────

/** Disabled buttons receive no pointer events. Put the explanation on a
 * focusable parent so it also works with the keyboard and touch. */
function explainClassicLock(host: HTMLElement, labelKey: string, button?: HTMLButtonElement) {
  if (button) {
    button.disabled = true;
    button.removeAttribute('data-bs-toggle');
    button.removeAttribute('data-noitamap-popover');
    host.setAttribute('aria-disabled', 'true');
    host.setAttribute('role', 'button');
    host.tabIndex = 0;
  }
  host.classList.add('classic-locked-control');
  host.dataset.popoverTouch = 'info';
  host.setAttribute('aria-label', i18next.t(labelKey));
  host.dataset.noitamapPopover = '';
  host.dataset.bsPlacement = 'bottom';
  host.dataset.bsTrigger = 'hover focus';
  host.dataset.i18nTitle = 'mapSettings.actionDisabled';
  host.dataset.i18nContent = 'mapSettings.classicLocked';
  host.dataset.bsTitle = i18next.t('mapSettings.actionDisabled');
  host.dataset.bsContent = i18next.t('mapSettings.classicLocked');
  host.removeAttribute('data-popover-owner');
  host.removeAttribute('data-bs-html');
  host.addEventListener('click', () => host.focus());
}

/** Create and inject the dynamic map toolbar into the nav button container. */
export function createDynamicUI(opts: DynamicMapOptions, locked = false): void {
  dynamicOpts = opts;
  classicLocked = locked;

  const buttonContainer = document.querySelector<HTMLElement>(".navbar-controls");
  if (!buttonContainer) return;

  // An invisible anchor comment marks where the dynamic buttons get inserted.
  // Buttons are inserted as DIRECT children of the navbar row (no wrapper div)
  // so every gap between every pair of adjacent items comes from the single
  // `gap` on the navbar row — no nested flex-container/flex-item discrepancy.
  toolbarEl = document.createElement("span");
  toolbarEl.id = "dynamic-map-toolbar";
  toolbarEl.style.display = "none"; // keep for translation-refresh queries below (no-op in layout)

  // ── Previous Daily Seed button (icon-only, sits to the left of Daily) ──
  prevDailySeedBtn = document.createElement("button");
  prevDailySeedBtn.id = "dynamicPrevDailySeedButton";
  prevDailySeedBtn.className = "icon-button btn btn-sm btn-outline theme-warning text-nowrap";
  prevDailySeedBtn.setAttribute("data-noitamap-popover", "");
  prevDailySeedBtn.setAttribute("data-bs-placement", "bottom");
  prevDailySeedBtn.setAttribute("data-bs-trigger", "hover focus");
  prevDailySeedBtn.setAttribute("data-i18n-title", "dynamicMap.previousDaily");
  prevDailySeedBtn.setAttribute("data-bs-title", i18next.t("dynamicMap.previousDaily"));
  prevDailySeedBtn.setAttribute("data-i18n-content", "dynamicMap.previousDailyDescription");
  prevDailySeedBtn.setAttribute("data-bs-content", i18next.t("dynamicMap.previousDailyDescription"));
  prevDailySeedBtn.setAttribute("tabindex", "0");
  prevDailySeedBtn.innerHTML = `<i class="bi bi-calendar2-event"></i>`;
  prevDailySeedBtn.addEventListener("click", () => onPrevDailySeedClick());
  toolbarItems.push(prevDailySeedBtn);

  // ── Daily Seed button ──
  dailySeedBtn = document.createElement("button");
  dailySeedBtn.id = "dynamicDailySeedButton";
  dailySeedBtn.className = "icon-button btn btn-sm btn-outline theme-info text-nowrap";
  // Popover (same style as share button / overlay toggles)
  dailySeedBtn.setAttribute("data-noitamap-popover", "");
  dailySeedBtn.setAttribute("data-bs-placement", "bottom");
  dailySeedBtn.setAttribute("data-bs-trigger", "hover focus");
  dailySeedBtn.setAttribute("data-i18n-title", "dynamicMap.daily");
  dailySeedBtn.setAttribute("data-bs-title", i18next.t("dynamicMap.daily"));
  dailySeedBtn.setAttribute("data-i18n-content", "dynamicMap.dailyDescription");
  dailySeedBtn.setAttribute("data-bs-content", i18next.t("dynamicMap.dailyDescription"));
  dailySeedBtn.setAttribute("tabindex", "0");
  dailySeedBtn.innerHTML = `<i class="bi bi-calendar-heart"></i><span class="d-none xl:d-inline" data-i18n="dynamicMap.daily">${i18next.t("dynamicMap.daily")}</span>`;
  dailySeedBtn.addEventListener("click", () => onDailySeedClick());
  toolbarItems.push(dailySeedBtn);

  // ── Seed input ──
  seedInput = document.createElement("input");
  seedInput.id = "dynamicSeedInput";
  seedInput.type = "text";
  seedInput.inputMode = "numeric";
  seedInput.pattern = "[0-9]*";
  seedInput.maxLength = 10;
  seedInput.size = 10;
  seedInput.min = String(MIN_SEED);
  seedInput.max = String(MAX_SEED);
  seedInput.className = "form-control form-control-sm";
  if (isSpoilerFree()) {
    seedInput.style.webkitTextSecurity = "disc";
  }
  seedInput.setAttribute("data-i18n-placeholder", "dynamicMap.placeholder");
  seedInput.placeholder = i18next.t("dynamicMap.placeholder");
  // Popover -- title is the section, content is set dynamically by updateSeedTooltip()
  seedInput.setAttribute("data-noitamap-popover", "");
  seedInput.setAttribute("data-popover-owner", "dynamic-seed");
  seedInput.setAttribute("data-bs-placement", "bottom");
  seedInput.setAttribute("data-bs-trigger", "hover focus");
  seedInput.setAttribute("data-bs-title", i18next.t("dynamicMap.placeholder"));
  seedInput.setAttribute("data-bs-content", i18next.t("dynamicMap.seedTooltipCustom"));
  seedInput.addEventListener("focus", () => {
    if (!classicLocked && !isBusy) dynamicOpts?.onSeedFocus?.();
  });
  seedInput.addEventListener("keydown", (ev) => {
    if (!classicLocked && ev.key === "Enter" && !ev.isComposing) {
      ev.preventDefault();
      void onGenerateClick();
    }
  });
  let cancelEdit: void | (() => void);
  seedInput.addEventListener("input", event => {
    cancelEdit?.();
    cancelEdit = undefined;
    seedInputEdited = true;
    resolvedInputSeed = null;
    if (seedInput) {
      let digits = seedInput.value.replace(/\D/g, "");
      // Clamp to the valid Noita seed range (1 .. 2147483647).
      if (digits) {
        const n = parseInt(digits, 10);
        if (n > MAX_SEED) digits = String(MAX_SEED);
      }
      seedInput.value = digits;
      seedInput.classList.remove("seed-daily");
      seedInput.classList.remove("seed-prev-daily");
      seedInput.classList.remove("seed-bake-unavailable", "seed-bake-pending");
      updateSeedTooltip("custom");
      if (!isBusy && Number(digits) >= MIN_SEED && Number(digits) !== getCompletedDynamicSeed()) {
        const input = event as InputEvent;
        const bulk = input.inputType === 'insertFromPaste' || (input.data?.length ?? 0) > 1;
        cancelEdit = dynamicOpts?.onSeedEdit?.(Number(digits), bulk);
      }
    }
    updateGenerateButtonState();
  });
  toolbarItems.push(seedInput);

  ngPlusPicker = createNGPlusLevelPicker(level => {
    if (!dynamicOpts) return;
    updateURLWithNGPlus(level);
    void runDynamicMapFromURL(dynamicOpts).catch(error => console.error("[DynamicUI] NG+ level change failed", error));
  });
  ngPlusPicker.button.setAttribute("aria-label", i18next.t("dynamicMap.ngPlusLevel"));
  toolbarItems.push(ngPlusPicker.element);

  // Wrapper span so popover works even when button is disabled (Bootstrap requirement)
  const generateWrapper = document.createElement("span");
  generateWrapper.id = "dynamicGenerateWrapper";
  generateWrapper.setAttribute("data-noitamap-popover", "");
  generateWrapper.setAttribute("data-bs-placement", "bottom");
  generateWrapper.setAttribute("data-bs-trigger", "hover focus");
  generateWrapper.setAttribute("data-bs-html", "true");
  generateWrapper.setAttribute("data-i18n-title", "dynamicMap.generate.label");
  generateWrapper.setAttribute("data-bs-title", i18next.t("dynamicMap.generate.label"));
  generateWrapper.setAttribute("data-bs-content", "");
  generateWrapper.setAttribute("tabindex", "0");

  generateBtn = document.createElement("button");
  generateBtn.id = "dynamicGenerateButton";
  generateBtn.className = "icon-button btn btn-sm btn-outline theme-secondary text-nowrap";
  generateBtn.innerHTML = `<i class="bi bi-play-fill"></i><span class="d-none xl:d-inline" data-i18n="dynamicMap.generate.label">${i18next.t("dynamicMap.generate.label")}</span>`;
  generateBtn.addEventListener("click", () => onGenerateClick());

  generateWrapper.appendChild(generateBtn);
  toolbarItems.push(generateWrapper);

  // ── Lymm's Telescope button ──
  const nerdBtn = document.createElement("a");
  nerdBtn.id = "dynamicNerdModeButton";
  nerdBtn.className = "icon-button btn btn-sm btn-outline theme-secondary text-nowrap";
  nerdBtn.href = NERD_MODE_URL;
  nerdBtn.target = "_blank";
  nerdBtn.rel = "noopener noreferrer";
  nerdBtn.innerHTML = `<i class="bi bi-box-arrow-up-right"></i><span data-i18n="dynamicMap.nerdMode.label">${i18next.t("dynamicMap.nerdMode.label")}</span>`;
  nerdBtn.addEventListener("click", () => {
    const seed = new URLSearchParams(window.location.search).get("se");
    const url = new URL(NERD_MODE_URL);
    if (seed) url.searchParams.set("seed", seed);
    if (dynamicOpts?.ngPlus) url.searchParams.set("ng", String(dynamicOpts.ngPlus));
    if (dynamicOpts?.gameMode === "nightmare") url.searchParams.set("gamemode", "nightmare");
    nerdBtn.href = url.href;
  });
  toolbarItems.push(nerdBtn);

  // Hide items initially; updateDynamicUIVisibility flips them on for dynamic maps.
  toolbarItems.forEach(el => { el.style.display = "none"; });

  const overlaySel = buttonContainer.querySelector("#overlay-selector");
  for (const el of toolbarItems) {
    if (overlaySel) buttonContainer.insertBefore(el, overlaySel);
    else buttonContainer.appendChild(el);
  }

  if (classicLocked) {
    const selector = document.querySelector<HTMLButtonElement>('#mapSelectorButton');
    if (selector?.parentElement) explainClassicLock(selector.parentElement, 'maps.regular', selector);
    for (const button of [prevDailySeedBtn, dailySeedBtn]) {
      const wrapper = document.createElement('span');
      button.replaceWith(wrapper);
      wrapper.append(button);
      button.style.display = '';
      explainClassicLock(wrapper, button.dataset.i18nTitle!, button);
    }
    generateWrapper.style.display = '';
    explainClassicLock(generateWrapper, 'dynamicMap.generate.label', generateBtn);
    seedInput.style.display = '';
    seedInput.style.webkitTextSecurity = 'none';
    seedInput.value = String(CLASSIC_SEED);
    seedInput.readOnly = true;
    explainClassicLock(seedInput, 'dynamicMap.placeholder');
    return;
  }

  // Initialize popovers and tooltips
  // @ts-ignore
  new bootstrap.Popover(dailySeedBtn);
  // @ts-ignore
  if (prevDailySeedBtn) new bootstrap.Popover(prevDailySeedBtn);
  // @ts-ignore -- html+no-sanitize so the inline-coloured "teal"/"dark yellow" words render
  seedTooltipInstance = createSeedPopover(seedInput);
  // @ts-ignore
  generatePopoverInstance = new bootstrap.Popover(generateWrapper);

  // Initial state for buttons
  updateGenerateButtonState();
  resolvedInputSeed = null;
  unsubscribeDailyIdentity?.();
  unsubscribeDailyIdentity = subscribeDailySeedIdentity(refreshSeedIdentity);
  unsubscribeDailyBakeStatus?.();
  unsubscribeDailyBakeStatus = subscribeDailyBakeStatus(refreshSeedIdentity);

  // Re-translate the entire toolbar whenever the language changes
  i18next.on("languageChanged", refreshDynamicUITranslations);
}

// ─── Translation Refresh ─────────────────────────────────────────────────────

function refreshDynamicUITranslations(): void {
  if (!toolbarItems.length) return;

  // Daily seed button
  if (dailySeedBtn) {
    dailySeedBtn.setAttribute("data-bs-title", i18next.t("dynamicMap.daily"));
    dailySeedBtn.setAttribute("data-bs-content", i18next.t("dynamicMap.dailyDescription"));
    const span = dailySeedBtn.querySelector("span[data-i18n]");
    if (span) span.textContent = i18next.t("dynamicMap.daily");
  }

  // Previous daily seed button (icon-only, no inner span to refresh)
  if (prevDailySeedBtn) {
    prevDailySeedBtn.setAttribute("data-bs-title", i18next.t("dynamicMap.previousDaily"));
    prevDailySeedBtn.setAttribute("data-bs-content", i18next.t("dynamicMap.previousDailyDescription"));
  }

  ngPlusPicker?.button.setAttribute("aria-label", i18next.t("dynamicMap.ngPlusLevel"));
  // Keep an active daily-bake warning when the language changes.
  if (seedInput) {
    seedInput.placeholder = i18next.t("dynamicMap.placeholder");
    updateSeedTooltip("custom");
  }

  // Generate button text + wrapper popover
  if (generateBtn && !isBusy) {
    const genSpan = generateBtn.querySelector("span[data-i18n]");
    if (genSpan) genSpan.textContent = i18next.t("dynamicMap.generate.label");
  }
  // Update generate wrapper popover (handles both active and "already generated" states)
  updateGenerateButtonState();

  // Nerd mode / telescope button
  const nerdBtn = document.getElementById("dynamicNerdModeButton");
  if (nerdBtn) {
    const nerdSpan = nerdBtn.querySelector("span[data-i18n]");
    if (nerdSpan) nerdSpan.textContent = i18next.t("dynamicMap.nerdMode.label");
  }

  // Dispose and reinitialize ALL popovers in the toolbar items
  toolbarItems.forEach(item => {
    const targets: Element[] = [];
    if (item.matches('[data-noitamap-popover]')) targets.push(item);
    item.querySelectorAll('[data-noitamap-popover]').forEach(el => targets.push(el));
    targets.forEach(el => {
      // @ts-ignore
      const existing = bootstrap.Popover.getInstance(el);
      if (existing) existing.dispose();
      // @ts-ignore -- seed input needs html+no-sanitize to colour the swatch words
      if (el === seedInput) seedTooltipInstance = createSeedPopover(seedInput);
      else new bootstrap.Popover(el);
    });
  });
}

// ─── Visibility ──────────────────────────────────────────────────────────────

/**
 * Restore btn-group corner rounding on the first and last VISIBLE labels.
 *
 * Bootstrap squares off the inner edges of every button in a .btn-group via
 * :first-child/:last-child, which are blind to .d-none — so once buttons are
 * hidden per map the surviving ends keep their square inner corners. Exported
 * because the sideworld toggle can appear/disappear independently of a map
 * change, and it is the last button in the group when present.
 */
export function roundVisibleOverlayGroupEdges(): void {
  const overlaySelector = document.getElementById("overlay-selector");
  if (!overlaySelector) return;
  const labels = overlaySelector.querySelectorAll<HTMLLabelElement>("label.btn");
  for (const label of labels) label.style.borderRadius = "";
  const visible = overlaySelector.querySelectorAll<HTMLLabelElement>("label.btn:not(.d-none)");
  if (!visible.length) return;
  const r = "var(--radius-control)";
  visible[0].style.borderTopLeftRadius = r;
  visible[0].style.borderBottomLeftRadius = r;
  visible[visible.length - 1].style.borderTopRightRadius = r;
  visible[visible.length - 1].style.borderBottomRightRadius = r;
}

export function updateDynamicUIVisibility(currentMap: string): void {
  if (!toolbarItems.length) return;
  const isDynamic = isDynamicMap(currentMap);
  const nightmare = currentMap === "nightmare-dynamic-main-branch";
  const ngPlus = currentMap === NG_PLUS_MAP;
  if (ngPlus) ngPlusPicker?.setLevel(dynamicOpts?.ngPlus || 1);
  else ngPlusPicker?.close();
  if (!isDynamic) setDynamicUIBusy(false);
  if (!classicLocked) toolbarItems.forEach(el => {
    const dailyOnly = el === dailySeedBtn || el === prevDailySeedBtn;
    el.style.display = isDynamic && !(nightmare && dailyOnly) && (el !== ngPlusPicker?.element || ngPlus) ? "" : "none";
  });

  // Toggle any dynamic-map-only controls outside the toolbar (e.g. light-mode switch in navbar)
  document.querySelectorAll(".dynamic-map-only").forEach((el) => {
    (el as HTMLElement).classList.toggle("d-none", !isDynamic);
  });

  // Hide overlay toggles that do nothing on the current map.
  //
  // This deliberately does NOT decide visibility on its own for static maps:
  // App.updateOverlaySelectors already hid every toggler whose overlay data
  // has no entry for the current map, and this function runs afterwards. Using
  // `isDynamic` as the only input re-showed all seven on maps like ups-main,
  // undoing that work — and then computed the btn-group corner rounding from
  // the wrong visible set. Respect the disabled flag App set, and only add the
  // dynamic map's extra restriction on top.
  const overlaySelector = document.getElementById("overlay-selector");
  if (overlaySelector) {
    const dynamicOverlayKeys = new Set(["biomeBoundaries"]);
    const togglers = overlaySelector.querySelectorAll<HTMLInputElement>("input.overlayToggler");
    for (const toggler of togglers) {
      const label = overlaySelector.querySelector<HTMLLabelElement>(`label[for="${toggler.id}"]`);
      const key = toggler.dataset.overlayKey;
      const unavailableForMap = toggler.disabled;
      const hiddenByDynamicMap = isDynamic && !dynamicOverlayKeys.has(key || "");
      const shouldHide = unavailableForMap || hiddenByDynamicMap;
      toggler.classList.toggle("d-none", shouldHide);
      if (label) {
        label.classList.toggle("d-none", shouldHide);
        // Reset any previously set border-radius
        label.style.borderRadius = "";
      }
    }

    roundVisibleOverlayGroupEdges();
  }

  // Relocate secondary controls into the "..." menu on the dynamic map;
  // restore them to the navbar on static maps.
  updateOverflowMenu(currentMap, classicLocked);

  if (isDynamic) {
    // Only populate seedInput from last-known seed if the input is empty.
    // setSeedParams may have already written the pending seed here;
    // overwriting it with getCurrentDynamicSeed() would show the OLD seed.
    const seed = getCurrentDynamicSeed();
    if (seed !== null && seedInput && !seedInput.value) {
      seedInput.value = String(seed);
    }
    updateGenerateButtonState();
  }
}

// ─── Handlers ────────────────────────────────────────────────────────────────

/** Daily navigation leaves an explicitly forced live preview. Renderer and
 * camera preferences remain unchanged; only the baked-map bypass is reset. */
function restoreBakedDailyRoute(): boolean {
  const url = new URL(window.location.href);
  if (!url.searchParams.has('nb')) return false;
  url.searchParams.delete('nb');
  window.history.replaceState(window.history.state, '', url);
  return true;
}

async function onDailySeedClick(): Promise<void> {
  if (!dynamicOpts) return;
  seedInputEdited = false;
  const isCurrent = beginToolbarRequest();
  try {
    const seed = await fetchDailySeed(true);
    if (!isCurrent()) return;
    setDynamicUISeed(seed, true, true);
    const currentSeed = getCompletedDynamicSeed();
    const routeChanged = restoreBakedDailyRoute();

    if (seed !== currentSeed || routeChanged) {
      updateURLWithSeed(seed, true);
      await runDynamicMap(seed, true, dynamicOpts);
    } else {
      console.log("[DynamicUI] Daily seed matches current seed, skipping.");
    }
  } catch (e) {
    console.error("[DynamicUI] Daily seed fetch failed:", e);
  } finally {
    if (isCurrent()) setDynamicUIBusy(false);
  }
}

async function onPrevDailySeedClick(): Promise<void> {
  if (!dynamicOpts) return;
  seedInputEdited = false;
  const isCurrent = beginToolbarRequest();
  try {
    const seed = await fetchPreviousDailySeed(true);
    if (!isCurrent()) return;
    if (seed === null) {
      console.warn("[DynamicUI] Previous daily seed unavailable.");
      return;
    }
    setDynamicUISeed(seed, true, true);
    const currentSeed = getCompletedDynamicSeed();
    const routeChanged = restoreBakedDailyRoute();

    if (seed !== currentSeed || routeChanged) {
      // Previous daily renders as a daily (all-unlocked, baked DZIs available
      // on the previous-daily-* workers).
      updateURLWithSeed(seed, true);
      await runDynamicMap(seed, true, dynamicOpts);
    } else {
      console.log("[DynamicUI] Previous daily seed matches current seed, skipping.");
    }
  } catch (e) {
    console.error("[DynamicUI] Previous daily seed fetch failed:", e);
  } finally {
    if (isCurrent()) setDynamicUIBusy(false);
  }
}

async function onGenerateClick(): Promise<void> {
  if (!dynamicOpts || !seedInput) return;
  const rawVal = seedInput.value.trim();
  if (!rawVal && dynamicOpts.gameMode !== "nightmare") {
    finishSeedEntry();
    await onDailySeedClick();
    return;
  }
  const seed = rawVal ? parseInt(rawVal, 10) : NIGHTMARE_DEFAULT_SEED;
  if (isNaN(seed) || seed < MIN_SEED || seed > MAX_SEED) {
    seedInput.classList.add("is-invalid");
    setTimeout(() => seedInput?.classList.remove("is-invalid"), 1500);
    return;
  }

  setDynamicUISeed(seed, false);
  finishSeedEntry();
  const currentSeed = getCompletedDynamicSeed();
  if (seed === currentSeed && !isBusy) return;

  const isCurrent = beginToolbarRequest();
  try {
    updateURLWithSeed(seed, false);
    await runDynamicMap(seed, false, { ...dynamicOpts, fromSeedInput: true });
  } catch (e) {
    console.error("[DynamicUI] Generate failed:", e);
  } finally {
    if (isCurrent()) setDynamicUIBusy(false);
  }
}

function finishSeedEntry(): void {
  if (seedInput && document.activeElement === seedInput) {
    dynamicOpts?.viewer.canvas?.focus({ preventScroll: true });
  }
}

/** The current pipeline owns busy state; first paint alone does not finish it. */
export function setDynamicUIBusy(busy: boolean, fromMap = false): void {
  if (classicLocked) return;
  // An older map can finish while the toolbar is resolving a newer Daily URL.
  if (!busy && fromMap && pendingToolbarLookup) return;
  pendingToolbarLookup = false;
  toolbarRequestId++;
  setBusy(busy);
  updateGenerateButtonState();
}

/** Daily lookup belongs to the toolbar until it hands off to the map pipeline. */
function beginToolbarRequest(): () => boolean {
  setDynamicUIBusy(true);
  pendingToolbarLookup = true;
  dismissLoadingStrip();
  const requestId = toolbarRequestId;
  return () => requestId === toolbarRequestId;
}

function setBusy(busy: boolean): void {
  isBusy = busy;
  if (generateBtn) {
    generateBtn.setAttribute("aria-busy", String(busy));
    generateBtn.innerHTML = busy
      ? `<span class="spinner-border spinner-border-sm" role="status"></span><span class="d-none xl:d-inline" data-i18n="dynamicMap.generate.label">${i18next.t("dynamicMap.generate.label")}</span>`
      : `<i class="bi bi-play-fill"></i><span class="d-none xl:d-inline" data-i18n="dynamicMap.generate.label">${i18next.t("dynamicMap.generate.label")}</span>`;
  }
}

function updateGenerateButtonState(): void {
  if (!generateBtn || !seedInput) return;
  const currentSeed = getCompletedDynamicSeed();
  const inputSeed = parseInt(seedInput.value || "", 10);
  const isMatch = !isNaN(inputSeed) && inputSeed === currentSeed;

  // A different seed can supersede this request while the worker is running.
  const sameRequest = isBusy && !seedInputEdited && resolvedInputSeed === inputSeed;
  generateBtn.disabled = isMatch || sameRequest;

  // Update popover on the wrapper (works even when button is disabled)
  const wrapper = document.getElementById("dynamicGenerateWrapper");
  if (!wrapper) return;
  const content = isMatch
    ? i18next.t("dynamicMap.generate.alreadyGeneratedContent")
    : "";
  const title = isMatch
    ? i18next.t("dynamicMap.generate.alreadyGeneratedTitle")
    : i18next.t("dynamicMap.generate.label");
  wrapper.setAttribute("data-bs-content", content);
  wrapper.setAttribute("data-bs-title", title);

  const tip = (bootstrap.Popover.getInstance(wrapper) as unknown as { tip?: HTMLElement } | null)?.tip;
  if (tip) {
    const header = tip.querySelector('.popover-header');
    if (header) header.textContent = title;
    const body = tip.querySelector('.popover-body');
    if (body) body.textContent = content;
  }
}

function cancelStripFade() {
  loadingStripRevision++;
  clearTimeout(loadingStripHideTimer);
  loadingStripHideTimer = undefined;
  loadingStripHideElement = undefined;
}

// Switching to a published map must not leave the previous seed fading over it.
function dismissLoadingStrip() {
  cancelStripFade();
  document.getElementById("map-loading-strip")?.classList.remove("visible", "fade-out");
}

/** Show a new load, or preserve the phase values when publishing an update. */
export function showLoadingStrip(reset = true): void {
  cancelStripFade();
  const strip = document.getElementById("map-loading-strip");
  if (!strip) return;
  strip.classList.remove("fade-out");
  strip.classList.add("visible");
  if (!reset) return;
  for (const phase of ['download', 'generation', 'items']) {
    const bar = document.getElementById(`loading-bar-${phase}`);
    if (bar) bar.style.width = '0%';
  }
  const title = document.getElementById("map-loading-title");
  if (title) title.textContent = i18next.t("loading.maps");
  const status = document.getElementById("map-loading-status");
  if (status) status.textContent = '';
  document.querySelector('.loading-strip-bar-track')?.classList.add('indeterminate');
}

type LoadingPhase = 'download' | 'generation' | 'items';

/** The strip reports ordered phases of the selected map, never background work. */
export function createLoadingStripProgress() {
  const phases: LoadingPhase[] = ['download', 'generation', 'items'];
  let active = false, finished = true;
  // Only a confirmed live route may own the strip. A typed seed can
  // resolve to today's or yesterday's publication after the lookup.
  let live = false, requested = false;
  let restored = false;
  let phase: LoadingPhase | undefined, percentage = 0;

  const render = () => {
    if (!live || pendingToolbarLookup) return;
    showLoadingStrip(false);
    const index = phase ? phases.indexOf(phase) : -1;
    const values = phases.map((_, i) => i < index ? 100 : i === index ? percentage : 0);
    phases.forEach((name, i) => {
      const bar = document.getElementById(`loading-bar-${name}`);
      if (bar) bar.style.width = `${values[i] / phases.length}%`;
    });
    const title = document.getElementById('map-loading-title');
    const key = phase === 'items' ? 'loading.mapData.addingItems'
      : phase === 'download' && percentage < 100 ? 'loading.mapData.downloading'
      : phase === 'generation' && !restored ? 'loading.mapData.generating' : 'loading.maps';
    if (title) title.textContent = i18next.t(key);
    const status = document.getElementById('map-loading-status');
    const complete = phase === 'items' && percentage === 100;
    const overall = Math.round(values.reduce((a, b) => a + b, 0) / phases.length);
    if (status) status.textContent = phase ? `${complete ? 100 : Math.min(99, overall)}%` : '';
    document.querySelector('.loading-strip-bar-track')?.classList.toggle('indeterminate',
      !phase || (phase !== 'items' && percentage === 100));
  };

  return {
    start() {
      dismissLoadingStrip();
      active = true; finished = live = requested = restored = false;
      phase = undefined; percentage = 0;
    },
    restoreGeneration() { restored = true; },
    settle() {
      active = false;
      // OSD may still owe the current marker layer's completion callback.
      if (phase !== 'items') { finished = true; hideLoadingStrip(); }
    },
    cancel() {
      active = false; finished = true; dismissLoadingStrip();
    },
    show() {
      if (!active || finished) return;
      requested = true;
      if (live) render();
    },
    setBaked(value: boolean) {
      if (!active || finished) return;
      live = !value;
      if (value) dismissLoadingStrip();
      else if (requested) render();
    },
    update(next: LoadingPhase, value: number) {
      if (!live || !Number.isFinite(value) || finished) return;
      if (!active && !(phase === 'items' && next === 'items')) return;
      if (phase && phases.indexOf(next) < phases.indexOf(phase)) return;
      const nextPercentage = Math.min(100, Math.max(0, value));
      if (phase === next && nextPercentage < percentage) return;
      phase = next; percentage = nextPercentage;
      render();
      if (next === 'items' && percentage === 100) {
        finished = true;
        finishLoadingStrip();
      }
    },
  };
}

/** Keep the completed values visible throughout the fade. Two additional
 * animation frames here used to keep a finished map looking busy, especially
 * when Firefox had just presented a large canvas. */
export function finishLoadingStrip(): void {
  fadeLoadingStrip(true);
}

export function hideLoadingStrip(): void {
  fadeLoadingStrip(false);
}

function fadeLoadingStrip(complete: boolean): void {
  const strip = document.getElementById("map-loading-strip");
  if (!strip?.classList.contains('visible')) return;
  // Repeated completion signals share this fade; they must not leave cleanup
  // timers behind or extend its duration. A new show cancels it immediately.
  if (loadingStripHideTimer !== undefined && loadingStripHideElement === strip) return;
  clearTimeout(loadingStripHideTimer);
  loadingStripHideElement = strip;
  const revision = loadingStripRevision;
  strip.classList.add("fade-out");
  // Leave one frame after the 100 ms opacity transition for cleanup.
  loadingStripHideTimer = setTimeout(() => {
    if (revision !== loadingStripRevision || loadingStripHideElement !== strip) return;
    loadingStripHideTimer = undefined;
    loadingStripHideElement = undefined;
    strip.classList.remove("visible", "fade-out");
    if (complete) {
      for (const phase of ['download', 'generation', 'items']) {
        const bar = strip.querySelector<HTMLElement>('#loading-bar-' + phase);
        if (bar) bar.style.width = '0%';
      }
    }
  }, 120);
}

/** Resolution callbacks preserve text edited during loading. Explicit seed
 * selections replace that draft; repeating its value preserves the caret. */
export function setDynamicUISeed(seed: number, _isDaily: boolean, preserveDraft = false): void {
  if (classicLocked) return;
  if (dynamicOpts?.ngPlus) ngPlusPicker?.setLevel(dynamicOpts.ngPlus);
  if (preserveDraft && seedInputEdited) return;
  if (seedInput) {
    const value = String(seed);
    if (seedInput.value !== value) seedInput.value = value;
    seedInputEdited = false;
    resolvedInputSeed = seed;
    refreshSeedIdentity();
    updateSeedTooltip("custom");
  }
  updateGenerateButtonState();
}

/** Refresh colours after a delayed lookup without replacing edited input or
 * changing generation mode. Historical ds=1 links aren't necessarily today. */
function refreshSeedIdentity(): void {
  if (!seedInput || resolvedInputSeed === null || seedInput.value !== String(resolvedInputSeed)) return;
  const identity = dynamicOpts?.gameMode === "nightmare" ? null : getCachedDailySeedIdentity(resolvedInputSeed);
  seedInput.classList.toggle("seed-daily", identity === 'today');
  seedInput.classList.toggle("seed-prev-daily", identity === 'previous');
  const slot = identity === 'today' ? 'daily' : identity === 'previous' ? 'previous-daily' : null;
  const level = dynamicOpts?.ngPlus ?? 0;
  const prefix = slot && level <= 1 ? dailyMapPrefix(slot, level) : null;
  seedInput.classList.toggle("seed-bake-unavailable", !!prefix && getDailyBakeStatus(prefix, resolvedInputSeed) === 'unavailable');
  const progress = level ? null : getDailyBakeProgress(resolvedInputSeed);
  seedInput.classList.toggle('seed-bake-pending', seedInput.classList.contains('seed-bake-unavailable')
    && !!progress && ['running', 'waiting', 'publishing'].includes(progress.phase));
  updateSeedTooltip("custom");
}

// ─── Seed Tooltip ────────────────────────────────────────────────────────────

let seedTooltipInstance: any = null;
const bakePopoverHosts = new WeakSet<HTMLInputElement>();

function createSeedPopover(element: HTMLInputElement) {
  if (!bakePopoverHosts.has(element)) {
    bakePopoverHosts.add(element);
    element.addEventListener('show.bs.popover', () => {
      refreshSeedIdentity();
      if (!dynamicOpts?.ngPlus && element.classList.contains('seed-bake-unavailable')) {
        void refreshDailyBakeProgress();
      }
    });
  }
  return new bootstrap.Popover(element, {
    html: true, sanitize: false,
    title: () => element.getAttribute('data-bs-title') || '',
    content: () => element.getAttribute('data-bs-content') || '',
    delay: { show: 80, hide: 150 },
  });
}

function updateSeedTooltip(_kind: SeedKind): void {
  if (!seedInput) return;
  const identity = dynamicOpts?.gameMode !== "nightmare" && resolvedInputSeed !== null && seedInput.value === String(resolvedInputSeed)
    ? getCachedDailySeedIdentity(resolvedInputSeed) : null;
  const slot = identity === 'today' ? 'daily' : identity === 'previous' ? 'previous-daily' : null;
  const level = dynamicOpts?.ngPlus ?? 0;
  const prefix = slot && level <= 1 ? dailyMapPrefix(slot, level) : null;
  const status = prefix && resolvedInputSeed !== null ? getDailyBakeStatus(prefix, resolvedInputSeed) : null;
  const unavailable = status === 'unavailable';
  const progress = !level && unavailable && resolvedInputSeed !== null ? getDailyBakeProgress(resolvedInputSeed) : null;
  const phase = progress?.phase;
  const statusTitle = phase && phase !== 'ready' ? `dynamicMap.bake${phase[0].toUpperCase()}${phase.slice(1)}Title` : 'dynamicMap.bakeUnavailableTitle';
  const title = i18next.t(!prefix ? 'dynamicMap.placeholder' : unavailable ? statusTitle
    : status === 'ready' ? 'dynamicMap.bakeReadyTitle' : 'dynamicMap.daily');
  const channel = '<a href="https://discord.com/channels/815275910478692402/1292529534423535666" target="_blank" rel="noopener noreferrer">#noitamap-discussion</a>';
  const expected = progress?.expectedReadyAt ?? scheduledBakeReadyAt(slot ?? 'daily');
  const time = localBakeTime(expected, i18next.language);
  const description = phase === 'running' && Date.parse(expected) < Date.now() ? 'dynamicMap.bakeDelayedDescription'
    : phase ? `dynamicMap.bake${phase[0].toUpperCase()}${phase.slice(1)}Description` : 'dynamicMap.bakeUnavailableDescription';
  let text = !prefix ? i18next.t('dynamicMap.seedTooltipCustom') : unavailable
    ? i18next.t(description, { channel, time })
    : (status === 'ready' ? i18next.t('dynamicMap.bakeAvailableDescription') + ' ' : '')
      + i18next.t('dynamicMap.bakeScheduleDescription', { time });
  if (level && identity) {
    const seedLabel = identity === 'today' ? 'dynamicMap.seedTooltipDaily' : 'dynamicMap.seedTooltipPreviousDaily';
    text = i18next.t(seedLabel);
    if (unavailable) text += ' ' + i18next.t('dynamicMap.bakeUnavailableTitle');
    else if (status === 'ready') text += ' ' + i18next.t('dynamicMap.bakeAvailableDescription');
  }
  if (progress) text += ' ' + i18next.t('dynamicMap.bakeLastUpdate', { time: localBakeTime(progress.updatedAt, i18next.language) });
  seedInput.setAttribute("data-bs-title", title);
  seedInput.setAttribute("data-bs-content", text);
  seedInput.setAttribute('aria-label', prefix ? `${i18next.t('dynamicMap.placeholder')}: ${title}` : i18next.t('dynamicMap.placeholder'));

  const tip = (bootstrap.Popover.getInstance(seedInput) as unknown as { tip?: HTMLElement } | null)?.tip;
  const header = tip?.querySelector('.popover-header');
  if (header) header.textContent = title;
  const body = tip?.querySelector('.popover-body');
  // This is the same trusted translation HTML used by the initial popover.
  if (body) body.innerHTML = text;
}
