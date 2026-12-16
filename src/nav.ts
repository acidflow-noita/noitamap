import { getAllMapDefinitions, MAP_MENU_GROUPS } from './data_sources/map_definitions';
import { assertElementById, formatDate } from './util';
import type { Badge, MapDefinition } from './data_sources/map_definitions';
import i18next from './i18n';
import * as bootstrap from './bootstrap';

export const NAV_LINK_IDENTIFIER = 'map-nav-link';

export const isNavLink = (el: HTMLElement) => el.classList.contains(NAV_LINK_IDENTIFIER);

const TRANSLATABLE_LABEL_KEYS = [
  'maps.mapDynamic',
  'maps.dynamicNewGamePlus',
  'maps.dynamicNightmare',
  'maps.regular',
  'maps.newGamePlus',
  'maps.nightmare',
];

export const getMapLabel = (def: MapDefinition): string => {
  const shouldTranslate = def.labelKey && TRANSLATABLE_LABEL_KEYS.includes(def.labelKey);
  return shouldTranslate
    ? i18next.t(def.labelKey || '', { defaultValue: def.label })
    : def.label;
};

/** Build the full badge list for a map def, including the synthetic date badge. */
const getMapBadges = (def: MapDefinition, iconOnly: boolean): { badges: Badge[]; isDynamic: boolean; dateBadgeIndex: number } => {
  const badges = [...def.badges];
  const isDynamic = def.showCurrentDate === true;
  const dateStr = isDynamic ? new Date().toISOString().slice(0, 10) : def.patchDate;
  badges.push({
    label: formatDate(dateStr, i18next.language),
    class: ['border', 'border-subtle', 'map-badge-date'],
    icon: iconOnly ? 'bi bi-calendar3' : undefined,
  });
  return { badges, isDynamic, dateBadgeIndex: badges.length - 1 };
};

/**
 * Create a single badge span with popover wiring.
 * @param iconOnly — when true, suppresses the visible text label and adds a
 *   compact class so the badge renders as a small icon/color dot. The popover
 *   still shows the full label on hover.
 */
const createBadgeSpan = (badge: Badge, isDynamic: boolean, iconOnly: boolean, isDateBadge: boolean): HTMLSpanElement => {
  const span = document.createElement('span');
  span.classList.add('badge');
  if (typeof badge.class === 'string') {
    span.classList.add(badge.class);
  } else {
    badge.class.forEach(c => span.classList.add(c));
  }
  if (iconOnly) span.classList.add('map-badge-icon-only');

  const translatedBadgeLabel = badge.labelKey
    ? i18next.t(badge.labelKey, { defaultValue: badge.label })
    : badge.label;

  span.dataset.noitamapPopover = '';
  span.dataset.bsPlacement = 'bottom';
  span.dataset.bsTrigger = 'hover';
  span.dataset.bsHtml = 'true';
  span.setAttribute('tabindex', '0');
  span.dataset.bsTitle = translatedBadgeLabel;

  if (isDateBadge) {
    span.dataset.bsContent = isDynamic
      ? i18next.t('badges.dynamicDateTooltip')
      : i18next.t('badges.patchDateTooltip');
  } else if (badge.labelKey) {
    const tooltipKey = `badges.${badge.labelKey}Tooltip`;
    span.dataset.bsContent = i18next.t(tooltipKey, { defaultValue: translatedBadgeLabel });
  } else {
    span.dataset.bsContent = translatedBadgeLabel;
  }

  if (badge.icon) {
    const icon = document.createElement('i');
    badge.icon.split(' ').forEach(c => icon.classList.add(c));
    span.appendChild(icon);
  }

  if (!iconOnly) {
    span.appendChild(document.createTextNode(` ${translatedBadgeLabel}`));
  }
  return span;
};

/** Append all badges for a map def to the given parent, optionally icon-only. */
export const renderMapBadges = (parent: HTMLElement, def: MapDefinition, iconOnly: boolean = false): void => {
  const { badges, isDynamic, dateBadgeIndex } = getMapBadges(def, iconOnly);
  badges.forEach((badge, i) => {
    parent.appendChild(createBadgeSpan(badge, isDynamic, iconOnly, i === dateBadgeIndex));
  });
};

/** Re-initialize bootstrap popovers on any .badge[data-noitamap-popover] under `root`. */
export const refreshBadgePopovers = (root: HTMLElement): void => {
  root.querySelectorAll('[data-noitamap-popover]').forEach(el => {
    const existing = bootstrap.Popover.getInstance(el);
    if (existing) existing.dispose();
    new bootstrap.Popover(el);
  });
};

/** Bootstrap retains registered elements until dispose; removing their DOM
 * alone leaks both the badge and its event handlers. */
const disposeBadgePopovers = (root: HTMLElement): void => {
  root.querySelectorAll('[data-noitamap-popover]').forEach(el => {
    bootstrap.Popover.getInstance(el)?.dispose();
  });
};

