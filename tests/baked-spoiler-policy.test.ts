// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
beforeEach(() => {
  history.replaceState(null, '', '/');
  vi.resetModules();
});
afterEach(() => history.replaceState(null, '', '/'));
describe("baked seed spoiler preference", () => {
  it("keeps visible baked creatures searchable and clickable without forgetting the live preference", async () => {
    history.replaceState(null, '', '/?cr=0');
    const { isSkipCreatures, onSkipCreaturesChange } = await import("../src/skip-creatures");
    const changed = vi.fn();
    onSkipCreaturesChange(changed);
    expect(isSkipCreatures()).toBe(true);
    const change = (baked: boolean) => window.dispatchEvent(new CustomEvent("bakedSeedChange", { detail: { baked } }));
    change(true);
    change(true);
    expect(isSkipCreatures()).toBe(false);
    expect(location.search).toBe('?cr=0');
    change(false);
    expect(isSkipCreatures()).toBe(true);
    expect(changed.mock.calls).toEqual([[false], [true]]);
  });

  it("keeps the URL flag while a baked layer is still displayed", async () => {
    history.replaceState(null, '', '/?sf=1');
    const policy = await import("../src/spoiler-free");
    const changed = vi.fn();
    policy.onSpoilerFreeChange(changed);
    expect(policy.isSpoilerFree()).toBe(true);
    policy.setBakedSeedView(true);
    expect(policy.isSpoilerFree()).toBe(false);
    expect(policy.isBakedSeedView()).toBe(true);
    expect(location.search).toBe('?sf=1');
    expect(policy.applySpoilerFree("wand:secret", { "wand:handgun": {} })).toBe(
      "wand:secret",
    );
    policy.setBakedSeedView(false);
    expect(policy.isSpoilerFree()).toBe(true);
    expect(policy.applySpoilerFree("wand:secret", { "wand:handgun": {} })).toBe(
      "wand:handgun",
    );
    expect(changed.mock.calls).toEqual([[false], [true]]);
  });
  it("handles the fast baked event before the UI has initialized", async () => {
    const policy = await import("../src/spoiler-free");
    window.dispatchEvent(
      new CustomEvent("bakedSeedChange", { detail: { baked: true } }),
    );
    expect(policy.isBakedSeedView()).toBe(true);
    policy.setSpoilerFree(true);
    expect(policy.isSpoilerFree()).toBe(false);
    window.dispatchEvent(
      new CustomEvent("bakedSeedChange", { detail: { baked: false } }),
    );
    expect(policy.isSpoilerFree()).toBe(true);
  });
});
