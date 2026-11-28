import { describe, expect, it } from "vitest";
import { frameMap, frameMarkers, frameReplayMap } from "../src/guessr/map-framing";
import { ANSWER_PIN_HEIGHT } from '../src/guessr/map-pin';

describe("starting map framing", () => {
  const bounds = { x: -17920, y: -31744, width: 36352, height: 73728 };
  it.each([
    [1000, 600],
    [340, 550],
    [1600, 400],
    [300, 1000],
  ])(
    "fills a %i×%i panel without showing outside the captured map",
    (width, height) => {
      const frame = frameMap(bounds, width, height);
      expect(frame.width / frame.height).toBeCloseTo(width / height);
      expect(frame.x).toBeGreaterThanOrEqual(bounds.x);
      expect(frame.y).toBeGreaterThanOrEqual(bounds.y);
      expect(frame.x + frame.width).toBeLessThanOrEqual(
        bounds.x + bounds.width,
      );
      expect(frame.y + frame.height).toBeLessThanOrEqual(
        bounds.y + bounds.height,
      );
      expect(frame.x + frame.width / 2).toBeCloseTo(bounds.x + bounds.width / 2);
      expect(frame.y + frame.height / 2).toBeCloseTo(bounds.y + bounds.height / 2);
      expect(
        frame.width === bounds.width || frame.height === bounds.height,
      ).toBe(true);
    },
  );
  it("stays finite until the panel has been measured", () => {
    expect(frameMap(bounds, 0, 0)).toEqual(bounds);
  });
});

describe('replay map framing', () => {
  const world = {x: -17920, y: -31744, width: 36352, height: 73728};
  it.each([[600,267], [340,550], [240,800]])('fits a recorded whole-world view in a %i by %i frame', (width,height) => {
    const recorded = frameMap(world,920,192,'contain');
    expect(frameReplayMap(recorded,world,width,height)).toEqual(frameMap(world,width,height,'contain'));
  });
  it('retains the recorded terrain, center and scale on matching screens and adds terrain on taller screens', () => {
    const recorded = {x:-4000,y:1000,width:9200,height:1920};
    const same = frameReplayMap(recorded,world,920,192);
    for (const axis of ['x','y','width','height'] as const) expect(same[axis]).toBeCloseTo(recorded[axis], 8);
    expect(frameReplayMap(recorded,world,460,230)).toEqual({x:-4000,y:-340,width:9200,height:4600});
  });
  it('uses terrain for added context at the world boundary', () => {
    const recorded = {x:world.x,y:world.y,width:9200,height:1920};
    expect(frameReplayMap(recorded,world,460,230)).toEqual({...recorded,height:4600});
  });
});

describe("revealed result framing", () => {
  it("fills the Gourd Cave result panel with terrain while keeping the answer and both guesses visible", () => {
    const world = { x: -17920, y: -31744, width: 36352, height: 73728 };
    const pins = [{ x: -16100, y: -6100 }, { x: -6400, y: 6100 }, { x: 13100, y: 11600 }];
    const width = 904, height = 603;
    const frame = frameMarkers(pins, width, height, world);
    expect(frame.x).toBeGreaterThanOrEqual(world.x);
    expect(frame.x + frame.width).toBeLessThanOrEqual(world.x + world.width);
    expect(frame.width / frame.height).toBeCloseTo(width / height);
    for (const pin of pins) {
      const x = (pin.x - frame.x) * width / frame.width, y = (pin.y - frame.y) * height / frame.height;
      expect(Math.min(x, width - x)).toBeGreaterThan(30);
      expect(Math.min(y, height - y)).toBeGreaterThan(48);
    }
  });
  it.each([
    [1000, 600],
    [340, 550],
    [1600, 400],
  ])(
    "fits distant markers with visible padding in a %i×%i panel",
    (width, height) => {
      const points = [
        { x: -15000, y: -28000 },
        { x: 17000, y: 41000 },
      ];
      const frame = frameMarkers(points, width, height);
      expect(frame.width / frame.height).toBeCloseTo(width / height);
      for (const p of points) {
        const x = (p.x - frame.x) / frame.width,
          y = (p.y - frame.y) / frame.height;
        expect(x).toBeGreaterThan(0.1);
        expect(x).toBeLessThan(0.9);
        expect(y).toBeGreaterThan(0.1);
        expect(y).toBeLessThan(0.9);
        expect(y * height).toBeGreaterThanOrEqual(ANSWER_PIN_HEIGHT + 5);
      }
    },
  );
  it("keeps terrain context for a perfect guess or a skipped round", () => {
    const point = { x: 3000, y: 8200 };
    const one = frameMarkers([point], 900, 600),
      two = frameMarkers([point, point], 900, 600);
    expect(two).toEqual(one);
    expect(one.height).toBe(1024);
    expect(one.width).toBe(1536);
    expect(one.x + one.width / 2).toBe(point.x);
    expect(one.y + one.height / 2).toBe(point.y);
  });
  it("allows margin outside the captured world so edge markers are not clipped", () => {
    const frame = frameMarkers(
      [
        { x: -17920, y: -31744 },
        { x: -17910, y: -31740 },
      ],
      800,
      600,
    );
    expect(frame.x).toBeLessThan(-17920);
    expect(frame.y).toBeLessThan(-31744);
    expect(frame.x + frame.width).toBeGreaterThan(-17910);
    expect(frame.y + frame.height).toBeGreaterThan(-31740);
  });
  it("provides finite initial framing before the panel is measured", () => {
    expect(frameMarkers([{ x: 0, y: 0 }], 0, 0)).toEqual({
      x: -512,
      y: -512,
      width: 1024,
      height: 1024,
    });
  });
});
