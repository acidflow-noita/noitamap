import type { CompiledLabels } from '../telescope/compiled-search';
import { identifySearchText } from './world-text-cache';
import { WorldSearch } from "./world-search";
import * as bootstrap from "../bootstrap";
import { installSearchShortcut } from "./search-shortcut";
import { getPoiPreviewItems } from "../telescope/poi-inventory";
import { filterIcons, startupIcon } from "virtual:noitamap-marker-atlas";
import { searchOverlays } from "../flexsearch";
import { resetBiomeOverlays } from "../data_sources/overlays";
import { isDynamicMap, type MapName } from "../data_sources/tile_data";
import { debounce } from "../util";
import { UnifiedSearchResults, UnifiedSearchResult } from "./unifiedsearchresults";
import { TargetOfInterest, Spell } from "../data_sources/overlays";
import { gameTranslator } from "../game-translations/translator";
import i18next from "../i18n";
import bosses from "../data/bosses.json";
import spells from "../data/spells.json";
import { EventEmitter2 } from "eventemitter2";
import FlexSearch from 'flexsearch';
import type { DynamicPOI } from "../dynamic-map";
import { CREATURE_ALIASES, CREATURE_DATA } from "../data/creature-data";
import { SPECIAL_WAND_ALIAS } from "../data/special-wands";
import { authService } from "../auth/auth-service";
import { AuthUI } from "../auth/auth-ui";
import { updateURLWithSearch } from "../data_sources/url";
import { perkNameKey } from "../telescope/perk-i18n";
import { canonicalEntityId } from "../telescope/entity-canonical";
import { getMimicEntityId } from '../telescope/poi-mimics';
import { isAchievementPillarSegment, pillarSegmentTitle, pillarReqSpec, resolvePillarLinkLabel, resolvePillarItemName, ITEM_SEARCH_NAME_KEYS, ITEM_LOCALE_NAME_KEYS, PILLAR_PLACES } from "../data/pillars";
import orbsData from "../data/orbs.json";

/**
 * The 11 Orbs of True Knowledge as synthetic search POIs. On NG the generator
 * emits no orb POIs (biomeData.orbs is empty) — the map draws them from
 * data/orbs.json as a dedicated overlay — so without this they are invisible
 * to search and the Orbs filter. They are search-index-only: cards open via
 * openTooltipForPOI's fallbackPoi path, markers stay untouched (the overlay
 * already renders the icons). orbIndex is parsed from the icon filename
 * (orb_<idx>.png), same as the overlay's collected detection.
 */
let trueOrbPOIs: DynamicPOI[] | null = null;
function getTrueOrbPOIs(): DynamicPOI[] {
  if (!trueOrbPOIs) {
    trueOrbPOIs = (orbsData as any[])
      .filter((o) => Array.isArray(o.maps) && o.maps.includes("dynamic-main-branch"))
      .map((o) => {
        const m = String(o.icon || "").match(/orb_(\d+)\.png$/);
        const orbIndex = m ? parseInt(m[1], 10) : undefined;
        return {
          id: `d-true-orb-${orbIndex ?? `${o.x}_${o.y}`}`,
          type: "item",
          item: "orb",
          orbIndex,
          name: o.name,
          x: o.x,
          y: o.y,
          worldX: o.x,
          worldY: o.y,
          pw: 0,
          biome: "orb_room",
        };
      });
  }
  return trueOrbPOIs;
}

/**
 * Fixed pillar places (Mountain Altar, The Tower, Moon, ...) as synthetic
 * search POIs. They have no generated POI — on the map they exist only as
 * click-only pillar_place markers (poi-spatial-index) — and injecting them
 * here keeps the place names searchable. Ids match those markers so
 * openTooltipForPOI anchors the card to the map spot. Rebuilt per language so
 * the label follows a labelKey. See PILLAR_PLACES in data/pillars.
 */
function getPillarPlacePOIs(): DynamicPOI[] {
  return PILLAR_PLACES.map((p) => {
    const name = resolvePillarLinkLabel(
      p,
      (k) => gameTranslator.translateItem(k),
      (k) => gameTranslator.translateMaterial(k),
      (k, dv) => String(i18next.t(k, dv)),
    );
    return {
      id: `d-pillar-place-${p.key.replace(",", "_")}`,
      type: "pillar_place",
      name,
      wiki: p.wiki,
      x: p.x,
      y: p.y,
      worldX: p.x,
      worldY: p.y,
      pw: 0,
    };
  });
}

const CHEST_TYPES = new Set(["chest", "great_chest", "pacifist_chest"]);
const HOLY_MOUNTAIN_TYPES = new Set(["holy_mountain_shop"]);

/**
 * Append AP/LC recipe-finder buttons to the dynamic filter bar.
 * Buttons gate on auth: non-pro users see a Pro-locked popover and get the
 * Get Pro modal on click. Pro users trigger the handler exposed by the
 * pro bundle (window.__noitamap.handleAlchemyRecipe), loading the bundle
 * on demand.
 */
/**
 * Show an immediate placeholder in the search-results overlay so the user
 * knows their AP/LC click registered, even while the pro bundle is still
 * loading on first use. Cleared by showRecipe (or clearRecipe) once the
 * pro bundle takes over rendering.
 */
function showAlchemyLoading(kind: "ap" | "lc" | null): void {
  const overlay = document.getElementById("unifiedSearchResultsOverlay") as HTMLDivElement | null;
  const ul = document.getElementById("unifiedSearchResults") as HTMLUListElement | null;
  if (!overlay || !ul) return;
  if (kind === null) {
    ul.replaceChildren();
    overlay.style.display = "none";
    return;
  }
  ul.replaceChildren();
  const li = document.createElement("li");
  li.className = "alchemy-loading";
  li.textContent = `${kind.toUpperCase()}: ${i18next.t("search.indexing", "Loading...")}`;
  ul.appendChild(li);
  overlay.style.display = "block";
  const input = document.getElementById("unified-search-input");
  if (input) {
    const rect = input.getBoundingClientRect();
    overlay.style.left = `${rect.left + window.scrollX}px`;
    overlay.style.top = `${rect.bottom + window.scrollY}px`;
    overlay.style.width = "";
    overlay.style.maxWidth = `${Math.max(0, window.innerWidth - rect.left - 8)}px`;
  }
}

function appendAlchemyStubs(filterBox: HTMLElement): void {
  const icons: Record<"ap" | "lc", string> = {
    ap: "assets/icons/overlay-toggles/icon-alchemy-ap.webp",
    lc: "assets/icons/overlay-toggles/icon-alchemy-lc.webp",
  };
  for (const kind of ["ap", "lc"] as const) {
    const label = document.createElement("label");
    label.className = "alchemy-filter-btn pro-accent animation-pop";
    label.tabIndex = 0;
    label.dataset.alchemy = kind;

    const titleKey = `alchemy.${kind}.title`;
    const contentKey = `alchemy.${kind}.content`;
    const proOnlyKey = `alchemy.${kind}.proOnly`;
    const defaultTitle = kind === "ap" ? "Alchemic Precursor" : "Lively Concoction";
    label.dataset.noitamapPopover = '';
    label.dataset.bsPlacement = "bottom";
    label.dataset.bsTrigger = "hover focus";
    label.dataset.bsHtml = "true";
    label.dataset.bsTitle = i18next.t(titleKey, defaultTitle);
    label.dataset.i18nTitle = titleKey;
    label.dataset.i18nContent = contentKey;
    label.dataset.i18nProOnly = proOnlyKey;

    const img = document.createElement("img");
    img.src = startupIcon(icons[kind]);
    img.alt = kind.toUpperCase();
    img.classList.add("pixelated-image", "alchemy-filter-icon");
    img.draggable = false;
    label.appendChild(img);

    const badge = document.createElement("span");
    badge.className = "alchemy-filter-badge";
    badge.textContent = i18next.t(`alchemy.${kind}.label`, kind.toUpperCase());
    label.appendChild(badge);

    const refreshDisabledState = () => {
      const state = authService.getState();
      const locked = !state.authenticated || !state.isSubscriber;
      label.classList.toggle("alchemy-filter-btn--locked", locked);
      label.setAttribute("aria-disabled", locked ? "true" : "false");
      // Losing Pro (logout / sub lapse) while a recipe is open must turn it
      // OFF — otherwise the AP/LC results stay on screen until refresh.
      if (locked && label.classList.contains("active")) {
        label.classList.remove("active");
        (window as any).__noitamap?.handleAlchemyRecipe?.(null);
      }
      label.dataset.bsContent = i18next.t(
        locked ? proOnlyKey : contentKey,
        locked
          ? `${defaultTitle} recipe finder. Pro feature — sign in to unlock.`
          : `Find the nearest ingredients for the ${defaultTitle} recipe.`,
      );
      const existing = bootstrap?.Popover?.getInstance(label);
      if (existing) {
        existing.setContent({
          ".popover-header": label.dataset.bsTitle!,
          ".popover-body": label.dataset.bsContent,
        });
      }
    };
    refreshDisabledState();

    label.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const state = authService.getState();
      if (!state.authenticated || !state.isSubscriber) {
        AuthUI.showGetProModal();
        return;
      }
      // Dismiss hover/focus popover so it doesn't linger on top of results.
      const pop = bootstrap?.Popover?.getInstance(label);
      if (pop) pop.hide();
      // Keep focus on the search input so the overlay's :focus-within check
      // doesn't let hideOverlay() close the results.
      const searchInput = document.getElementById("unified-search-input") as HTMLInputElement | null;
      searchInput?.focus({ preventScroll: true });

      // Decide toggle direction BEFORE touching state so the first async
      // tick doesn't race with the optimistic active-class flip.
      const alreadyActive = label.classList.contains("active");
      const nextKind: typeof kind | null = alreadyActive ? null : kind;

      // Immediate visual feedback so the user knows the click registered even
      // while the pro bundle is still loading on the first call.
      for (const b of document.querySelectorAll<HTMLLabelElement>(".alchemy-filter-btn")) {
        b.classList.toggle("active", b.dataset.alchemy === nextKind);
      }

      // AP/LC are exclusive with the category filters — clear any active ones
      // when entering alchemy mode so results aren't mixed/confusing.
      if (nextKind !== null) {
        for (const cb of document.querySelectorAll<HTMLInputElement>(
          '#unifiedSearchFilterBox input[type="checkbox"][data-filter]',
        )) {
          if (cb.checked) {
            cb.checked = false;
            cb.dispatchEvent(new Event("change"));
          }
        }
      }

      showAlchemyLoading(nextKind);

      const hooks = (window as any).__noitamap;
      if (!hooks) return;
      if (typeof hooks.handleAlchemyRecipe !== "function") {
        if (nextKind === null) return;
        if (typeof hooks.requestProLoad === "function" && !await hooks.requestProLoad("alchemy")) {
          if (label.classList.contains("active")) {
            label.classList.remove("active");
            showAlchemyLoading(null);
          }
          return;
        }
      }
      // Ignore an older AP/LC request after the user switched/closed it, or
      // lost the subscription while the feature was loading.
      if (nextKind !== null && (!label.classList.contains("active") || !authService.getState().isSubscriber)) return;
      if (typeof hooks.handleAlchemyRecipe === "function") {
        hooks.handleAlchemyRecipe(nextKind);
      }
    });

    // Refresh gating when auth state flips (login/logout).
    authService.subscribe(refreshDisabledState);

    filterBox.appendChild(label);
  }
}

/**
 * Show an immediate "Loading..." row in the results overlay so the gem click
 * has visible feedback while the pro bundle / POI index catches up. Mirrors
 * the `showAlchemyLoading` behaviour for AP/LC.
 */
