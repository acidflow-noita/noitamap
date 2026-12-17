import * as bootstrap from "./bootstrap";
import { requestProSidebar, onProSidebarIntent } from "./pro-sidebar-intent";
import { createSeedReportLoading } from "./seed-report-loading";
import { dismissLoadingPopover } from "./pro-loading-feedback";
/**
 * Seed Report toggle button.
 *
 * Lives in the main bundle so it's visible to everyone (auto-loads the pro
 * bundle on first click). The actual sidebar lives in noitamap-pro.
 *
 * Persists open state in the URL via `?sr=1` (handled in data_sources/url).
 */

import i18next from "./i18n";
import { parseURL, updateURLWithSeedReport } from "./data_sources/url";
import { authService } from "./auth/auth-service";

const BTN_ID = "seedReportToggleBtn";

export interface SeedReportButtonOptions {
  available: boolean;
  /** Load (or no-op) the Pro bundle. */
  loadProBundle: () => Promise<boolean>;
}

export function createSeedReportButton(
  anchor: HTMLElement,
  opts: SeedReportButtonOptions,
): ((available: boolean) => void) | undefined {
  if (document.getElementById(BTN_ID)) return;

  const wrap = document.createElement("div");
  wrap.className = "btn-group me-3";
  wrap.id = "seed-report-ui-wrapper";
  wrap.innerHTML = `
        <label class="btn-check icon-button btn btn-sm btn-outline theme-secondary text-nowrap pro-accent animation-pop" for="${BTN_ID}"
      data-noitamap-popover data-bs-placement="bottom" data-bs-trigger="hover focus"
      data-i18n-title="seedReport.toggle.title"
      data-bs-title="${i18next.t("seedReport.toggle.title", "Seed report")}"
      data-i18n-content="seedReport.toggle.content"
      data-bs-content="${i18next.t("seedReport.toggle.content", "Per-PW, per-biome stats for the current seed.")}">
      <input type="checkbox" id="${BTN_ID}" autocomplete="off">
      <i class="bi bi-bar-chart-line"></i>
    </label>
  `;
  anchor.parentNode?.insertBefore(wrap, anchor);

  const label = wrap.querySelector("label");
  if (label && bootstrap?.Popover) {
    try {
      new bootstrap.Popover(label);
    } catch {
      /* noop */
    }
  }

  const inputElement = wrap.querySelector(
    `#${BTN_ID}`,
  ) as HTMLInputElement | null;
  if (!inputElement) return;
  const input = inputElement;

  let requested = false;
  let pending: ReturnType<typeof createSeedReportLoading> | undefined;
  const removePending = () => {
    pending?.remove();
    pending = undefined;
    input.removeAttribute("aria-busy");
  };
  const showPending = () => {
    if (!pending)
      pending = createSeedReportLoading(
        () => {
          input.checked = false;
          void ensureProAndDispatch(false);
        },
        () => {
          input.checked = true;
          void ensureProAndDispatch(true);
        },
      );
    else pending.loading();
    input.setAttribute("aria-busy", "true");
    return pending;
  };
  // Changing sidebar during a download removes its shell immediately, not
  // only once the abandoned download eventually settles.
  onProSidebarIntent((sidebar) => {
    if (sidebar === "report" || !requested) return;
    requested = false;
    input.checked = false;
    removePending();
    updateURLWithSeedReport(false);
    (window as any).__noitamap?.handleSeedReportToggle?.(false);
  });

  async function ensureProAndDispatch(
    open: boolean,
    current?: () => boolean,
  ): Promise<boolean> {
    if (open && input.disabled) {
      input.checked = false;
      return false;
    }
    requested = open;
    const stillWanted = current ?? requestProSidebar("report", open);
    updateURLWithSeedReport(open);
    if (open) dismissLoadingPopover(label);
    const hooks = (window as any).__noitamap;
    if (!open) {
      removePending();
      hooks?.handleSeedReportToggle?.(false);
      return true;
    }
    const needsLoad = typeof hooks?.handleSeedReportToggle !== "function";
    const feedback = needsLoad ? showPending() : pending;
    try {
      if (needsLoad) {
        // Loading feedback is mounted; only actual feature readiness should
        // gate the handoff, not animation frames from a busy map.
        if (!(await opts.loadProBundle())) {
          if (stillWanted()) {
            feedback?.error();
            input.removeAttribute("aria-busy");
          }
          return false;
        }
      }
      if (!stillWanted()) return false;
      const readyHooks = (window as any).__noitamap;
      if (typeof readyHooks?.handleSeedReportToggle !== "function") {
        feedback?.error();
        input.removeAttribute("aria-busy");
        return false;
      }
      // The shell is already on-screen. Replace it in place instead of
      // removing it and waiting through another slide-in animation.
      // Older cached Pro bundles can still install their previous panel during
      // rollout; the current bundle always installs V3, regardless of the URL.
      const realPanel = document.getElementById("seed-report-v3")
        ?? document.getElementById("seed-report-sidebar")
        ?? document.getElementById("seed-report-v2");
      const previousTransition = realPanel?.style.transition ?? "";
      if (feedback && realPanel) realPanel.style.transition = "none";
      readyHooks.handleSeedReportToggle(true);
      if (feedback && realPanel) {
        realPanel.getBoundingClientRect();
        requestAnimationFrame(() => {
          realPanel.style.transition = previousTransition;
        });
      }
      removePending();
      input.checked = true;
      return true;
    } catch (error) {
      console.error("[SeedReport] Failed to open report:", error);
      if (stillWanted()) {
        (feedback ?? showPending()).error();
        input.removeAttribute("aria-busy");
      }
      return false;
    }
  }

  // No CTA modal here: opening the seed report loads its sidebar, which renders
  // its own inline locked-view (sign-in buttons + skeleton) for non-subscribers.
  // A modal on top would double-nag. Just let the toggle proceed.
  input.addEventListener("change", () => {
    void ensureProAndDispatch(input.checked);
  });

  const setAvailable = (available: boolean) => {
    wrap.classList.toggle("d-none", !available);
    input.disabled = !available;
    if (!available && (requested || input.checked || pending)) {
      input.checked = false;
      void ensureProAndDispatch(false);
    }
  };
  setAvailable(opts.available);

  // A restored report gets the same immediate, closeable loading shell while
  // auth resolves. Its checkbox now represents the visible shell as well as
  // the loaded report; cancellation prevents any late open from winning.
  const initial = parseURL().seedReportOpen;
  if (initial && !opts.available) {
    updateURLWithSeedReport(false);
  } else if (initial) {
    requested = true;
    input.checked = true;
    const current = requestProSidebar("report", true);
    showPending();
    authService.ready.then(async () => {
      if (current()) await ensureProAndDispatch(true, current);
    });
  }
  return setAvailable;
}
