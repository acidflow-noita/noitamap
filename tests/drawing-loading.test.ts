// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("../src/i18n", () => ({
  default: { t: (_key: string, fallback: string) => fallback },
}));
import { DrawingUI } from "../src/drawing/drawing-ui";
import { hideDrawingSkeleton } from "../src/drawing/drawing-skeleton";
import { requestProSidebar } from "../src/pro-sidebar-intent";
let ui: DrawingUI,
  input: HTMLInputElement,
  load: ReturnType<typeof vi.fn<() => Promise<boolean>>>,
  changed: ReturnType<typeof vi.fn<(event: Event) => void>>,
  finish: (value: boolean) => void;
beforeEach(() => {
  requestProSidebar("drawing", false);
  requestProSidebar("report", false);
  document.body.innerHTML = '<div id="auth-container"></div>';
  vi.stubGlobal("bootstrap", {
    Popover: class {
      static getInstance() {
        return null;
      }
    },
  });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    window.setTimeout(() => callback(performance.now()), 0),
  );
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  (window as any).__noitamap = {};
  const deferred = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  load = vi.fn(() => {
    expect(document.querySelector("#drawing-sidebar-skel.open")).not.toBeNull();
    return deferred;
  });
  ui = new DrawingUI(document.getElementById("auth-container")!, {
    onEnableDrawing: load,
  });
  input = document.getElementById("drawToggleBtn") as HTMLInputElement;
  changed = vi.fn();
  input.addEventListener("change", changed);
});
afterEach(() => {
  requestProSidebar("drawing", false);
  requestProSidebar("report", false);
  hideDrawingSkeleton(true);
  document.body.replaceChildren();
  delete (window as any).__noitamap;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
it("starts loading and replaces the skeleton even while map animation frames are stalled", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  input.click();
  expect(document.querySelector("#drawing-sidebar-skel.open")).not.toBeNull();
  expect(load).toHaveBeenCalledOnce();
  // Neither animation frames nor timers have run, and the real feature
  // is still pending. Only completing it may replace the loading shell.
  await Promise.resolve();
  expect(changed).not.toHaveBeenCalled();
  expect(document.querySelector("#drawing-sidebar-skel.open")).not.toBeNull();
  finish(true);
  await Promise.resolve();
  expect(changed).toHaveBeenCalledOnce();
  expect(input.checked).toBe(true);
  expect(document.getElementById("drawing-sidebar-skel")).toBeNull();
});
it("shows loading feedback before fetching, and supports cancel/reopen while the fetch is pending", async () => {
  input.click();
  expect(document.querySelector("#drawing-sidebar-skel.open")).not.toBeNull();
  expect(load).toHaveBeenCalledTimes(1);
  input.click();
  expect(document.getElementById("drawing-sidebar-skel")).toBeNull();
  input.click();
  expect(document.querySelector("#drawing-sidebar-skel.open")).not.toBeNull();
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  finish(true);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  expect(input.checked).toBe(true);
});
it("can request drawing again after switching to report during the download", async () => {
  input.click();
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
  requestProSidebar("report", true);
  expect(document.getElementById("drawing-sidebar-skel")).toBeNull();
  input.click();
  expect(document.querySelector("#drawing-sidebar-skel.open")).not.toBeNull();
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  finish(true);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
});
it("restored drawing URLs use the same cancellable feedback", async () => {
  ui.openFromURL();
  expect(document.querySelector("#drawing-sidebar-skel.open")).not.toBeNull();
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
  requestProSidebar("report", true);
  finish(true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(changed).not.toHaveBeenCalled();
  expect(input.checked).toBe(false);
  expect(document.getElementById("drawing-sidebar-skel")).toBeNull();
});
it("replaces the skeleton in one frame instead of sliding two sidebars over each other", async () => {
  const panel = document.createElement("div"); panel.id = "drawing-sidebar";
  panel.style.transition = "transform 0.3s";
  const toolbar = document.createElement("div"); toolbar.className = "drawing-toolbar";
  document.body.append(panel, toolbar);
  input.addEventListener("change", () => {
    expect(panel.style.transition).toBe("none");
    expect(toolbar.style.transition).toBe("none");
    panel.classList.add("open"); toolbar.classList.add("open");
  });
  input.click();
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
  finish(true);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
  expect(document.getElementById("drawing-sidebar-skel")).toBeNull();
  expect(document.getElementById("drawing-toolbar-skel")).toBeNull();
  expect(panel.classList.contains("open")).toBe(true);
  await vi.waitFor(() => expect(panel.style.transition).toBe("transform 0.3s"));
});

vi.mock('../src/bootstrap', () => ({
  get Popover() { return (globalThis as any).bootstrap?.Popover; },
  get Tooltip() { return (globalThis as any).bootstrap?.Tooltip; },
  get Toast() { return (globalThis as any).bootstrap?.Toast; },
  get Menu() { return (globalThis as any).bootstrap?.Menu; },
  get Drawer() { return (globalThis as any).bootstrap?.Drawer; },
}));