function showHighValueLoading(): void {
  const overlay = document.getElementById("unifiedSearchResultsOverlay") as HTMLDivElement | null;
  const ul = document.getElementById("unifiedSearchResults") as HTMLUListElement | null;
  if (!overlay || !ul) return;
  ul.replaceChildren();
  const li = document.createElement("li");
  li.className = "alchemy-loading";
  li.textContent = `${i18next.t("highValueFilter.title", "High-value items")}: ${i18next.t("search.indexing", "Loading...")}`;
  ul.appendChild(li);
  overlay.style.display = "block";
  // Pin overlay width to the filter row so it doesn't shrink when the
  // "Loading..." content is shorter than the usual result rows.
  const filterBox = document.getElementById("unifiedSearchFilterBox");
  const input = document.getElementById("unified-search-input");
  if (filterBox && input) {
    const inputRect = input.getBoundingClientRect();
    const filterRect = filterBox.getBoundingClientRect();
    const pinWidth = Math.max(inputRect.width, filterRect.right - inputRect.left);
    overlay.style.left = `${inputRect.left + window.scrollX}px`;
    overlay.style.top = `${inputRect.bottom + window.scrollY}px`;
    overlay.style.minWidth = `${pinWidth}px`;
    overlay.style.maxWidth = `${Math.max(0, window.innerWidth - inputRect.left - 8)}px`;
  }
}

/**
 * Live reference to the active UnifiedSearch instance, set by its constructor.
 * Used by appendHighValueStub so the gem button can drive search-result
 * filtering even when the stub is first created by the static factory
 * (before the instance exists).
 */
let _activeSearch: UnifiedSearch | null = null;

/**
 * Append the "high-value items" gem toggle to the dynamic filter bar.
 * Pro-gated like AP/LC. Flips the map-marker highlight predicate via the
 * hook registered by the pro bundle (handleHighValueToggle), and also
 * narrows the search results list to only high-value items while active.
 */
function appendHighValueStub(filterBox: HTMLElement, search?: UnifiedSearch): void {
  const label = document.createElement("label");
  label.className = "high-value-filter-btn pro-accent animation-pop";
  label.tabIndex = 0;
  label.id = "highValueFilterBtn";

  const titleKey = "highValueFilter.title";
  const contentKey = "highValueFilter.content";
  const proOnlyKey = "highValueFilter.proOnly";
  const defaultTitle = "High-value items";

  label.dataset.noitamapPopover = '';
  label.dataset.bsPlacement = "bottom";
  label.dataset.bsTrigger = "hover focus";
  label.dataset.bsHtml = "true";
  label.dataset.bsTitle = i18next.t(titleKey, defaultTitle);
  label.dataset.i18nTitle = titleKey;
  label.dataset.i18nContent = contentKey;
  label.dataset.i18nProOnly = proOnlyKey;

  // Inline Bootstrap Icons "gem" — no new asset needed.
  label.innerHTML = `
    <svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" fill="currentColor" viewBox="0 0 16 16" class="high-value-filter-icon" aria-hidden="true">
      <path d="M3.1.7a.5.5 0 0 1 .4-.2h9a.5.5 0 0 1 .4.2l2.976 3.974c.149.185.156.45.01.644L8.4 15.3a.5.5 0 0 1-.8 0L.1 5.3a.5.5 0 0 1 0-.6zm11.386 3.785-1.806-2.41-.776 2.413zm-3.633.004.961-2.989H4.186l.963 2.995zM5.47 5.495 8 13.366l2.532-7.876zm-1.371-.999-.78-2.422-1.818 2.425zM1.499 5.5l5.113 6.817-2.192-6.82zm7.889 6.817 5.123-6.83-2.928.002z"/>
    </svg>
  `;

  const refreshDisabledState = () => {
    const state = authService.getState();
    const locked = !state.authenticated || !state.isSubscriber;
    label.classList.toggle("high-value-filter-btn--locked", locked);
    label.setAttribute("aria-disabled", locked ? "true" : "false");
    // Losing Pro (logout / sub lapse) while the highlight is on must turn it
    // OFF — otherwise the map markers stay highlighted until refresh.
    if (locked && label.classList.contains("active")) {
      applyActiveClass(false);
      (window as any).__noitamap?.handleHighValueToggle?.(false);
      applyToSearch(false);
    }
    label.dataset.bsContent = i18next.t(
      locked ? proOnlyKey : contentKey,
      locked
        ? `${defaultTitle}. Pro feature — sign in to unlock.`
        : "Highlight rare spells, orbs, and landmark items. Matching markers are scaled up and glow; others are dimmed.",
    );
    const existing = bootstrap?.Popover?.getInstance(label);
    if (existing) {
      existing.setContent({
        ".popover-header": label.dataset.bsTitle!,
        ".popover-body": label.dataset.bsContent,
      });
    }
  };
  refreshDisabledState();
  authService.subscribe(refreshDisabledState);

  const applyActiveClass = (on: boolean) => {
    label.classList.toggle("active", on);
  };

  const applyToSearch = (on: boolean) => {
    const s = search ?? _activeSearch;
    if (!s) return;
    if (on) s.activeFilters.add("hv");
    else s.activeFilters.delete("hv");
    // Re-render the search results list so it reflects the new filter set.
    s.updateSearchResults();
  };

  const toggleFilter = async (nextActive: boolean) => {
    const hooks = window.__noitamap;
    if (!hooks) return;
    // Ensure pro bundle is loaded so handleHighValueToggle is registered.
    if (typeof hooks.handleHighValueToggle !== "function") {
      if (typeof hooks.requestProLoad === "function" && !await hooks.requestProLoad("high-value")) {
        applyActiveClass(false);
        applyToSearch(false);
        return;
      }
    }
    if (nextActive && (!label.classList.contains("active") || !authService.getState().isSubscriber)) return;
    if (typeof hooks.handleHighValueToggle === "function") {
      hooks.handleHighValueToggle(nextActive);
    } else {
      console.warn("[HighValueFilter] pro bundle did not register handleHighValueToggle");
      applyActiveClass(false);
      applyToSearch(false);
      return;
    }
    // Update search results AFTER pro is loaded so isHighValuePOI is available.
    applyToSearch(nextActive);
  };

  label.addEventListener("click", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    const state = authService.getState();
    if (!state.authenticated || !state.isSubscriber) {
      AuthUI.showGetProModal();
      return;
    }
    const pop = bootstrap?.Popover?.getInstance(label);
    if (pop) pop.hide();

    const alreadyActive = label.classList.contains("active");
    const next = !alreadyActive;
    applyActiveClass(next);

    // Keep focus on the search input so the overlay can open, and show an
    // immediate placeholder while the pro bundle / POI index catches up.
    if (next) {
      const searchInput = document.getElementById("unified-search-input") as HTMLInputElement | null;
      searchInput?.focus({ preventScroll: true });
      showHighValueLoading();
    }

    await toggleFilter(next);

    // Persist filter state to URL so reload / share-link works.
    const s = search ?? _activeSearch;
    if (s) updateURLWithSearch(s.searchInput.value, s.activeFilters);

    // If the index is still building, re-run when it becomes ready.
    if (next) {
      if (s && s.getIndexingState() !== "ready") {
        const off = s.onIndexingStateChange((st) => {
          if (st === "ready") {
            off();
            s.updateSearchResults();
          }
        });
      }
    }
  });

  filterBox.appendChild(label);

  // Restore from URL on rebuild (e.g., page load with ?f=hv,...).
  // Wait for auth to be definitively resolved before deciding. Pro users:
  // visually activate + invoke the pro toggle. Non-pro users: silently strip
  // "hv" from activeFilters AND refresh the search results so the user isn't
  // stuck looking at an empty list (matchesFilters returns false for every
  // POI when "hv" is set but the pro predicate isn't loaded).
  authService.ready.then((st) => {
    const s = search ?? _activeSearch;
    if (!s || !s.activeFilters.has("hv")) return;
    if (st.authenticated && st.isSubscriber) {
      applyActiveClass(true);
      toggleFilter(true);
    } else {
      s.activeFilters.delete("hv");
      updateURLWithSearch(s.searchInput.value, s.activeFilters);
      s.updateSearchResults();
    }
  });
}

// Seed records supply the actual placements and drops. Reuse the static
// map's community names (e.g. “Door boss” for the Gate Guardian) by type.
const BOSS_ALIASES = new Map(bosses.map(({ bossType, aliases }) => [bossType, aliases]));

// Pillar requirement targetType -> CREATURE_DATA id, so boss segments index the
// same English aliases as the boss POIs (mirrors entityNameForSearch below).
const PILLAR_TARGET_CREATURE: Record<string, string> = {
  alchemist_boss: "boss_alchemist",
  pyramid_boss: "boss_limbs",
  dragon: "boss_dragon",
  triangle_boss: "boss_gate",
  boss_fish: "fish_giga",
  tiny: "maggot_tiny",
  islandspirit: "islandspirit",
  friend: "friend",
  boss_ghost: "boss_ghost",
  boss_sky: "boss_sky",
  boss_wizard: "boss_wizard",
  boss_centipede: "boss_centipede",
  boss_robot: "boss_robot",
  boss_meat: "boss_meat",
  boss_pit: "boss_pit",
};

/** Check if a POI matches any of the active filters. */
function matchesFilters(p: DynamicPOI, activeFilters: Set<string>): boolean {
  if (activeFilters.size === 0) return true;
  // Treat "hv" as a no-op while the pro predicate isn't loaded yet so the
  // user isn't stuck looking at an empty list during bundle load / before
  // the non-pro strip-from-URL fires.
  const hvPred = window.__noitamap?.isHighValuePOI;
  const hvIneffective = activeFilters.has("hv") && !hvPred;
  if (hvIneffective && activeFilters.size === 1) return true;
  if (activeFilters.has("hv") && hvPred) {
    if (hvPred(p)) return true;
    // Also match high-value inner items inside containers (chests, HM shops, etc.).
    if (Array.isArray(p.items)) {
      for (const ci of p.items) {
        if (ci && hvPred(ci)) return true;
      }
    }
  }
  if (activeFilters.has("w") && p.type === "wand") return true;
  if (activeFilters.has("s") && (p.type === "spell" || (p.type === "item" && p.item === "spell"))) return true;
  if (
    activeFilters.has("i") &&
    p.type === "item" &&
    p.item !== "spell" &&
    p.item !== "perk" &&
    !isAchievementPillarSegment(p)
  )
    return true;
  if (activeFilters.has("pk") && p.type === "item" && p.item === "perk") return true;
  if (activeFilters.has("pi") && isAchievementPillarSegment(p)) return true;
  if (activeFilters.has("c") && (CHEST_TYPES.has(p.type) || (p.type === "item" && CHEST_TYPES.has(p.item ?? "")))) return true;
  if (activeFilters.has("hm") && HOLY_MOUNTAIN_TYPES.has(p.type)) return true;
  if (
    activeFilters.has("p") &&
    p.type === "item" &&
    (p.item === "potion" ||
      p.item === "potion_normal" ||
      p.item === "pouch" ||
      p.item === "powder_stash" ||
      p.item === "powder_stash_pouch")
  )
    return true;
  if (
    activeFilters.has("h") &&
    p.type === "item" &&
    (p.item === "heart" || p.item === "heart_bigger" || p.item === "full_heal")
  )
    return true;
  if (activeFilters.has("b") && BOSS_ALIASES.has(p.type)) return true;
  if (activeFilters.has("e") && p.type === "entity") return true;
  if (activeFilters.has("or") && p.type === "item" && p.item === "orb") return true;
  return false;
}
/** Select the nearest rows directly from the worker's ordered matches.
 * Equal distances retain input order, including at the 10/50 result boundary. */
