import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The browser's frames, by hand: \`tick()\` runs every callback waiting for the next
 * frame, as the browser does once a frame.
 */
function fakeFrames() {
  let next = 1;
  const waiting = new Map<number, (time: number) => void>();
  return {
    request: (callback: (time: number) => void) => {
      waiting.set(next, callback);
      return next++;
    },
    cancel: (id: number) => void waiting.delete(id),
    tick() {
      const now = [...waiting.values()];
      waiting.clear();
      now.forEach((callback) => callback(0));
    },
    get waiting() {
      return waiting.size;
    },
  };
}

describe("freezing the app's animation", () => {
  let frames: ReturnType<typeof fakeFrames>;
  let freezeModule: typeof import("../../src/client/freeze.js");

  beforeEach(async () => {
    frames = fakeFrames();
    vi.stubGlobal("requestAnimationFrame", frames.request);
    vi.stubGlobal("cancelAnimationFrame", frames.cancel);
    vi.resetModules();
    freezeModule = await import("../../src/client/freeze.js");
    freezeModule.freezer.install();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** An app's loop: one step a frame, asking for the next, as \`animate()\` does. */
  function app() {
    const state = { steps: 0 };
    const loop = () => {
      state.steps++;
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    return state;
  }

  it("leaves the app running until frozen", () => {
    const state = app();
    frames.tick();
    frames.tick();

    expect(state.steps).toBe(2);
  });

  it("stops the app's loop where it is, and lets it run again from there", () => {
    const { freezer } = freezeModule;
    const state = app();
    frames.tick();
    freezer.freeze();

    // The frame already asked for still comes; the one it asks for next is held.
    frames.tick();
    frames.tick();
    frames.tick();
    expect(state.steps).toBe(2);
    expect(freezer.waiting).toBe(1);

    freezer.resume();
    frames.tick();
    frames.tick();
    expect(state.steps).toBe(4);
  });

  it("steps exactly one frame at a time", () => {
    const { freezer } = freezeModule;
    const state = app();
    freezer.freeze();
    frames.tick();
    expect(state.steps).toBe(1);

    freezer.step();
    frames.tick();
    frames.tick();
    expect(state.steps).toBe(2);

    freezer.step();
    frames.tick();
    expect(state.steps).toBe(3);
    expect(freezer.frozen).toBe(true);
  });

  // Clicks can come faster than frames: each still gives a frame of its own.
  it("gives each step its own frame, however quickly they come", () => {
    const { freezer } = freezeModule;
    const state = app();
    freezer.freeze();
    frames.tick();
    expect(state.steps).toBe(1);

    freezer.step();
    freezer.step();
    freezer.step();
    frames.tick();
    frames.tick();
    frames.tick();
    frames.tick();
    frames.tick();

    expect(state.steps).toBe(4);
    expect(freezer.frozen).toBe(true);
  });

  it("forgets steps it owed once unfrozen", () => {
    const { freezer } = freezeModule;
    const state = app();
    freezer.freeze();
    freezer.step();
    freezer.step();
    freezer.resume();
    freezer.freeze();
    frames.tick();
    frames.tick();
    frames.tick();

    // The frame already asked for before freezing, and the one Step let through.
    expect(state.steps).toBeLessThanOrEqual(2);
  });

  it("keeps the inspector's own frames running while frozen", () => {
    const { freezer, nativeFrame } = freezeModule;
    freezer.freeze();
    const seen = vi.fn();

    nativeFrame(seen);
    frames.tick();

    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("cancels a held frame, and a browser's", () => {
    const { freezer } = freezeModule;
    freezer.freeze();
    const held = vi.fn();
    const id = requestAnimationFrame(held);
    cancelAnimationFrame(id);
    freezer.resume();
    frames.tick();

    expect(held).not.toHaveBeenCalled();

    const running = vi.fn();
    cancelAnimationFrame(requestAnimationFrame(running));
    frames.tick();
    expect(running).not.toHaveBeenCalled();
  });

  it("tells its listeners when it freezes and runs again", () => {
    const { freezer } = freezeModule;
    const changed = vi.fn();
    freezer.onChange(changed);

    freezer.freeze();
    freezer.freeze();
    freezer.resume();

    expect(changed).toHaveBeenCalledTimes(2);
  });
});
