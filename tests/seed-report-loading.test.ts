// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ initial: false, updateURL: vi.fn() }));
vi.mock("../src/i18n", () => ({ default: { t: (key: string, fallback: any) => typeof fallback === "string" ? fallback : fallback?.defaultValue ?? key } }));
vi.mock("../src/data_sources/url", () => ({ parseURL: () => ({seedReportOpen: state.initial}), updateURLWithSeedReport: state.updateURL }));
vi.mock("../src/auth/auth-service", () => ({ authService: { ready: Promise.resolve({}) } }));
import { createSeedReportButton } from "../src/seed-report-button";
import { createSeedReportLoading } from "../src/seed-report-loading";
import { requestProSidebar } from "../src/pro-sidebar-intent";

let finish: (value: boolean) => void;
let load: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
let input: HTMLInputElement;
let setAvailable: (available: boolean) => void;
const click = (open: boolean) => { input.checked = open; input.dispatchEvent(new Event("change")); };
const installReport = () => {
  const panel = document.createElement("div"); panel.id = "seed-report-v3"; document.body.appendChild(panel);
  const toggle = vi.fn((open: boolean) => panel.classList.toggle("open", open));
  (window as any).__noitamap.handleSeedReportToggle = toggle;
  return toggle;
};
beforeEach(() => {
  state.initial = false; state.updateURL.mockClear();
  history.replaceState(null, "", "/");
  requestProSidebar("report", false);
  document.body.innerHTML = '<div><div id="drawing-ui-wrapper"></div></div>';
  (window as any).__noitamap = {};
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => window.setTimeout(() => callback(performance.now()), 0));
  load = vi.fn(() => {
    expect(document.getElementById("seed-report-loading")?.getAttribute("aria-busy")).toBe("true");
    return new Promise<boolean>((resolve) => { finish = resolve; });
  });
  setAvailable = createSeedReportButton(document.getElementById("drawing-ui-wrapper")!, {available: true, loadProBundle: load})!;
  input = document.getElementById("seedReportToggleBtn") as HTMLInputElement;
});
afterEach(() => {
  requestProSidebar("report", false);requestProSidebar("drawing", false);
  document.body.replaceChildren();delete (window as any).__noitamap;
  history.replaceState(null, "", "/");
  vi.useRealTimers();vi.restoreAllMocks();vi.unstubAllGlobals();
});