function selectPOIs(
  pois: DynamicPOI[], slots: Uint32Array | undefined, x: number | null, y: number | null,
  filters: Set<string>, limit: number, skipGroups = false,
): DynamicPOI[] {
  const selected: DynamicPOI[] = [];
  const distances: number[] = [];
  const count = slots?.length ?? pois.length;
  for (let i = 0; i < count; i++) {
    const p = pois[slots ? slots[i] : i];
    if (skipGroups && (p.type === "enemies" || p.type === "props")) continue;
    if (x === null || y === null) {
      if (matchesFilters(p, filters)) selected.push(p);
      if (selected.length === limit) break;
      continue;
    }
    const dx = p.worldX - x, dy = p.worldY - y, d = dx * dx + dy * dy;
    // Many queries match thousands of creatures. Avoid evaluating category
    // and high-value rules once an item cannot outrank the current shortlist.
    if (selected.length === limit && !(d < distances[limit - 1])) continue;
    if (filters.size && !matchesFilters(p, filters)) continue;
    let j = Math.min(selected.length, limit - 1);
    while (j > 0 && d < distances[j - 1]) {
      distances[j] = distances[j - 1];
      selected[j] = selected[j - 1];
      j--;
    }
    distances[j] = d;
    selected[j] = p;
  }
  return selected;
}

export type UnifiedSearchCreateOptions = {
  currentMap: MapName;
  form: HTMLFormElement;
  initialFilters?: string[];
  getTelescopeSearchUrl?: (query: string) => string | undefined;
};

type UnifiedSearchConstructOptions = {
  currentMap: MapName;
  form: HTMLFormElement;
  searchInput: HTMLInputElement;
  searchResults: UnifiedSearchResults;
  initialFilters?: string[];
  getTelescopeSearchUrl?: (query: string) => string | undefined;
};

export interface UnifiedSearch {
  activeFilters: Set<string>;
  searchInput: HTMLInputElement;
  triggerSearch(value: string, selectIndex?: number): void;
  triggerSearchWithFallback(value: string, note: { text: string; telescopeUrl: string }, resultNotice?: string, rebuild?: () => string): void;
  setCategoryFilter(filter?: string): void;
  getCurrentQuery(): string;
  showOverlay(): void;
  on(event: "selected", listener: (target: TargetOfInterest | { type: "spell"; spell: any }) => void): this;
}

export class UnifiedSearch extends EventEmitter2 {
  private lastSearchText: string = "";
  private lastSearchFilters: string = "";
  private lastViewportKey: string = "";
  private isInteracting: boolean = false;

  public form: HTMLFormElement;
  public searchInput: HTMLInputElement;
  public activeFilters: Set<string> = new Set();
  private searchResults: UnifiedSearchResults;
  private getTelescopeSearchUrl?: (query: string) => string | undefined;
  private dynamicPOIs: DynamicPOI[] = [];
  private searchWorld?: string;
  private stagedPOIs?: DynamicPOI[];
  private worldSearch?: WorldSearch;
  private focusAfterQuery = false;
  private dynamicIndex: any = null; // FlexSearch.Document index for dynamic POIs
  private dynamicPOIMap: Map<string, DynamicPOI> = new Map(); // fast id→POI lookup
  private indexingState: "idle" | "indexing" | "ready" = "idle";
  private dynamicIndexPending = false;
  private cancelDynamicIndex?: () => void;

  private _currentMap: MapName;
  /** When set, alchemy recipe is displayed; suppress text-query / viewport-based result refreshes. */
  private alchemyActive: boolean = false;
  private indexingListeners: Set<(s: "idle" | "indexing" | "ready") => void> = new Set();
  /** One-shot Telescope fallback note for the next no-results render (pillar search links). */
  private pendingNoResultNote: { text: string; telescopeUrl: string } | null = null;
  private activeResultNotice: { text: string; forQuery: string } | null = null;
  /**
   * When the active query came from a pillar search link, this rebuilds it in
   * the CURRENT language. Only the active i18n bundle is loaded, so a localized
   * query ("Сундук с сокровищами") can't match an index re-tokenized into
   * another language after a language switch — refreshTranslations() calls this
   * to re-translate the box query so results survive the switch.
   */
  private activeQueryRebuild: (() => string) | null = null;

  public getIndexingState(): "idle" | "indexing" | "ready" {
    return this.indexingState;
  }

  public onIndexingStateChange(cb: (s: "idle" | "indexing" | "ready") => void): () => void {
    this.indexingListeners.add(cb);
    return () => this.indexingListeners.delete(cb);
  }

  public setAlchemyActive(active: boolean): void {
    const wasActive = this.alchemyActive;
    this.alchemyActive = active;
    if (!active) {
      for (const b of document.querySelectorAll<HTMLLabelElement>(".alchemy-filter-btn")) {
        b.classList.remove("active");
      }
      // When exiting alchemy mode, repopulate the results so the overlay
      // isn't left empty and can show "10 nearest" / the active query.
      if (wasActive) {
        this.lastSearchText = "__force__";
        this.lastViewportKey = "";
        this.updateSearchResults();
      }
    }
  }

  private clearAlchemyIfActive(): void {
    if (!this.alchemyActive) return;
    this.alchemyActive = false;
    for (const b of document.querySelectorAll<HTMLLabelElement>(".alchemy-filter-btn")) {
      b.classList.remove("active");
    }
    const hooks = (window as any).__noitamap;
    if (hooks && typeof hooks.handleAlchemyRecipe === "function") {
      hooks.handleAlchemyRecipe(null);
    }
  }

  public get currentMap(): MapName {
    return this._currentMap;
  }
  public set currentMap(value: MapName) {
    const wasDynamic = isDynamicMap(this._currentMap);
    const isDynamic = isDynamicMap(value);
    const changedMode = isDynamic && value !== this._currentMap;
    this._currentMap = value;
    if (wasDynamic !== isDynamic || changedMode) {
      this.rebuildFilters(value);
      // Clear search state so stale results don't persist
      this.searchInput.value = "";
      this.activeFilters.clear();
      this.lastSearchText = "__force__";
      this.lastSearchFilters = "";
      this.lastViewportKey = "";
      this.updateSearchResults();
    }
  }

  private constructor({ currentMap, form, searchInput, searchResults, initialFilters, getTelescopeSearchUrl }: UnifiedSearchConstructOptions) {
    super();

    this._currentMap = currentMap;
    this.form = form;
    this.searchInput = searchInput;
    this.searchResults = searchResults;
    this.getTelescopeSearchUrl = getTelescopeSearchUrl;
    if (initialFilters) {
      initialFilters.forEach((f) => this.activeFilters.add(f));
    }

    _activeSearch = this;

    this.bindEvents();
  }

  /** Set interaction state (pause sorting during map move) */
  setInteracting(interacting: boolean): void {
    this.isInteracting = interacting;
    // When interaction ends, do one final sort
    if (!interacting) {
      this.notifyViewportChanged();
    }
  }

  /** Notify the search that the map viewport has moved. Re-sorts results by proximity. */
  notifyViewportChanged(): void {
    if (this.alchemyActive) return;
    if (!isDynamicMap(this.currentMap)) return;
    if (this.isInteracting) return; // Skip sorting while user is actively moving the map

    if (this.searchInput.value.trim() === "") {
      // Empty search on dynamic map: recalculate "10 nearest" with new viewport position
      this.lastViewportKey = ""; // force recalculation
      this.lastSearchText = "__force__"; // bypass dedup guard
      this.updateSearchResults();
      return;
    }

    // Non-empty search: just re-sort existing results by proximity
    const urlParams = new URLSearchParams(window.location.search);
    const x = parseInt(urlParams.get("x") ?? "", 10);
    const y = parseInt(urlParams.get("y") ?? "", 10);
    if (!isNaN(x) && !isNaN(y)) {
      this.searchResults.resortByProximity(x, y);
    }
  }

