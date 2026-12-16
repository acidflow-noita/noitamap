import * as bootstrap from "./bootstrap";
import i18next from './i18n';
import { updateMapLinkTranslations } from './nav';
import { refreshOverlayTranslations } from './data_sources/overlays';
import { refreshSearchTranslations } from './main';

let pendingRefresh: ReturnType<typeof setTimeout> | undefined;

export function updateTranslations() {
  // Programmatic popovers retain their configuration and translate themselves.
  // Keep their live panels too: removing only the DOM leaves Bootstrap holding
  // a detached tip which it still considers open.
  const ownedTips = new Set<string>();
  document.querySelectorAll('[data-popover-owner][aria-describedby]').forEach(trigger => {
    trigger.getAttribute('aria-describedby')?.split(/\s+/).forEach(id => ownedTips.add(id));
  });
  // Nuke any rendered popover/tooltip elements before re-creating their
  // instances. Dispose() is supposed to clean these up, but if a popover was
  // visible when we re-create the instance (common during a language switch
  // while hovering the perf button), the rendered element can be left
  // orphaned in the DOM and never dismissed.
  document.querySelectorAll('.popover, .tooltip').forEach((el) => {
    if (!ownedTips.has(el.id)) el.remove();
  });

  const elementsWithDataI18n = document.querySelectorAll('[data-i18n]');
  elementsWithDataI18n.forEach(element => {
    const key = element.getAttribute('data-i18n');
    if (key) {
      element.textContent = i18next.t(key);
    }
  });

  const elementsWithDataI18nTitle = document.querySelectorAll('[data-i18n-title]');
  elementsWithDataI18nTitle.forEach(element => {
    const key = element.getAttribute('data-i18n-title');
    if (key) {
      const translatedTitle = i18next.t(key);
      element.setAttribute('title', translatedTitle);
      element.setAttribute('data-bs-title', translatedTitle);
      element.setAttribute('data-bs-original-title', translatedTitle);
    }
  });

  const elementsWithDataI18nContent = document.querySelectorAll('[data-i18n-content]');
  elementsWithDataI18nContent.forEach(element => {
    const key = element.getAttribute('data-i18n-content');
    if (key) {
      // Optional companion attribute: when present, its value is a translation
      // key whose translated text is interpolated as {{feature}} into the
      // content string (used by the "<X> is unavailable for daily seeds" popovers).
      const featureKey = element.getAttribute('data-i18n-content-feature');
      const opts = featureKey ? { feature: i18next.t(featureKey) } : undefined;
      const translatedContent = i18next.t(key, opts as any) as string;
      element.setAttribute('data-bs-content', translatedContent);
    }
  });

  const elementsWithDataI18nPlaceholder = document.querySelectorAll('[data-i18n-placeholder]');
  elementsWithDataI18nPlaceholder.forEach(element => {
    const key = element.getAttribute('data-i18n-placeholder');
    if (key && element instanceof HTMLInputElement) {
      element.placeholder = i18next.t(key);
    }
  });

  const popoverTriggerList = document.querySelectorAll('[data-noitamap-popover]');
  popoverTriggerList.forEach(popoverTriggerEl => {
    // The owner (for example dynamic-seed or seed-report) handles refresh and
    // disposal. Reconstructing here would discard its JS-only HTML/content.
    if (popoverTriggerEl.hasAttribute('data-popover-owner')) return;
    // @ts-ignore
    const existingPopover = bootstrap.Popover.getInstance(popoverTriggerEl);
    if (existingPopover) {
      existingPopover.dispose();
    }
    // @ts-ignore
    new bootstrap.Popover(popoverTriggerEl);
  });



  const tooltipTriggerList = document.querySelectorAll('[data-bs-toggle="tooltip"]');
  tooltipTriggerList.forEach(tooltipTriggerEl => {
    // @ts-ignore
    const existingTooltip = bootstrap.Tooltip.getInstance(tooltipTriggerEl);
    if (existingTooltip) {
      existingTooltip.dispose();
    }
    // @ts-ignore
    new bootstrap.Tooltip(tooltipTriggerEl);
  });

  // The initial fallback and the selected language can resolve in the
  // same turn. Rebuild dependent controls once for the latest language.
  clearTimeout(pendingRefresh);
  pendingRefresh = setTimeout(() => {
    pendingRefresh = undefined;
    // Update map link translations
    updateMapLinkTranslations();

    // Update overlay popup translations
    refreshOverlayTranslations();

    // Update search results translations
    refreshSearchTranslations();
  }, 50);
}