/** The selector changes with map metadata, translation or the daily date,
 * never with the viewport's coordinates. Keep existing badges otherwise. */
export const createMapSelectorRenderer = (root: HTMLElement) => {
  let previous = '';
  return (mapName: string) => {
    const def = getAllMapDefinitions().find(([key]) => key === mapName)?.[1];
    if (!def) return;
    const identity = JSON.stringify([def, i18next.language, getMapLabel(def),
      def.showCurrentDate ? new Date().toISOString().slice(0, 10) : null]);
    if (identity === previous) return;
    previous = identity;
    disposeBadgePopovers(root);
    root.removeAttribute('data-i18n');
    root.replaceChildren();
    root.classList.add('d-inline-flex', 'align-items-center', 'gap-1');
    const label = document.createElement('span'); label.className = 'me-3'; label.textContent = getMapLabel(def);
    root.append(label);
    renderMapBadges(root, def, true);
    refreshBadgePopovers(root);
  };
};

/** Refresh the synthetic date badge without making camera frames do UI work.
 * Visibility catches up when the browser suspended the midnight timer. */
export const refreshMapSelectorDate = (render: () => void): (() => void) => {
  const utcDay = () => new Date().toISOString().slice(0, 10);
  let renderedDay = utcDay();
  let timer: ReturnType<typeof setTimeout>;
  const schedule = () => {
    clearTimeout(timer);
    const now = Date.now();
    timer = setTimeout(refresh, (Math.floor(now / 86400000) + 1) * 86400000 - now);
  };
  const refresh = () => {
    const day = utcDay();
    if (day !== renderedDay) {
      renderedDay = day;
      render();
    }
    schedule();
  };
  const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
  document.addEventListener('visibilitychange', onVisible);
  schedule();
  return () => {
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisible);
  };
};

const fillMenuLink = (link: HTMLAnchorElement, def: MapDefinition): void => {
  const label = document.createElement('span');
  label.textContent = getMapLabel(def);
  const badges = document.createElement('span');
  badges.className = 'd-inline-flex align-items-center gap-1';
  renderMapBadges(badges, def, false);
  link.replaceChildren(label, badges);
};

const buildMenuLink = (mapName: string, def: MapDefinition): HTMLAnchorElement => {
  const a = document.createElement('a');
  a.classList.add(NAV_LINK_IDENTIFIER, 'menu-item', 'flex-wrap', 'column-gap-3', 'row-gap-1');
  a.href = '#';
  a.dataset.mapKey = mapName;
  fillMenuLink(a, def);
  return a;
};

export const createMapLinks = (selectedMap?: string): HTMLDivElement => {
  const navLinks = assertElementById('navLinksList', HTMLDivElement);
  disposeBadgePopovers(navLinks);
  navLinks.replaceChildren();

  const definitions = getAllMapDefinitions();
  for (const group of MAP_MENU_GROUPS) {
    const entries = definitions.filter(([, def]) => def.menuGroup === group);
    if (!entries.length) continue;

    if (navLinks.childElementCount) {
      const divider = document.createElement('hr');
      divider.className = 'menu-divider';
      navLinks.append(divider);
    }
    const heading = document.createElement('h2');
    heading.className = 'menu-header';
    heading.dataset.i18n = `maps.groups.${group}`;
    heading.textContent = i18next.t(heading.dataset.i18n);
    navLinks.append(heading);
    // Bootstrap's arrow-key navigation looks for direct children of the menu.
    for (const [key, def] of entries) {
      const link = buildMenuLink(key, def);
      if (key === selectedMap) {
        link.classList.add('active');
        link.setAttribute('aria-current', 'page');
      }
      navLinks.append(link);
    }
  }

  return navLinks;
};

/** Bootstrap emits show before calculating the menu geometry or moving
 * keyboard focus. The closed toolbar only needs the current map's badges. */
export function prepareMapMenu(toggle: HTMLButtonElement, selected: () => string) {
  const links = assertElementById('navLinksList', HTMLDivElement);
  const populate = () => refreshBadgePopovers(createMapLinks(selected()));
  if (toggle.getAttribute('aria-expanded') === 'true') populate();
  else toggle.addEventListener('show.bs.menu', populate, { once: true });
  return links;
}

// Function to update map link translations
export const updateMapLinkTranslations = (): void => {
  const navLinks = assertElementById('navLinksList', HTMLDivElement);
  if (!navLinks.querySelector('[data-map-key]')) return;
  for (const [mapName, def] of getAllMapDefinitions()) {
    const link = navLinks.querySelector(`[data-map-key="${mapName}"]`) as HTMLAnchorElement | null;
    if (!link) continue;
    disposeBadgePopovers(link);
    fillMenuLink(link, def);
  }
  refreshBadgePopovers(navLinks);
};

// Utility to get short map name for selection
export const getShortMapName = (def: MapDefinition) => {
  return def.label;
};