describe("immediate seed report loading feedback", () => {
  it("ignores report links on a static map without downloading the bundle", () => {
    document.getElementById("seed-report-ui-wrapper")!.remove();
    state.initial = true;
    createSeedReportButton(document.getElementById("drawing-ui-wrapper")!, {available: false, loadProBundle: load});
    expect(document.getElementById("seed-report-ui-wrapper")!.classList.contains("d-none")).toBe(true);
    expect(document.getElementById("seed-report-loading")).toBeNull();
    expect(state.updateURL).toHaveBeenCalledWith(false);
    expect(load).not.toHaveBeenCalled();
  });

  it("cancels a pending report when leaving a seed and restores the button on return", async () => {
    click(true);
    setAvailable(false);
    expect(input.disabled).toBe(true);
    expect(input.checked).toBe(false);
    expect(document.getElementById("seed-report-loading")).toBeNull();
    const toggle = installReport();
    finish(true);
    await Promise.resolve();
    expect(toggle).not.toHaveBeenCalledWith(true);
    setAvailable(true);
    input.click();
    expect(toggle).toHaveBeenCalledWith(true);
    setAvailable(false);
    expect(toggle).toHaveBeenLastCalledWith(false);
    expect(state.updateURL).toHaveBeenLastCalledWith(false);
  });

  it("shows feedback synchronously, before downloading, and hands off when ready", async () => {
    click(true);
    expect(document.getElementById("seed-report-loading")?.getAttribute("aria-busy")).toBe("true");
    expect(load).toHaveBeenCalledTimes(1);
    const toggle = installReport();finish(true);
    await vi.waitFor(() => expect(toggle).toHaveBeenCalledWith(true));
    expect(document.getElementById("seed-report-loading")).toBeNull();
    expect(input.checked).toBe(true);expect(input.hasAttribute("aria-busy")).toBe(false);
  });
  it("loads and hands off without waiting for map frames or timers", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    click(true);
    expect(load).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(document.getElementById("seed-report-loading")?.getAttribute("aria-busy")).toBe("true");
    const toggle = installReport();
    finish(true);
    await Promise.resolve();
    expect(toggle).toHaveBeenCalledExactlyOnceWith(true);
    expect(document.getElementById("seed-report-loading")).toBeNull();
    expect(input.checked).toBe(true);
  });
  it("close immediately cancels opening without waiting for the download", async () => {
    click(true);await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    (document.querySelector("#seed-report-loading .sr-loading-close") as HTMLButtonElement).click();
    expect(document.getElementById("seed-report-loading")).toBeNull();expect(input.checked).toBe(false);
    const toggle = installReport();finish(true);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(toggle).not.toHaveBeenCalledWith(true);expect(state.updateURL).toHaveBeenLastCalledWith(false);
  });
  it("removes feedback immediately when drawing is requested", async () => {
    click(true);await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    requestProSidebar("drawing", true);
    expect(document.getElementById("seed-report-loading")).toBeNull();expect(input.checked).toBe(false);
    const toggle=installReport();finish(true);await new Promise(resolve => setTimeout(resolve, 20));
    expect(toggle).not.toHaveBeenCalledWith(true);
  });
  it("shows a real failure state with retry instead of an endless skeleton", async () => {
    click(true);await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));finish(false);
    await vi.waitFor(() => expect(document.getElementById("seed-report-loading")?.getAttribute("aria-busy")).toBe("false"));
    expect((document.querySelector(".sr-loading-placeholders") as HTMLElement).hidden).toBe(true);
    expect((document.querySelector(".sr-loading-actions") as HTMLElement).hidden).toBe(false);
    expect(document.getElementById("seed-report-loading")?.textContent).toContain("couldn't be loaded");
    load.mockImplementationOnce(async () => { installReport(); return true; });
    (document.querySelector(".sr-loading-actions button") as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelector("#seed-report-v3.open")).not.toBeNull());
    expect(document.getElementById("seed-report-loading")).toBeNull();
  });
  it("does not flash a loading panel once the feature is available", () => {
    const toggle=installReport();click(true);
    expect(toggle).toHaveBeenCalledWith(true);expect(load).not.toHaveBeenCalled();
    expect(document.getElementById("seed-report-loading")).toBeNull();
  });
  it("updates slow-load text honestly, without an invented percentage", () => {
    vi.useFakeTimers();const panel=createSeedReportLoading(vi.fn(),vi.fn());
    vi.advanceTimersByTime(8000);
    expect(document.getElementById("seed-report-loading")?.textContent).toContain("Still loading");
    expect(document.getElementById("seed-report-loading")?.textContent).not.toMatch(/\d+%/);
    panel.remove();vi.useRealTimers();
  });

  it.each(["", "v1", "classic", "v2", "v3"])("hands off to the sole V3 panel for legacy preview value '%s' without a second transition", async preview => {
    history.replaceState(null, "", preview ? `/?reportPreview=${preview}` : "/");
    click(true);
    const loading = document.getElementById("seed-report-loading")!;
    expect(loading.hasAttribute("data-preview")).toBe(false);
    expect(getComputedStyle(loading).width).toBe("48vw");
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    const panel = document.createElement("section"); panel.id = "seed-report-v3";
    panel.style.transition = "transform 0.3s"; document.body.append(panel);
    const toggle = vi.fn((open: boolean) => {
      if (open) expect(panel.style.transition).toBe("none");
      panel.classList.toggle("open", open);
    });
    (window as any).__noitamap.handleSeedReportToggle = toggle;
    finish(true);
    await vi.waitFor(() => expect(toggle).toHaveBeenCalledExactlyOnceWith(true));
    expect(document.getElementById("seed-report-loading")).toBeNull();
    expect(panel.classList.contains("open")).toBe(true);
    await vi.waitFor(() => expect(panel.style.transition).toBe("transform 0.3s"));
  });

  it.each(["seed-report-sidebar", "seed-report-v2"])("hands off to a cached older bundle's %s panel during rollout", async id => {
    click(true);
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    const panel = document.createElement("section"); panel.id = id;
    panel.style.transition = "transform 0.3s"; document.body.append(panel);
    const toggle = vi.fn((open: boolean) => {
      if (open) expect(panel.style.transition).toBe("none");
      panel.classList.toggle("open", open);
    });
    (window as any).__noitamap.handleSeedReportToggle = toggle;
    finish(true);
    await vi.waitFor(() => expect(toggle).toHaveBeenCalledExactlyOnceWith(true));
    expect(document.getElementById("seed-report-loading")).toBeNull();
    await vi.waitFor(() => expect(panel.style.transition).toBe("transform 0.3s"));
  });
});