  private bindEvents() {
    this.searchResults.on("selected", (result: any) => {
      this.emit("selected", result);
    });

    const debounced = debounce(100, () => this.updateSearchResults());
    this.searchInput.addEventListener("blur", () => { this.focusAfterQuery = false; });

    // never submit the form
    this.form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      // if the "search" event isn't present, still update the search
      // results when the user hits enter in the search box
      debounced();
    });

    // nonstandard event for when user hits enter (or clicks the x) in
    // an <input type="search">
    this.searchInput.addEventListener("search", debounced);

    this.searchInput.addEventListener("keydown", (ev) => {
      if (!(ev.altKey || ev.shiftKey || ev.ctrlKey || ev.metaKey || ev.isComposing)) {
        switch (ev.key) {
          case "Escape":
            this.searchInput.value = "";
            this.clearAlchemyIfActive();
            this.updateSearchResults();
            break;
          case "ArrowDown":
            ev.preventDefault();
            ev.stopPropagation();
            // Enter the current query's rows even if the key beats the worker.
            if (this.lastSearchText !== this.searchInput.value) this.updateSearchResults();
            if (this.searchInput.value && this.worldSearch?.pending) this.focusAfterQuery = true;
            else this.searchResults.focusNext();
            return;
          case "ArrowUp":
            ev.preventDefault();
            ev.stopPropagation();
            this.focusAfterQuery = false;
            this.searchResults.focusPrevious();
            return;
        }
      }
    });

    // Input covers typing, paste and clearing without rebuilding on navigation.
    this.searchInput.addEventListener("input", (ev) => {
      if (ev instanceof InputEvent && ev.isComposing) return;
      this.clearAlchemyIfActive();
      // Manual typing invalidates the pillar-search re-translation binding.
      this.activeQueryRebuild = null;
      this.focusAfterQuery = false;
      // Worker lookups already discard superseded queries. Only coalesce
      // synchronous index and nearest-neighbour scans on the page thread.
      if (this.worldSearch && this.indexingState === "ready" && this.searchInput.value)
        this.updateSearchResults();
      else debounced();
    });

    this.searchResults.on("blur", () => {
      this.searchInput.focus();
    });

    for (const filterCheckbox of document.querySelectorAll<HTMLInputElement>(
      '#unifiedSearchFilterBox input[type="checkbox"][data-filter]',
    )) {
      if (this.activeFilters.has(filterCheckbox.value)) {
        filterCheckbox.checked = true;
      }
      filterCheckbox.addEventListener("change", () => {
        if (filterCheckbox.checked) {
          this.activeFilters.add(filterCheckbox.value);
        } else {
          this.activeFilters.delete(filterCheckbox.value);
        }
        this.updateSearchResults();
      });
    }
  }

  /** Bind filter checkbox events. Must be called after filter DOM is created. */
  bindFilterEvents() {
    for (const filterCheckbox of document.querySelectorAll<HTMLInputElement>(
      '#unifiedSearchFilterBox input[type="checkbox"][data-filter]',
    )) {
      if (this.activeFilters.has(filterCheckbox.value)) {
        filterCheckbox.checked = true;
      }
      filterCheckbox.addEventListener("change", () => {
        if (filterCheckbox.checked) {
          this.activeFilters.add(filterCheckbox.value);
        } else {
          this.activeFilters.delete(filterCheckbox.value);
        }
        this.updateSearchResults();
      });
    }
  }

  /** Rebuild filter checkboxes when switching between dynamic and static map types. */
  private rebuildFilters(newMap: MapName): void {
    const filterBox = document.getElementById("unifiedSearchFilterBox");
    if (!filterBox) return;

    // Dispose existing popovers
    filterBox.querySelectorAll('[data-noitamap-popover]').forEach((el: Element) => {
      const existing = bootstrap?.Popover?.getInstance(el);
      if (existing) existing.dispose();
    });
    filterBox.replaceChildren();

    const dynamic = isDynamicMap(newMap);
    const filters = searchFilterIcons(dynamic);

    const FILTER_LABELS: Record<string, string> = {
      w: i18next.t("filterLabels.wands", "Wands"),
      s: i18next.t("filterLabels.spells", "Spells"),
      i: i18next.t("filterLabels.items", "Items"),
      c: i18next.t("filterLabels.chests", "Chests"),
      hm: i18next.t("filterLabels.holyMountains", "Holy Mountains"),
      p: i18next.t("filterLabels.potions", "Potions & Flasks"),
      h: i18next.t("filterLabels.hearts", "Hearts & Heals"),
      pk: i18next.t("filterLabels.perks", "Perks"),
      b: i18next.t("filterLabels.bosses", "Bosses"),
      e: i18next.t("filterLabels.creatures", "Enemies"),
      st: i18next.t("filterLabels.structures", "Structures"),
      or: i18next.t("filterLabels.orbs", "Orbs"),
      pi: i18next.t("filterLabels.pillars", "Achievement Pillars"),
      sa: i18next.t("filterLabels.spatialAwareness", "Spatial Awareness"),
      msg: i18next.t("filterLabels.hiddenMessages", "Hidden Messages"),
    };
    const FILTER_DESCRIPTIONS: Record<string, string> = {
      w: i18next.t("searchFilters.wands", "Filter results to show only wands"),
      s: i18next.t("searchFilters.spells", "Filter results to show only spells"),
      i: i18next.t("searchFilters.items", "Filter results to show only items"),
      c: i18next.t("searchFilters.chests", "Filter results to show only chests"),
      hm: i18next.t("searchFilters.holyMountains", "Filter results to show only Holy Mountain shops"),
      p: i18next.t("searchFilters.potions", "Filter results to show only potions"),
      h: i18next.t("searchFilters.hearts", "Filter results to show only hearts"),
      pk: i18next.t("searchFilters.perks", "Filter results to show only perks"),
      b: i18next.t("searchFilters.bosses", "Filter results to show only bosses"),
      e: i18next.t("searchFilters.creatures", "Filter results to show only creatures"),
      st: i18next.t("searchFilters.structures", "Filter results to show only structures"),
      or: i18next.t("searchFilters.orbs", "Filter results to show only orbs"),
      pi: i18next.t("searchFilters.pillars", "Filter results to show only Achievement Pillar segments"),
      sa: i18next.t("searchFilters.spatialAwareness", "Filter results to show only spatial awareness points"),
      msg: i18next.t("searchFilters.hiddenMessages", "Filter results to show only hidden messages"),
    };

    for (const filter of filters) {
      const filterLabel = document.createElement("label");
      filterLabel.tabIndex = 0;
      const labelText = FILTER_LABELS[filter.type] || filter.type;
      filterLabel.dataset.noitamapPopover = '';
      filterLabel.dataset.bsPlacement = "bottom";
      filterLabel.dataset.bsTrigger = "hover";
      filterLabel.dataset.bsHtml = "true";
      filterLabel.dataset.bsTitle = labelText;
      filterLabel.dataset.bsContent = FILTER_DESCRIPTIONS[filter.type] || labelText;
      filterLabel.dataset.filterType = filter.type;
      const filterCheckbox = document.createElement("input");
      filterCheckbox.type = "checkbox";
      filterCheckbox.value = filter.type;
      filterCheckbox.dataset.filter = "true";
      filterLabel.appendChild(filterCheckbox);
      const filterIcon = document.createElement("img");
      filterIcon.src = startupIcon(filter.iconSrc);
      filterIcon.alt = "";
      filterIcon.classList.add("pixelated-image");
      if (filter.type === "w") filterIcon.classList.add("filter-wand");
      filterIcon.draggable = false;
      filterLabel.appendChild(filterIcon);
      filterBox.appendChild(filterLabel);
    }

    if (dynamic) appendAlchemyStubs(filterBox);
    if (dynamic) appendHighValueStub(filterBox, this);

    // Initialize Bootstrap popovers
    // @ts-ignore
    filterBox.querySelectorAll('[data-noitamap-popover]').forEach((el: HTMLElement) => new bootstrap.Popover(el));

    // Re-bind filter checkbox events
    this.bindFilterEvents();
  }

  /** Refresh filter popover translations after language change */
  refreshFilterTranslations() {
    const FILTER_LABELS: Record<string, string> = {
      w: i18next.t("filterLabels.wands", "Wands"),
      s: i18next.t("filterLabels.spells", "Spells"),
      i: i18next.t("filterLabels.items", "Items"),
      c: i18next.t("filterLabels.chests", "Chests"),
      hm: i18next.t("filterLabels.holyMountains", "Holy Mountains"),
      p: i18next.t("filterLabels.potions", "Potions & Flasks"),
      h: i18next.t("filterLabels.hearts", "Hearts & Heals"),
      pk: i18next.t("filterLabels.perks", "Perks"),
      b: i18next.t("filterLabels.bosses", "Bosses"),
      e: i18next.t("filterLabels.creatures", "Enemies"),
      st: i18next.t("filterLabels.structures", "Structures"),
      or: i18next.t("filterLabels.orbs", "Orbs"),
      pi: i18next.t("filterLabels.pillars", "Achievement Pillars"),
      sa: i18next.t("filterLabels.spatialAwareness", "Spatial Awareness"),
      msg: i18next.t("filterLabels.hiddenMessages", "Hidden Messages"),
    };
    const FILTER_DESCRIPTIONS: Record<string, string> = {
      w: i18next.t("searchFilters.wands", "Filter results to show only wands"),
      s: i18next.t("searchFilters.spells", "Filter results to show only spells"),
      i: i18next.t("searchFilters.items", "Filter results to show only items"),
      c: i18next.t("searchFilters.chests", "Filter results to show only chests"),
      hm: i18next.t("searchFilters.holyMountains", "Filter results to show only Holy Mountain shops"),
      p: i18next.t("searchFilters.potions", "Filter results to show only potions"),
      h: i18next.t("searchFilters.hearts", "Filter results to show only hearts"),
      pk: i18next.t("searchFilters.perks", "Filter results to show only perks"),
      b: i18next.t("searchFilters.bosses", "Filter results to show only bosses"),
      e: i18next.t("searchFilters.creatures", "Filter results to show only creatures"),
      st: i18next.t("searchFilters.structures", "Filter results to show only structures"),
      or: i18next.t("searchFilters.orbs", "Filter results to show only orbs"),
      pi: i18next.t("searchFilters.pillars", "Filter results to show only Achievement Pillar segments"),
      sa: i18next.t("searchFilters.spatialAwareness", "Filter results to show only spatial awareness points"),
      msg: i18next.t("searchFilters.hiddenMessages", "Filter results to show only hidden messages"),
    };

    for (const label of document.querySelectorAll<HTMLLabelElement>(
      "#unifiedSearchFilterBox label[data-filter-type]",
    )) {
      const type = label.dataset.filterType!;
      const title = FILTER_LABELS[type] || type;
      label.dataset.bsTitle = title;
      label.dataset.bsContent = FILTER_DESCRIPTIONS[type] || title;
      // Dispose and re-create popover with new content
      const existing = bootstrap?.Popover?.getInstance(label);
      if (existing) existing.dispose();
      new bootstrap.Popover(label);
    }
  }

  setSearchValueWithoutTriggering(value: string) {
    this.searchInput.value = value;
    this.lastSearchText = value;
  }

  getCurrentQuery(): string {
    return this.searchInput.value;
  }

  triggerSearch(value: string) {
    this.searchInput.value = value;
    (this as any).explicitShowRequested = true;
    // Bypass the dedup guard in updateSearchResults: a pillar link can fire
    // the SAME query that's already in the input (orb chips on two different
    // cards), and without this the guard would return early, never consuming
    // explicitShowRequested — so the results overlay wouldn't reopen.
    this.lastSearchText = "__force__";
    this.updateSearchResults();
  }

  /**
   * Pillar search link: run a query and, if it finds nothing on this seed's
   * visible map, show a Telescope fallback note (the target may still exist
   * off-screen or in a parallel world the map didn't render). The note is
   * consumed on the next render. `resultNotice` is the opposite case — an
   * info banner shown WITH the results (e.g. structure searches where only
   * the destination chamber exists on this seed); it stays attached to this
   * exact query and disappears once the query changes.
   */
  triggerSearchWithFallback(value: string, note: { text: string; telescopeUrl: string }, resultNotice?: string, rebuild?: () => string): void {
    this.pendingNoResultNote = note;
    this.activeResultNotice = resultNotice ? { text: resultNotice, forQuery: value } : null;
    this.activeQueryRebuild = rebuild ?? null;
    this.triggerSearch(value);
  }

  /**
   * Replace the active category filters with exactly `filter` (or none),
   * keeping the pro high-value overlay ("hv") untouched — pillar search links
   * co-activate the one filter that matches their target, and a lingering
   * filter from a previous link would hide the new results (e.g. a perks
   * filter left on while searching utility boxes). Checkbox UI is synced.
   */
  setCategoryFilter(filter?: string): void {
    for (const f of [...this.activeFilters]) if (f !== "hv") this.activeFilters.delete(f);
    if (filter) this.activeFilters.add(filter);
    for (const cb of document.querySelectorAll<HTMLInputElement>(
      '#unifiedSearchFilterBox input[type="checkbox"][data-filter]',
    )) {
      cb.checked = this.activeFilters.has(cb.value);
    }
  }

  /** A prepared index may finish before its terrain and click targets.
   * Keep both nearest and text queries behind the existing indexing state. */
  prepareDynamicPOIs(pois: DynamicPOI[], world?: string, labels?: CompiledLabels): void {
    this.stagedPOIs = pois;
    this.setIndexingState("indexing");
    this.installDynamicPOIs(pois, world, labels);
  }

  discardPreparedPOIs(): void {
    if (!this.stagedPOIs) return;
    this.stagedPOIs = undefined;
    this.cancelDynamicIndex?.();
    this.cancelDynamicIndex = undefined;
    this.worldSearch?.dispose();
    this.worldSearch = undefined;
    this.dynamicIndexPending = false;
    this.dynamicPOIs = [];
    this.dynamicPOIMap.clear();
    this.dynamicIndex = null;
    this.searchWorld = undefined;
  }

  setDynamicPOIs(pois: DynamicPOI[], world?: string): void {
    const staged = this.stagedPOIs === pois && this.searchWorld === world;
    this.stagedPOIs = undefined;
    if (staged) this.setIndexingState("ready");
    else this.installDynamicPOIs(pois, world);
  }

  private installDynamicPOIs(pois: DynamicPOI[], world?: string, labels?: CompiledLabels): void {
    this.searchWorld = world;
    // Append the true-orb synthetic POIs (see getTrueOrbPOIs) unless the
    // generation already carries real orb POIs (NG+ maps, where
    // biomeData.orbs is populated). Empty input means the map was cleared —
    // keep it empty.
    if (this.currentMap === "dynamic-main-branch" && pois.length > 0 && !pois.some((p) => p.item === "orb")) {
      pois = pois.concat(getTrueOrbPOIs());
    }
    this.dynamicPOIs = pois;
    this.rebuildDynamicIndex(pois, true, labels);
    // Refresh open results and invalidate the nearest list for the next focus.
    this.lastSearchText = "__force__";
    this.lastViewportKey = "";
    this.updateSearchResults();
  }

  /** Set the search indexing state (idle | indexing | ready). */
  setIndexingState(state: "idle" | "indexing" | "ready"): void {
    // The map pipeline can finish before the task-sliced search index. Publish
    // ready only with the complete selected-seed index, never a partial one.
    if (state === "ready" && (this.dynamicIndexPending || this.stagedPOIs)) return;
    const prev = this.indexingState;
    this.indexingState = state;
    if (prev !== state) {
      for (const cb of this.indexingListeners) {
        try {
          cb(state);
        } catch {
          /* ignore listener errors */
        }
      }
    }
    if (this.alchemyActive) return;
    // When transitioning to 'ready', force a search refresh so results appear
    if (state === "ready" && prev === "indexing") {
      this.lastSearchText = "__force__";
      this.lastViewportKey = "";
      this.updateSearchResults();
    }
    // When transitioning to 'indexing', update display immediately
    if (state === "indexing") {
      this.lastSearchText = "__force__";
      this.updateSearchResults();
    }
  }

  /** Build a FlexSearch Document index over the dynamic POI array for fast text queries. */
  private rebuildDynamicIndex(pois: DynamicPOI[], useWorker = true, labels?: CompiledLabels): void {
    this.focusAfterQuery = false;
    const previous = this.worldSearch;
    this.worldSearch = undefined;
    this.cancelDynamicIndex?.();
    this.cancelDynamicIndex = undefined;
    this.dynamicIndexPending = false;
    // Build a compound searchable text field for each POI
    const poiMap = new Map();

    let worldSearch: WorldSearch | undefined;
    if (useWorker && pois.length > 256 && typeof Worker !== "undefined") {
      const refresh = () => {
        if (this.worldSearch !== worldSearch) return;
        const focus = this.focusAfterQuery && this.searchInput.value === this.lastSearchText;
        this.focusAfterQuery = false;
        this.lastSearchText = "__force__";
        this.updateSearchResults();
        if (focus && document.activeElement === this.searchInput) this.searchResults.focusNext();
      };
      const fallback = () => {
        if (this.worldSearch === worldSearch) this.rebuildDynamicIndex(pois, false);
      };
      try { worldSearch = this.worldSearch = new WorldSearch(refresh, fallback, this.stagedPOIs ? this.searchWorld : undefined, previous); }
      catch { /* Use the time-sliced in-page index when workers are unavailable. */ }
    }

    // The incoming world can now own a separate slot on the same worker.
    previous?.dispose();

    // A worker match is already a direct slot into pois. The local Document
    // and ID-to-object map are needed only by the fallback.
    const index: any = worldSearch ?? new FlexSearch.Document({
      document: { id: "id", index: ["searchText"] }, tokenize: "forward",
    });

    const translator = labels && worldSearch ? gameTranslator.forSearch() : gameTranslator;

    // Pre-build O(1) spell lookup to avoid O(N) spells.find() per spell reference
    const spellById = new Map<string, (typeof spells)[0]>();
    for (const s of spells) spellById.set(s.id, s);

    // Both loose spells and boss/shop/chest spell records must match the same
    // IDs and translated names. Pillar cards can also query common.csv action
    // keys, including their raw-key fallback before a translation is available.
    // The forward index keeps only the first occurrence of a word. A wand
    // can repeat a spell many times. Expand its aliases once per language
    // rebuild and append them once per POI, in first-occurrence order.
    const spellLabels = new Map<string, string>();
    const includedSpells = new Set<string>();
    const appendSpell = (parts: string[], id: unknown) => {
      if (typeof id !== "string" || !id) return;
      if (includedSpells.has(id)) return;
      includedSpells.add(id);
      let label = spellLabels.get(id);
      if (label === undefined) {
        const spell = spellById.get(id) ?? spellById.get(id.toUpperCase());
        label = id;
        if (spell) {
          const key = `action_${spell.id.toLowerCase()}`;
          const aliases = new Set([id, spell.id, spell.name, translator.translateSpell(spell.name),
            key, translator.translateItem(key)]);
          label = Array.from(aliases).filter(Boolean).join(" ");
        }
        spellLabels.set(id, label);
      }
      parts.push(label);
    };
    const spellPickupId = (poi: { type: string; item?: string; spell?: string }) =>
      poi.type === "spell" ? poi.spell ?? poi.item : poi.item === "spell" ? poi.spell : undefined;
    const appendPerk = (parts: string[], id: string) => {
      const key = perkNameKey(id);
      parts.push(id, key, translator.translateItem(key));
    };
    const appendMaterial = (parts: string[], id: string) => {
      parts.push(id, id.startsWith("mat_") ? id : `mat_${id}`, translator.translateMaterial(id));
    };

    // Ordinary creature placements dominate the inventory. Build their
    // canonical names, translations and aliases once per language rebuild.
    // Items with loot or additional searchable fields still use the full path.
    const creatures = new Map<string, { name?: string; text: string }>();
    const indexPOI = (p: DynamicPOI) => {
      if (!worldSearch) poiMap.set(p.id, p);
      const creature = p.type === "entity" && typeof p.entity === "string" &&
        p.item == null && !p.enemy && !p.material && !p.nameKey && !p.isTaikasauva &&
        !p.cards?.length && !p.always_casts?.length && !p.items?.length ? p.entity : undefined;
      if (creature) {
        const cached = creatures.get(creature);
        if (cached && cached.name === p.name) {
          index.add({ id: p.id, searchText: cached.text });
          return;
        }
      }

      // Concatenate all searchable fields into one text blob
      const parts: string[] = [p.name ?? "", p.type ?? "", p.item ?? "", p.enemy ?? "", p.material ?? ""];
      const bossAliases = BOSS_ALIASES.get(p.type);
      if (bossAliases) parts.push(...bossAliases);
      // Index the same localized item/type label that the result row displays.
      // Raw generator records often have only `great_chest`, not a nameKey.
      const itemLabel = translator.translateItem(p.item ?? p.type);
      if (itemLabel) parts.push(itemLabel);

      // POIs carrying an explicit in-game translation key (e.g. item_chest_dark,
      // item_chest_light, item_musicstone) are searchable by their localized name.
      if ((p as any).nameKey) {
        const t = translator.translateItem(String((p as any).nameKey));
        if (t && t !== (p as any).nameKey) parts.push(t);
      }

      // Pillar search links put a localized item name in the search bar. Index
      // that same name (keyed on POI type or item id, see ITEM_SEARCH_NAME_KEYS)
      // so multi-instance sacrifice items / orbs are found in every language.
      {
        const nameKey = ITEM_SEARCH_NAME_KEYS[p.type] ?? ITEM_SEARCH_NAME_KEYS[p.item ?? ""];
        if (nameKey) {
          const t = translator.translateItem(nameKey);
          if (t && t !== nameKey) parts.push(t);
        }
        // Props with no in-game name (statue_hand, sunstones): index the
        // approved pillar.item.* translation so the pillar link's query hits.
        const localeKey = ITEM_LOCALE_NAME_KEYS[p.item ?? ""] ?? ITEM_LOCALE_NAME_KEYS[p.type];
        if (localeKey) parts.push(resolvePillarItemName(localeKey, (k, dv) => String(i18next.t(k, dv))));
      }

      // Achievement pillar segments: index the curated title (p.name), the
      // localized pillar theme ("Pillar of Bosses") and, when the requirement
      // names a boss/essence via a common.csv key, that verified localized
      // name — so "Suomuhauki" or its translation finds the boss's segment.
      // Boss segments also index the English community alias ("Dragon"),
      // mirroring the boss POIs themselves.
      if (isAchievementPillarSegment(p)) {
        parts.push("pillar", "achievement");
        const theme = (p as any).theme;
        if (theme) {
          const t = i18next.t(String(theme), String(theme));
          if (t) parts.push(t);
        }
        // Localized title (common.csv name / pillar.title.<flag>); the English
        // curated title is already in the blob via p.name.
        const title = pillarSegmentTitle(
          p as any,
          (k) => translator.translateItem(k),
          (k, dv) => i18next.t(k, dv),
        );
        if (title) parts.push(title);
        const spec = pillarReqSpec(p as any);
        const cid = spec?.creatureId ?? (spec?.targetType ? PILLAR_TARGET_CREATURE[spec.targetType] : undefined);
        if (cid) {
          const alias = CREATURE_ALIASES[cid];
          if (alias) parts.push(alias);
          const data = CREATURE_DATA[cid];
          if (data?.name) parts.push(data.name);
          if (data?.alias) parts.push(data.alias);
        }
      }

      // Add entity name and translated name for creature search
      let entityNameForSearch = "";
      if (p.type === "entity" && (p as any).entity) {
        entityNameForSearch = canonicalEntityId(String((p as any).entity));
      } else if (p.type === "alchemist_boss") {
        entityNameForSearch = "boss_alchemist";
      } else if (p.type === "mestari_boss") {
        entityNameForSearch = "boss_wizard";
      } else if (p.type === "boss_ghost") {
        entityNameForSearch = "boss_ghost";
      } else if (p.type === "triangle_boss") {
        entityNameForSearch = "boss_gate";
      } else if (p.type === "pyramid_boss") {
        entityNameForSearch = "boss_limbs";
      } else if (p.type === "dragon") {
        entityNameForSearch = "boss_dragon";
      } else if (p.type === "friend") {
        entityNameForSearch = "friend";
      } else if (p.type === "boss_sky") {
        entityNameForSearch = "boss_sky";
      } else if (p.type === "boss_wizard" || p.type === "mestari_boss") {
        entityNameForSearch = "boss_wizard";
      } else if (p.type === "boss_centipede") {
        entityNameForSearch = "boss_centipede";
      } else if (p.type === "boss_robot") {
        entityNameForSearch = "boss_robot";
      } else if (p.type === "boss_meat") {
        entityNameForSearch = "boss_meat";
      } else if (p.type === "boss_pit") {
        entityNameForSearch = "boss_pit";
      } else if (p.type === "boss_fish") {
        entityNameForSearch = "fish_giga";
      } else if (p.type === "tiny") {
        entityNameForSearch = "maggot_tiny";
      } else if (p.type === "islandspirit") {
        entityNameForSearch = "boss_spirit";
      }

      if (entityNameForSearch) {
        parts.push(entityNameForSearch);
        const translated = translator.translateItem(`animal_${entityNameForSearch}`);
        if (translated !== `animal_${entityNameForSearch}`) {
          parts.push(translated);
        }
        // Add English alias so "Rat", "Tentacler" etc. work in any language
        const alias = CREATURE_ALIASES[entityNameForSearch];
        if (alias) parts.push(alias);
        // Add official Finnish name so it's always searchable
        const data = CREATURE_DATA[entityNameForSearch];
        if (data?.name) parts.push(data.name);
        if (data?.alias) parts.push(data.alias);
      }

      // Add "flask" alias for potions so old-school players can find them
      if (p.item === "potion" || p.item === "potion_normal") {
        parts.push("flask");
      }

      // "Alive" wands (Taikasauva): p.name was overwritten with the gun-name
      // adjective, so the display "Taikasauva <Adj> wand" never reaches the
      // index. Add the Taikasauva label (+ translated name) so text search hits.
      if ((p as any).isTaikasauva) {
        parts.push("Taikasauva", "alive wand");
        const tk = translator.translateItem("animal_wand_ghost");
        if (tk && tk !== "animal_wand_ghost") parts.push(tk);
      }

      // Paha Silmä (Evil Eye): the POI carries only its Finnish name. Add the
      // English aliases so "evil eye" / "eye" find it. Keyed on item id so it
      // works on both freshly generated and previously baked POIs.
      if (p.type === "item" && p.item === "paha_silma") {
        parts.push("Paha Silmä", "paha silma", "evil eye", "eye");
      }

      // Loot-shaped mimics retain their creature names and existing aliases.
      const mimic = getMimicEntityId(p);
      if (mimic) {
        const key = `animal_${mimic}`;
        const translated = translator.translateItem(key);
        if (translated && translated !== key) parts.push(translated);
        const creature = CREATURE_DATA[mimic];
        if (creature?.name) parts.push(creature.name);
        if (creature?.alias) parts.push(creature.alias);
        if (mimic === 'mimic_potion') parts.push('mimic potion', 'mimicium');
      }

      // Emerald Tablets: index the proper title ("Secretorum Hermetis",
      // "Tabula Smaragdina", "Emerald Tablet - volume II") so they are findable
      // by their in-game name, not just "tablet".
      if (p.type === "item" && p.item === "emerald_tablet") {
        parts.push("tablet", "emerald tablet");
        if ((p as any).titleKey) {
          const t = translator.translateItem(String((p as any).titleKey));
          if (t && t !== (p as any).titleKey) parts.push(t);
        }
      }

      // Special named wands (Huilu/Kantele) carry only their Finnish name. Add
      // the English alias so e.g. "flute" finds Huilu. Keyed by sprite (stable).
      if (p.type === "wand" && (p as any).sprite) {
        const alias = SPECIAL_WAND_ALIAS[String((p as any).sprite)];
        if (alias) parts.push(alias);
      }

      // Match the translated material and the mat_* fallback used by pillars.
      if (p.material) appendMaterial(parts, p.material);
      if (p.type === "item" && p.item === "full_heal") {
        parts.push("full heal", "full health regeneration");
      }

      // Essences: index the translated name (item_essence_<material>) so they
      // are searchable in every language, not just by the English name.
      if (p.item === "essence" && p.material) {
        const key = `item_essence_${p.material}`;
        const t = translator.translateItem(key);
        if (t && t !== key) parts.push(t);
      }

      // Preserve raw perk IDs as well as labels for pillar OR-query fallbacks.
      if (p.item === "perk" && p.perk) appendPerk(parts, p.perk);
      if (includedSpells.size) includedSpells.clear();
      appendSpell(parts, spellPickupId(p));
      if (p.cards) for (const id of p.cards) appendSpell(parts, id);
      if (p.always_casts) for (const id of p.always_casts) appendSpell(parts, id);

      // Only unexpanded containers (e.g. chest loot) own nested items here.
      // Expanded contents and boss rewards are indexed on their own records.
      // Parent preview/reward metadata must not produce a second match.
      if (p.items && Array.isArray(p.items)) {
        for (const ci of p.items) {
          if (ci.ignore) continue;
          if (ci.item) parts.push(ci.item);
          if (ci.name) parts.push(ci.name);
          if (ci.nameKey) {
            const t = translator.translateItem(String(ci.nameKey));
            if (t && t !== ci.nameKey) parts.push(t);
          }
          if (ci.material) appendMaterial(parts, ci.material);
          if (ci.item === "full_heal") parts.push("full heal", "full health regeneration");
          if (ci.enemy) parts.push(ci.enemy);
          appendSpell(parts, ci.spell ?? spellPickupId(ci));
          // Essence / perk drops: index their translated names.
          if (ci.item === "essence" && ci.material) {
            const k = `item_essence_${ci.material}`;
            const t = translator.translateItem(k);
            if (t && t !== k) parts.push(t);
          }
          if (ci.item === "perk" && ci.perk) appendPerk(parts, ci.perk);
          if (ci.item === "potion" || ci.item === "potion_normal") {
            parts.push("flask");
          }
          if (ci.cards) for (const id of ci.cards) appendSpell(parts, id);
          if (ci.always_casts) for (const id of ci.always_casts) appendSpell(parts, id);
        }
      }

      const searchText = parts.filter(Boolean).join(" ");
      if (creature) creatures.set(creature, { name: p.name, text: searchText });
      index.add({ id: p.id, searchText });
    };
    const publish = () => {
      this.dynamicIndex = worldSearch ? null : index;
      this.dynamicPOIMap = poiMap;
      this.dynamicIndexPending = false;
      if (this.indexingState === 'indexing') this.setIndexingState('ready');
      this.lastSearchText = '__force__';
      this.lastViewportKey = '';
      this.updateSearchResults();
    };
    // Keep small updates synchronous. Full daily inventories contain tens of
    // thousands of translated/tokenized records; a single loop freezes pan
    // and zoom even though the baked image has already painted.
    if (pois.length <= 256) {
      for (const poi of pois) indexPOI(poi);
      publish();
      return;
    }
    this.dynamicIndexPending = true;
    this.setIndexingState('indexing');
    let next = 0, cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let channel: MessageChannel | undefined;
    const cancel = () => {
      cancelled = true;
      clearTimeout(timer);
      if (channel) {
        channel.port1.onmessage = null;
        channel.port1.close(); channel.port2.close(); channel = undefined;
      }
    };
    this.cancelDynamicIndex = cancel;
    let receipt: ReturnType<typeof identifySearchText> | undefined;
    let startDigest: (() => void) | undefined;
    const complete = () => { if (this.worldSearch === worldSearch) publish(); };
    const batch = () => {
      if (cancelled) return;
      const until = performance.now() + 4;
      // Keep the first slice small. Subsequent dictionary inserts are often
      // repeated labels, so use the remaining time within the same 4 ms budget.
      const end = worldSearch && next ? pois.length : Math.min(next + 128, pois.length);
      try {
        do {
          const repeat = labels?.sources[next];
          if (repeat !== undefined && repeat >= 0 && worldSearch && labels) {
            if (labels.uniqueRepeats) {
              const endOfRun = worldSearch.repeatRun(labels.sources, next, end);
              if (endOfRun > next) { next = endOfRun; continue; }
            } else if (worldSearch.repeat(pois[next].id, repeat, false)) { ++next; continue; }
          }
          indexPOI(pois[next++]);
        } while (next < end && performance.now() < until);
      } catch (error) {
        cancel();
        this.cancelDynamicIndex = undefined;
        this.dynamicIndexPending = false;
        this.dynamicIndex = null;
        this.dynamicPOIMap = new Map();
        console.warn('[Search] Dynamic index unavailable:', error);
        this.setIndexingState('ready');
        return;
      }
      if (next < pois.length) schedule();
      else {
        cancel();
        this.cancelDynamicIndex = undefined;
        if (worldSearch) {
          worldSearch.finish(complete, receipt);
          // Only future reloads need the ordered ID fingerprint. Keep its
          // large serialization out of the turn publishing the live index.
          if (startDigest && typeof requestIdleCallback === 'function') {
            requestIdleCallback(() => {
              if (this.worldSearch === worldSearch) startDigest?.();
            }, { timeout: 500 });
          } else startDigest?.();
        } else publish();
      }
    };
    const post = () => {
      if (cancelled) return;
      if (channel) channel.port2.postMessage(null);
      else timer = setTimeout(batch, 0);
    };
    const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
    const schedule = () => {
      // A continuation yields to rendering and user input, but doesn't have to
      // wait behind all outstanding static tile and storage callbacks.
      if (worldSearch && (next || labels) && scheduler?.yield) void scheduler.yield().then(batch, post);
      else post();
    };
    try {
      if (typeof window.MessageChannel === 'function') {
        channel = new window.MessageChannel();
        channel.port1.onmessage = batch;
      }
    } catch { channel = undefined; }
    const locale = i18next.resolvedLanguage || i18next.language;
    if (worldSearch && this.stagedPOIs && this.searchWorld && locale && typeof indexedDB !== 'undefined') {
      // A fresh seed needs the fingerprint only to save its dictionary.
      // Snapshot IDs now. A cache lookup still needs the fingerprint immediately.
      const afterBuild = worldSearch.preparing ? undefined : new Promise<void>(resolve => { startDigest = resolve; });
      // The production module URL fingerprints label code and its imports,
      // including translations, independently of the deployment date.
      receipt = identifySearchText(this.currentMap, locale, pois, afterBuild, import.meta.url);
      if (worldSearch.preparing) {
        const owner = worldSearch;
        // Start the normal bounded build if the worker's early read stalls.
        // Stop it only after verifying the exact inventory that won the race.
        let waiting = true;
        timer = setTimeout(() => { waiting = false; schedule(); }, 60);
        void Promise.all([worldSearch.preparing, receipt]).then(([saved, key]) => {
          if (cancelled || this.worldSearch !== owner) return;
          if (!owner.restore(saved, key, pois.length)) {
            if (waiting) { clearTimeout(timer); schedule(); }
            return;
          }
          cancel();
          this.cancelDynamicIndex = undefined;
          publish();
        });
        return;
      }
    }
    schedule();
  }

  // Method to refresh search results with new translations
  refreshTranslations() {
    this.refreshFilterTranslations();

    // Rebuild the dynamic index: some POIs (orbs, sacrifice items) are only
    // searchable by their localized name (ITEM_SEARCH_NAME_KEYS), so the index
    // holds the previous language's tokens until rebuilt. Without this, a query
    // in the new language misses them.
    if (this.dynamicPOIs.length > 0) this.rebuildDynamicIndex(this.dynamicPOIs);

    // A pillar-search query is a localized item name; after the index is
    // re-tokenized into the new language the old-language text no longer
    // matches (only the active i18n bundle is loaded). Re-translate the box
    // query so the same search keeps working across a language switch.
    if (this.activeQueryRebuild) {
      const next = this.activeQueryRebuild();
      if (next) this.searchInput.value = next;
    }

    // Force update by ignoring last search state
    this.lastSearchText = "__force__";
    this.updateSearchResults();
  }

  /** Force a full re-render of search results (e.g. when spoiler-free toggles). */
  forceRefresh() {
    this.lastSearchText = "__force__";
    this.lastViewportKey = "";
    this.updateSearchResults();
  }

  private panelVisible?: () => boolean;

  public updateSearchResults() {
    if (this.alchemyActive) return;
    // Consume any pending pillar-search fallback note exactly once per render,
    // so a stale note can't leak onto a later hand-typed query that misses.
    const pillarNote = this.pendingNoResultNote ?? undefined;
    this.pendingNoResultNote = null;
    const searchText = this.searchInput.value;
    // Also check viewport position for dynamic map proximity sorting
    const urlParams = new URLSearchParams(window.location.search);
    const vpKey = `${urlParams.get("x") ?? ""},${urlParams.get("y") ?? ""}`;
    const filterKey = [...this.activeFilters].sort().join(",");
    if (this.lastSearchText === searchText && this.lastSearchFilters === filterKey && this.lastViewportKey === vpKey)
      return;
    this.lastSearchText = searchText;
    this.lastSearchFilters = filterKey;
    this.lastViewportKey = vpKey;

    const isDynamic = isDynamicMap(this.currentMap);

    // Read player position from URL for proximity sorting (needed for both empty & non-empty search on dynamic map)
    // NB: use Number.isNaN, NOT `|| null` — `parseFloat("0") || null` is null,
    // which broke the "10 nearest" view whenever the viewport sat at x=0 or y=0
    // (the default whole-world baked-daily view).
    const px = parseFloat(urlParams.get("x") ?? "");
    const py = parseFloat(urlParams.get("y") ?? "");
    const playerX = Number.isNaN(px) ? null : px;
    const playerY = Number.isNaN(py) ? null : py;

    if (searchText === "") {
      resetBiomeOverlays();
      if (isDynamic && this.indexingState === "indexing") {
        // Show indexing placeholder
        this.searchResults.setIndexingPlaceholder();
        return;
      }
      if (isDynamic && playerX !== null && playerY !== null && this.dynamicPOIs && this.dynamicPOIs.length > 0) {
        // An unopened panel has no visible nearest rows. Refresh them at
        // focus using the latest viewport rather than drawing hidden icons.
        if (this.panelVisible && !this.panelVisible()) {
          this.lastSearchText = "__force__";
          return;
        }
        const sortedPOIs = selectPOIs(this.dynamicPOIs, undefined, playerX, playerY, this.activeFilters, 10, true);
        const CHUNK_SIZE = 512;

        // Map to expected UnifiedSearchResult format (adding overlayType, chunksAway, etc)
        const displayResults = sortedPOIs.map((p) => {
          const chunksAway = Math.round(Math.hypot(p.worldX - playerX, p.worldY - playerY) / CHUNK_SIZE);
          return {
            id: p.id,
            overlayType: "poi" as const,
            name: p.name ?? p.type,
            displayName: p.name ?? p.type,
            x: p.worldX,
            y: p.worldY,
            maps: [this.currentMap],
            chunksAway,
            isDynamic: true,
            type: p.type,
            sprite: p.sprite,
            wandName: p.name,
            isTaikasauva: (p as any).isTaikasauva === true,
            cards: p.cards,
            alwaysCasts: p.always_casts,
            item: p.item,
            material: p.material,
            enemy: p.enemy,
            entity: p.entity,
            items: getPoiPreviewItems(p),
            isBossReward: p.isBossReward,
            parentType: p.parentType,
            parentId: p.parentId,
            amount: p.amount,
            count: p.count,
            spell: p.spell,
            nameKey: (p as any).nameKey,
            chestVariant: (p as any).chestVariant,
            perk: (p as any).perk,
            titleKey: (p as any).titleKey,
            orbIndex: (p as any).orbIndex,
            flag: (p as any).flag,
            segCode: (p as any).segCode,
            locked: (p as any).locked,
            pillarIndex: (p as any).pillarIndex,
            theme: (p as any).theme,
            reqSpec: pillarReqSpec(p as any),
            wiki: (p as any).wiki,
          };
        });

        this.searchResults.setResults(displayResults as any);
      } else {
        this.searchResults.setResults([]);
      }
      return;
    }

    if (isDynamic && this.indexingState === "indexing") {
      this.searchResults.setIndexingPlaceholder();
      return;
    }

    if (isDynamic) {
      // Dynamic map: search dynamic POIs via FlexSearch index
      const CHUNK_SIZE = 512;

      let matched: DynamicPOI[] = [];

      // "a | b | c" runs one search per term and unions the results (FlexSearch
      // has no OR inside a single query string — tokens are ANDed). Used by the
      // pillar transformation links; also works when typed by hand.
      const orTerms = searchText.includes("|")
        ? searchText.split("|").map((s) => s.trim()).filter(Boolean)
        : [searchText];

      let slots: Uint32Array | undefined;
      if (this.worldSearch) {
        slots = this.worldSearch.search(orTerms);
        if (!slots) { this.searchResults.setIndexingPlaceholder("query"); return; }
        matched = this.dynamicPOIs;
      } else if (this.dynamicIndex) {
        // Query the FlexSearch index for matching POI ids with a high limit (default is 100)
        const ids = new Set<string>();
        for (const term of orTerms) {
          const found = this.dynamicIndex.search(term, 10000).flatMap((v: any) => v.result);
          for (const id of found) ids.add(id);
        }
        matched = [...ids].map((id) => this.dynamicPOIMap.get(id)).filter(Boolean) as DynamicPOI[];
      } else {
        // Fallback: brute-force filter if index not built yet
        const termsLower = orTerms.map((t) => t.toLowerCase());
        matched = this.dynamicPOIs.filter((p) =>
          termsLower.some(
            (searchLower) =>
              (p.name ?? p.type ?? "").toLowerCase().includes(searchLower) ||
              (p.item ?? "").toLowerCase().includes(searchLower) ||
              BOSS_ALIASES.get(p.type)?.some(alias => alias.toLowerCase().includes(searchLower)) ||
              p.type.toLowerCase().includes(searchLower),
          ),
        );
      }

      matched = selectPOIs(matched, slots, playerX, playerY, this.activeFilters, 50);

      // Convert to UnifiedSearchResult shape (overlayType: 'poi')
      const dynamicResults: UnifiedSearchResult[] = matched.map((p) => {
        const chunksAway =
          playerX !== null && playerY !== null
            ? Math.round(Math.sqrt((p.worldX - playerX) ** 2 + (p.worldY - playerY) ** 2) / CHUNK_SIZE)
            : null;
        const entityName = p.type === "entity" ? String((p as any).entity).toLowerCase() : "";
        let finalName = p.name ?? p.type;
        if (entityName && CREATURE_DATA[entityName]?.name) {
          finalName = CREATURE_DATA[entityName].name;
        }

        return {
          id: p.id,
          overlayType: "poi" as const,
          name: finalName,
          displayName: finalName,
          x: p.worldX,
          y: p.worldY,
          maps: [this.currentMap],
          chunksAway,
          isDynamic: true,
          type: p.type,
          sprite: p.sprite,
          wandName: p.name,
          isTaikasauva: (p as any).isTaikasauva === true,
          cards: p.cards,
          alwaysCasts: p.always_casts,
          item: p.item,
          material: p.material,
          enemy: p.enemy,
          entity: p.entity,
          items: getPoiPreviewItems(p),
          isBossReward: p.isBossReward,
          parentType: p.parentType,
          parentId: p.parentId,
          amount: p.amount,
          count: p.count,
          spell: p.spell,
          nameKey: (p as any).nameKey,
          chestVariant: (p as any).chestVariant,
          perk: (p as any).perk,
          orbIndex: (p as any).orbIndex,
          flag: (p as any).flag,
          segCode: (p as any).segCode,
          locked: (p as any).locked,
          pillarIndex: (p as any).pillarIndex,
          theme: (p as any).theme,
          reqSpec: pillarReqSpec(p as any),
          wiki: (p as any).wiki,
        } as any;
      });

      const combinedResults: any[] = [...dynamicResults];

      if (combinedResults.length === 0) {
        // Offer the handoff only after this seed's index is ready. Check again
        // on activation so a replaced map/query cannot leave a stale link.
        const getUrl = () => this.indexingState === 'ready'
          && isDynamicMap(this.currentMap) && this.searchInput.value === searchText
          ? this.getTelescopeSearchUrl?.(searchText) : undefined;
        const url = searchText.trim() ? getUrl() : undefined;
        this.searchResults.setNoResults(url ? {
          text: pillarNote?.text ?? '', telescopeUrl: url, getUrl,
          linkText: i18next.t('search.searchTelescope', 'Search in Telescope'),
        } : pillarNote);
      } else {
        // Structure searches (Buried Eye / Meditation Cube) attach an info
        // banner to their exact query while it stays in the bar.
        const notice =
          this.activeResultNotice && this.activeResultNotice.forQuery === searchText
            ? this.activeResultNotice.text
            : undefined;
        this.searchResults.setResults(combinedResults, notice);
      }
      return;
    }

    // Static map path
    // Search for map overlays (these will be translated by the overlay search function)
    const mapResults = searchOverlays(this.currentMap, searchText, this.activeFilters);

    // Combine results, prioritizing map results first
    const combinedResults: any[] = [...mapResults];

    if (this.activeFilters.has("s") || this.activeFilters.size === 0) {
      // Search for spells with translation support
      const spellResults = spells
        .filter((spell) => {
          const translatedName = gameTranslator.translateSpell(spell.name);
          const originalName = spell.name.toLowerCase();
          const translatedNameLower = translatedName.toLowerCase();
          const searchLower = searchText.toLowerCase();

          return (
            originalName.includes(searchLower) ||
            translatedNameLower.includes(searchLower) ||
            spell.id.toLowerCase().includes(searchLower)
          );
        })
        .map((spell) => {
          const translatedName = gameTranslator.translateSpell(spell.name);
          const currentLang = i18next.language;

          // Create display text with English fallback for non-English languages
          let spellDisplayName = translatedName;
          if (currentLang !== "en" && translatedName !== spell.name) {
            spellDisplayName = `${translatedName} (${spell.name})`;
          }

          return {
            type: "spell" as const,
            spell,
            displayName: translatedName,
            displayText: `${i18next.t("spell_prefix", "Spell")}: ${spellDisplayName} (${i18next.t("tiers_prefix", "Tiers")}: ${Object.keys(spell.spawnProbabilities).join(", ")})`,
          };
        });

      combinedResults.push(...spellResults);
    }

    if (combinedResults.length === 0) {
      this.searchResults.setNoResults();
    } else {
      this.searchResults.setResults(combinedResults);
    }
  }

  static create({ currentMap, form, initialFilters, getTelescopeSearchUrl }: UnifiedSearchCreateOptions) {
    // Use the existing search input from HTML instead of creating a new one
    const searchInput = document.getElementById("unified-search-input") as HTMLInputElement;
    if (!searchInput) {
      throw new Error("Search input element not found. Make sure #unified-search-input exists in the HTML.");
    }

    // Create an absolutely-positioned overlay container for search results
    let searchResultsOverlay = document.getElementById("unifiedSearchResultsOverlay");
    if (!searchResultsOverlay) {
      searchResultsOverlay = document.createElement("div");
      searchResultsOverlay.id = "unifiedSearchResultsOverlay";
      document.body.appendChild(searchResultsOverlay);
    } else {
      searchResultsOverlay.replaceChildren();
    }
    // Type assertion to satisfy linter
    const overlayDiv = searchResultsOverlay as HTMLDivElement;
    const drawer = searchInput.closest<HTMLDialogElement>('dialog.drawer');
    // A modal dialog makes the rest of the document inert. Keep the panel
    // in the same top layer as its input, outside the scrolling drawer body.
    // The open drawer has no transform, so fixed coordinates are viewport
    // relative just like the input's bounding rectangle.
    function attachPanel() {
      const host = drawer?.open ? drawer : document.body;
      if (overlayDiv.parentElement !== host) host.appendChild(overlayDiv);
      overlayDiv.style.position = drawer?.open ? 'fixed' : '';
      if (!drawer?.open) {
        overlayDiv.style.maxHeight = '';
        overlayDiv.style.overflowY = '';
      }
    }
    attachPanel();

    const filterBox = document.createElement("div");
    filterBox.id = "unifiedSearchFilterBox";

    const dynamic = isDynamicMap(currentMap);
    const filters = searchFilterIcons(dynamic);

    const FILTER_LABELS: Record<string, string> = {
      w: i18next.t("filterLabels.wands", "Wands"),
      s: i18next.t("filterLabels.spells", "Spells"),
      i: i18next.t("filterLabels.items", "Items"),
      c: i18next.t("filterLabels.chests", "Chests"),
      hm: i18next.t("filterLabels.holyMountains", "Holy Mountains"),
      p: i18next.t("filterLabels.potions", "Potions & Flasks"),
      h: i18next.t("filterLabels.hearts", "Hearts & Heals"),
      pk: i18next.t("filterLabels.perks", "Perks"),
      b: i18next.t("filterLabels.bosses", "Bosses"),
      e: i18next.t("filterLabels.creatures", "Enemies"),
      st: i18next.t("filterLabels.structures", "Structures"),
      or: i18next.t("filterLabels.orbs", "Orbs"),
      pi: i18next.t("filterLabels.pillars", "Achievement Pillars"),
      sa: i18next.t("filterLabels.spatialAwareness", "Spatial Awareness"),
      msg: i18next.t("filterLabels.hiddenMessages", "Hidden Messages"),
    };

    const FILTER_DESCRIPTIONS: Record<string, string> = {
      w: i18next.t("searchFilters.wands", "Filter results to show only wands"),
      s: i18next.t("searchFilters.spells", "Filter results to show only spells"),
      i: i18next.t("searchFilters.items", "Filter results to show only items"),
      c: i18next.t("searchFilters.chests", "Filter results to show only chests"),
      hm: i18next.t("searchFilters.holyMountains", "Filter results to show only Holy Mountain shops"),
      p: i18next.t("searchFilters.potions", "Filter results to show only potions"),
      h: i18next.t("searchFilters.hearts", "Filter results to show only hearts"),
      pk: i18next.t("searchFilters.perks", "Filter results to show only perks"),
      b: i18next.t("searchFilters.bosses", "Filter results to show only bosses"),
      e: i18next.t("searchFilters.creatures", "Filter results to show only creatures"),
      st: i18next.t("searchFilters.structures", "Filter results to show only structures"),
      or: i18next.t("searchFilters.orbs", "Filter results to show only orbs"),
      pi: i18next.t("searchFilters.pillars", "Filter results to show only Achievement Pillar segments"),
      sa: i18next.t("searchFilters.spatialAwareness", "Filter results to show only spatial awareness points"),
      msg: i18next.t("searchFilters.hiddenMessages", "Filter results to show only hidden messages"),
    };

    for (const filter of filters) {
      const filterLabel = document.createElement("label");
      filterLabel.tabIndex = 0;
      const labelText = FILTER_LABELS[filter.type] || filter.type;
      // Use Bootstrap popover instead of plain title
      filterLabel.dataset.noitamapPopover = '';
      filterLabel.dataset.bsPlacement = "bottom";
      filterLabel.dataset.bsTrigger = "hover";
      filterLabel.dataset.bsHtml = "true";
      filterLabel.dataset.bsTitle = labelText;
      filterLabel.dataset.bsContent = FILTER_DESCRIPTIONS[filter.type] || labelText;
      filterLabel.dataset.filterType = filter.type;
      const filterCheckbox = document.createElement("input");
      filterCheckbox.type = "checkbox";
      filterCheckbox.value = filter.type;
      filterCheckbox.dataset.filter = "true";
      filterLabel.appendChild(filterCheckbox);
      const filterIcon = document.createElement("img");
      filterIcon.src = startupIcon(filter.iconSrc);
      filterIcon.alt = "";
      filterIcon.classList.add("pixelated-image");
      if (filter.type === "w") filterIcon.classList.add("filter-wand");
      filterIcon.draggable = false;
      filterLabel.appendChild(filterIcon);
      filterBox.appendChild(filterLabel);
    }

    if (dynamic) appendAlchemyStubs(filterBox);
    // Note: `this` in this static factory is the class itself, not an instance.
    // The stub is appended without a search-ref here; the instance's constructor
    // calls rebuildFilters(), which re-creates the stub with `this` bound.
    if (dynamic) appendHighValueStub(filterBox);

    overlayDiv.appendChild(filterBox);

    // Initialize Bootstrap popovers on all filter labels
    // @ts-ignore
    filterBox.querySelectorAll('[data-noitamap-popover]').forEach((el: HTMLElement) => new bootstrap.Popover(el));

    const searchResultsUL = document.createElement("ul");
    searchResultsUL.id = "unifiedSearchResults";
    overlayDiv.appendChild(searchResultsUL);

    // Target width for the overlay — wide enough to keep every filter
    // (including AP/LC) on one line. Clamped to avoid overflowing the
    // viewport on narrow screens.

    // Position overlay below the input. Width is locked to the natural
    // (un-wrapped) width of the filter row + a small padding so all filters
    // stay on one line and the panel never resizes when results change.
    function positionOverlay() {
      attachPanel();
      const rect = searchInput.getBoundingClientRect();
      const filterBox = document.getElementById("unifiedSearchFilterBox");
      const mobile = !!drawer?.open;
      overlayDiv.style.left = `${rect.left + (mobile ? 0 : window.scrollX)}px`;
      overlayDiv.style.top = `${rect.bottom + (mobile ? 0 : window.scrollY)}px`;
      if (mobile) {
        const viewport = window.visualViewport;
        const bottom = viewport ? viewport.height + viewport.offsetTop : window.innerHeight;
        overlayDiv.style.maxHeight = Math.max(0, bottom - rect.bottom - 8) + 'px';
        overlayDiv.style.overflowY = 'auto';
      }
      let desired = rect.width;
      if (filterBox && filterBox.children.length > 0) {
        // Compute the natural width arithmetically from the filter box's
        // fixed-size children. Measuring via scrollWidth fails when the
        // overlay is display:none (focus → positionOverlay → display=block)
        // and over-reports when the results UL has wide content.
        const cs = getComputedStyle(filterBox);
        const gap = parseFloat(cs.columnGap) || parseFloat(cs.gap) || 0;
        const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
        const borderX = (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.borderRightWidth) || 0);
        let buttonsTotal = 0;
        let n = 0;
        for (const child of Array.from(filterBox.children)) {
          if (!(child instanceof HTMLElement)) continue;
          if (getComputedStyle(child).display === "none") continue;
          const ccs = getComputedStyle(child);
          const w = parseFloat(ccs.width) || child.offsetWidth || 32;
          const ml = parseFloat(ccs.marginLeft) || 0;
          const mr = parseFloat(ccs.marginRight) || 0;
          buttonsTotal += w + ml + mr;
          n++;
        }
        const natural = buttonsTotal + Math.max(0, n - 1) * gap + padX + borderX;
        // +4px safety margin so subpixel rounding doesn't wrap the last button.
        desired = Math.max(rect.width, Math.ceil(natural) + 4);
      }
      const cap = Math.max(0, window.innerWidth - rect.left - 8);
      const fixed = Math.min(desired, cap);
      overlayDiv.style.width = `${fixed}px`;
      overlayDiv.style.minWidth = `${fixed}px`;
      overlayDiv.style.maxWidth = `${fixed}px`;
    }

    let isOverlayVisible = false;
    const dismiss = () => {
      overlayDiv.style.display = "none";
      isOverlayVisible = false;
      searchInput.blur();
    };

    // The search help popover overlaps the results and their final action.
    // Once search is open, the results panel takes priority over hover help.
    searchInput.addEventListener('show.bs.popover', (event) => {
      if (isOverlayVisible) event.preventDefault();
    });
    searchInput.addEventListener("focus", () => {
      positionOverlay();
      overlayDiv.style.display = "block";
      isOverlayVisible = true;
      // @ts-ignore — Bootstrap is loaded by the page.
      bootstrap.Popover.getInstance(searchInput)?.hide();
      searchResults.resetScroll();
    });

    drawer?.addEventListener('shown.bs.drawer', () => {
      if (isOverlayVisible) positionOverlay();
      else attachPanel();
    });
    drawer?.addEventListener('close', () => {
      if (drawer.open) return;
      dismiss();
      attachPanel();
    });

    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") dismiss();
    });

    const hideOverlay = () => {
      setTimeout(() => {
        if (!overlayDiv.matches(":focus-within") && document.activeElement !== searchInput) {
          overlayDiv.style.display = "none";
          isOverlayVisible = false;
        }
      }, 200);
    };

    searchInput.addEventListener("blur", hideOverlay);
    overlayDiv.addEventListener("blur", hideOverlay);

    // Close overlay when clicking outside
    // Use capture phase to intercept pointerdown before OpenSeadragon stops propagation
    document.addEventListener(
      "pointerdown",
      (e) => {
        if (isOverlayVisible && !overlayDiv.contains(e.target as Node) && e.target !== searchInput) {
          dismiss();
        }
      },
      true,
    );

    i18next.on("languageChanged", dismiss);
    const reposition = () => {
      if (isOverlayVisible) positionOverlay();
    };
    window.addEventListener("resize", reposition);
    window.visualViewport?.addEventListener("resize", reposition);
    window.visualViewport?.addEventListener("scroll", reposition);
    window.addEventListener(
      "scroll",
      (event) => {
        if (event.target instanceof Node && overlayDiv.contains(event.target)) return;
        reposition();
      },
      true,
    );

    const searchResults = new UnifiedSearchResults(searchResultsUL);
    searchResults.on("selected", () => {
      isOverlayVisible = false;
      if (drawer?.open) void bootstrap.Drawer.getOrCreateInstance(drawer).hide();
    });

    // Show overlay when results are updated
    const origSetResults = searchResults.setResults.bind(searchResults);
    searchResults.setResults = (...args) => {
      origSetResults(...args);
      if (args[0].length > 0 && (document.activeElement === searchInput || (instance as any).explicitShowRequested)) {
        positionOverlay();
        overlayDiv.style.display = "block";
        isOverlayVisible = true;
        (instance as any).explicitShowRequested = false; // consume it
      }
    };

    // Show overlay for "Nothing found" state too
    const origSetNoResults = searchResults.setNoResults.bind(searchResults);
    searchResults.setNoResults = (...args) => {
      origSetNoResults(...args);
      if (document.activeElement === searchInput || (instance as any).explicitShowRequested) {
        positionOverlay();
        overlayDiv.style.display = "block";
        isOverlayVisible = true;
        (instance as any).explicitShowRequested = false;
      }
    };

    const instance = new UnifiedSearch({
      currentMap,
      form,
      searchInput,
      searchResults,
      initialFilters,
      getTelescopeSearchUrl,
    });

    instance.panelVisible = () => isOverlayVisible || document.activeElement === searchInput || !!(instance as any).explicitShowRequested;
    searchInput.addEventListener("focus", () => {
      if (!searchInput.value) instance.updateSearchResults();
    });

    const shortcutLabel = () => String(i18next.t('search.shortcutHint', 'Focus search: /, Ctrl+/ or ⌘+/'));
    const shortcut = installSearchShortcut(searchInput, shortcutLabel());
    const refreshShortcut = () => {
      shortcut.updateHint(shortcutLabel());
      searchInput.setAttribute('aria-label', String(i18next.t('search.popoverTitle', 'Search')));
    };
    refreshShortcut();
    i18next.on('languageChanged', refreshShortcut);

    // allow programmatically opening the overlay without focusing
    (instance as any).showOverlay = () => {
      (instance as any).explicitShowRequested = true;
      if (searchInput.value.length > 0) {
        instance.triggerSearch(searchInput.value);
      }
    };
    instance.bindFilterEvents();
    return instance;
  }
}

