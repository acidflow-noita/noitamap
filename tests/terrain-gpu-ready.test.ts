import { afterEach, expect, it, vi } from 'vitest';
import { waitForTerrainGPU } from '../src/telescope/terrain-gpu-ready';
afterEach(() => vi.unstubAllGlobals());

it('waits for actual GPU readiness and services frames without a blocking wait', async () => {
  let frame!: FrameRequestCallback;
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { frame = fn; return 1; });
  const gl: any = { fenceSync: () => ({}), flush: vi.fn(), deleteSync: vi.fn(), isContextLost: () => false,
    ALREADY_SIGNALED: 1, CONDITION_SATISFIED: 2, WAIT_FAILED: 3,
    clientWaitSync: vi.fn().mockReturnValueOnce(0).mockReturnValue(2) };
  let ready = false;
  const pending = waitForTerrainGPU(gl, new AbortController().signal).then(() => { ready = true; });
  expect(ready).toBe(false);
  expect(gl.clientWaitSync).toHaveBeenCalledWith(expect.anything(), 0, 0);
  frame(1); await pending;
  expect(ready).toBe(true); expect(gl.deleteSync).toHaveBeenCalledOnce();
});

it('cancels a pending first frame and releases its GPU fence', async () => {
  vi.stubGlobal('requestAnimationFrame', () => 1);
  const cancel = vi.fn(); vi.stubGlobal('cancelAnimationFrame', cancel);
  const gl: any = { fenceSync: () => ({}), flush() {}, deleteSync: vi.fn(), isContextLost: () => false,
    ALREADY_SIGNALED: 1, CONDITION_SATISFIED: 2, WAIT_FAILED: 3, clientWaitSync: () => 0 };
  const lifetime = new AbortController(), pending = waitForTerrainGPU(gl, lifetime.signal);
  lifetime.abort(); await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(cancel).toHaveBeenCalledWith(1); expect(gl.deleteSync).toHaveBeenCalledOnce();
});

it('polls a delayed frame without declaring an unsignaled fence ready', async () => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  vi.stubGlobal('requestAnimationFrame', () => 7);
  vi.stubGlobal('cancelAnimationFrame', cancel);
  try {
    const gl: any = { fenceSync: () => ({}), flush() {}, deleteSync: vi.fn(), isContextLost: () => false,
      ALREADY_SIGNALED: 1, CONDITION_SATISFIED: 2, WAIT_FAILED: 3,
      clientWaitSync: vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(2) };
    const ready = vi.fn(), work = waitForTerrainGPU(gl).then(ready);
    await vi.advanceTimersByTimeAsync(16);
    expect(ready).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(16);
    await work;
    expect(ready).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(gl.deleteSync).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

// Firefox can hold a completed first draw for a second despite flush().
// Exercise the delayed path without making elapsed time a readiness signal.
function delayedFrame(agent = 'Windows NT 10.0 Firefox/150.0', active = 0, allocate = true) {
  vi.stubGlobal('navigator', { userAgent: agent });
  let frame!: FrameRequestCallback;
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { frame = fn; return 1; });
  let done = false;
  const query = {}, fence = {};
  const gl: any = {
    fenceSync: () => fence, flush: vi.fn(), deleteSync: vi.fn(), isContextLost: () => false,
    ALREADY_SIGNALED: 1, CONDITION_SATISFIED: 2, WAIT_FAILED: 3, CURRENT_QUERY: 4,
    ANY_SAMPLES_PASSED: 5, ANY_SAMPLES_PASSED_CONSERVATIVE: 6,
    clientWaitSync: vi.fn(() => done ? 2 : 0),
    getQuery: vi.fn((type: number) => type === active ? {} : null),
    createQuery: vi.fn(() => allocate ? query : null),
    beginQuery: vi.fn(), endQuery: vi.fn(), deleteQuery: vi.fn(),
  };
  const work = waitForTerrainGPU(gl);
  return {
    gl, query, fence, work,
    async advance(count: number) {
      for (let i = 0; i < count; i++) { frame(0); await Promise.resolve(); }
    },
    finish() { done = true; frame(0); return work; },
  };
}

it('submits one empty query for a stalled Firefox frame, then waits for the original fence', async () => {
  const frame = delayedFrame(), { gl, query, fence } = frame;
  await frame.advance(3);
  expect(gl.createQuery).not.toHaveBeenCalled();
  await frame.advance(12);
  expect(gl.createQuery).toHaveBeenCalledOnce();
  expect(gl.beginQuery).toHaveBeenCalledWith(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, query);
  expect(gl.endQuery).toHaveBeenCalledWith(gl.ANY_SAMPLES_PASSED_CONSERVATIVE);
  expect(gl.deleteQuery).toHaveBeenCalledWith(query);
  expect(gl.flush).toHaveBeenCalledTimes(2);
  expect(gl.deleteSync).not.toHaveBeenCalled();
  await frame.finish();
  expect(gl.clientWaitSync).toHaveBeenLastCalledWith(fence, 0, 0);
  expect(gl.deleteSync).toHaveBeenCalledWith(fence);
});

it('releases a fence that never completes and accepts a late completed frame', async () => {
  let time = 0;
  vi.stubGlobal('performance', { now: () => time });
  const stuck = delayedFrame();
  const failed = expect(stuck.work).rejects.toThrow('timed out');
  time = 30_001;
  await stuck.advance(1);
  await failed;
  expect(stuck.gl.deleteSync).toHaveBeenCalledWith(stuck.fence);
  const suspended = delayedFrame();
  time += 120_000;
  await suspended.finish();
  expect(suspended.gl.deleteSync).toHaveBeenCalledWith(suspended.fence);
});

it('preserves existing queries and handles unavailable query storage', async () => {
  for (const [active, allocate] of [[5, true], [6, true], [0, false]] as const) {
    const frame = delayedFrame(undefined, active, allocate);
    await frame.advance(8);
    await frame.finish();
    expect(frame.gl.beginQuery).not.toHaveBeenCalled();
    expect(frame.gl.endQuery).not.toHaveBeenCalled();
    expect(frame.gl.deleteQuery).not.toHaveBeenCalled();
    expect(frame.gl.flush).toHaveBeenCalledOnce();
  }
});

it('leaves other browsers and platforms on ordinary fence polling', async () => {
  for (const agent of ['Windows NT Chrome/152.0', 'Linux Gecko Firefox/150.0']) {
    const frame = delayedFrame(agent);
    await frame.advance(8);
    await frame.finish();
    expect(frame.gl.getQuery).not.toHaveBeenCalled();
    expect(frame.gl.flush).toHaveBeenCalledOnce();
  }
});