function searchFilterIcons(dynamic: boolean) {
  return dynamic
    ? [
        { type: "w", iconSrc: filterIcons.w },
        { type: "s", iconSrc: filterIcons.s },
        { type: "i", iconSrc: filterIcons.i },
        { type: "c", iconSrc: filterIcons.c },
        { type: "hm", iconSrc: "assets/icons/spatial_awareness/spatial_awareness_holy_mountain.png" },
        { type: "p", iconSrc: filterIcons.p },
        { type: "h", iconSrc: filterIcons.h },
        { type: "pk", iconSrc: filterIcons.pk },
        { type: "b", iconSrc: "assets/icons/overlay-toggles/icon-bosses.webp" },
        { type: "e", iconSrc: filterIcons.e },
        { type: "or", iconSrc: "assets/icons/overlay-toggles/icon-orbs.webp" },
        { type: "pi", iconSrc: filterIcons.pi },
      ]
    : [
        { type: "s", iconSrc: "assets/icons/spells/light_bullet.png" },
        { type: "st", iconSrc: "assets/icons/overlay-toggles/icon-structures.svg" },
        { type: "b", iconSrc: "assets/icons/overlay-toggles/icon-bosses.webp" },
        { type: "i", iconSrc: "assets/icons/overlay-toggles/icon-items.webp" },
        { type: "or", iconSrc: "assets/icons/overlay-toggles/icon-orbs.webp" },
        { type: "sa", iconSrc: "assets/icons/overlay-toggles/icon-spatial-awareness.webp" },
        { type: "msg", iconSrc: "assets/icons/overlay-toggles/icon-hidden-messages.webp" },
      ];
}
