// @vitest-environment jsdom
import * as THREE from "three";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Discovery } from "../../src/client/discovery.js";
import { freezer } from "../../src/client/freeze.js";
import { Inspector } from "../../src/client/inspector.js";
import { HISTORY_SECONDS, Recorder } from "../../src/client/player.js";

/** What the scene looked like, kept so a paused scene can be shown as it was. */
describe("the recorder", () => {
  it("shows the scene as it was at any recorded frame, and as the app left it at the newest", () => {
    const scene = new THREE.Scene();
    const cube = new THREE.Mesh();
    scene.add(cube);
    const recorder = new Recorder();
    for (let frame = 0; frame < 10; frame++) {
      cube.position.x = frame;
      cube.rotation.y = frame / 10;
      recorder.record(scene, frame * 16);
    }

    recorder.show(recorder.oldest + 3);
    expect(cube.position.x).toBe(3);
    expect(cube.rotation.y).toBeCloseTo(0.3, 5);

    recorder.show(recorder.newest);
    expect(cube.position.x).toBe(9);
    expect(cube.rotation.y).toBeCloseTo(0.9, 5);
  });

  it("hides what wasn't in the scene yet, and leaves cameras where they are", () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    scene.add(camera);
    const recorder = new Recorder();
    recorder.record(scene, 0);
    const late = new THREE.Mesh();
    scene.add(late);
    camera.position.z = 5;
    recorder.record(scene, 16);

    camera.position.z = 8; // Looking around while paused.
    recorder.show(recorder.oldest);
    expect(late.visible).toBe(false);
    expect(camera.position.z).toBe(8);

    recorder.show(recorder.newest);
    expect(late.visible).toBe(true);
  });

  it("finds the frame at a time", () => {
    const scene = new THREE.Scene();
    const recorder = new Recorder();
    for (let frame = 0; frame < 5; frame++) {
      recorder.record(scene, frame * 100);
    }
    expect(recorder.frameAt(250)).toBe(recorder.oldest + 2);
    expect(recorder.frameAt(-50)).toBe(recorder.oldest);
    expect(recorder.timeOf(recorder.newest)).toBe(400);
  });

  it("keeps only the last few seconds", () => {
    const scene = new THREE.Scene();
    const cube = new THREE.Mesh();
    scene.add(cube);
    const recorder = new Recorder();
    for (let frame = 0; frame <= 600; frame++) {
      cube.position.x = frame;
      recorder.record(scene, frame * 50);
    }

    const kept = recorder.timeOf(recorder.newest) - recorder.timeOf(recorder.oldest);
    expect(kept).toBeLessThanOrEqual(HISTORY_SECONDS * 1000 + 30 * 50);
    expect(kept).toBeGreaterThanOrEqual(HISTORY_SECONDS * 1000 - 50);
    // The oldest kept frame still shows its own value, not a later one.
    recorder.show(recorder.oldest);
    expect(cube.position.x).toBe(recorder.oldest);
  });

  it("keeps a shorter history rather than a lot of memory when much moves", () => {
    const scene = new THREE.Scene();
    const meshes = Array.from({ length: 4000 }, () => scene.add(new THREE.Mesh()) && scene.children[scene.children.length - 1]);
    const recorder = new Recorder();
    for (let frame = 0; frame < 90; frame++) {
      for (const mesh of meshes) {
        mesh.position.x = frame;
      }
      recorder.record(scene, frame * 16);
    }
    expect(recorder.frames).toBeLessThan(90);
    recorder.show(recorder.oldest);
    expect(meshes[0].position.x).toBe(recorder.oldest);
  });

  it("puts an InstancedMesh's instances back too", () => {
    const scene = new THREE.Scene();
    const swarm = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial(), 3);
    scene.add(swarm);
    const recorder = new Recorder();
    const matrix = new THREE.Matrix4();
    for (let frame = 0; frame < 3; frame++) {
      swarm.setMatrixAt(1, matrix.makeTranslation(frame, 0, 0));
      swarm.instanceMatrix.needsUpdate = true;
      recorder.record(scene, frame * 16);
    }

    recorder.show(recorder.oldest);
    swarm.getMatrixAt(1, matrix);
    expect(matrix.elements[12]).toBe(0);

    recorder.show(recorder.newest);
    swarm.getMatrixAt(1, matrix);
    expect(matrix.elements[12]).toBe(2);
  });

  it("says why when a scene is too big to record", () => {
    const scene = new THREE.Scene();
    for (let index = 0; index < 5001; index++) {
      scene.add(new THREE.Object3D());
    }
    const recorder = new Recorder();
    recorder.record(scene, 0);
    expect(recorder.unavailable).toContain("too many");
    expect(recorder.frames).toBe(0);
  });

  it("looks at a too-big scene again now and then, and records once it is small enough", () => {
    const scene = new THREE.Scene();
    for (let index = 0; index < 5001; index++) {
      scene.add(new THREE.Object3D());
    }
    const recorder = new Recorder();
    recorder.record(scene, 0);
    scene.clear();
    scene.add(new THREE.Mesh());

    for (let frame = 1; frame <= 60 && recorder.unavailable !== null; frame++) {
      recorder.record(scene, frame * 16);
    }
    expect(recorder.unavailable).toBeNull();
    expect(recorder.frames).toBe(1);
  });
});

/** The player on the canvas: pause, play, step and seek, like a video. */
describe("the player", () => {
  let canvas: HTMLCanvasElement;
  let inspector: Inspector;
  let render: () => void;
  let clock = 0;
  const cube = new THREE.Mesh();
  const scene = new THREE.Scene().add(cube);
  const camera = new THREE.PerspectiveCamera();
  const shadow = () => document.querySelector("cts-devtools")!.shadowRoot!;
  const bar = () => shadow().querySelector<HTMLElement>("[data-cts-player]")!;
  const control = (action: string) => shadow().querySelector<HTMLButtonElement>(`[data-cts-action="${action}"]`)!;
  const timeline = () => shadow().querySelector<HTMLInputElement>("[data-cts-timeline]")!;
  const time = () => shadow().querySelector<HTMLElement>("[data-cts-player-time]")!.textContent;
  const controls = () => bar().querySelector<HTMLElement>(".player-controls")!;

  /** The app draws frames, moving the cube one unit each, a tenth of a second apart. */
  async function play(frames: number): Promise<void> {
    for (let index = 0; index < frames; index++) {
      cube.position.x += 1;
      clock += 100;
      render();
      await Promise.resolve();
    }
  }

  beforeEach(() => {
    sessionStorage.clear();
    delete (globalThis as { __THREE_DEVTOOLS__?: EventTarget }).__THREE_DEVTOOLS__;
    freezer.install();
    clock = 0;
    cube.position.x = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);

    const discovery = new Discovery(null);
    discovery.install();
    canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0 }) as DOMRect;
    document.body.append(canvas);
    const renderer = {
      isWebGLRenderer: true,
      domElement: canvas,
      getRenderTarget: () => null,
      render: () => undefined,
    } as unknown as THREE.WebGLRenderer;
    (globalThis as { __THREE_DEVTOOLS__?: EventTarget }).__THREE_DEVTOOLS__!.dispatchEvent(new CustomEvent("observe", { detail: renderer }));
    render = () => renderer.render(scene, camera);

    inspector = new Inspector(discovery, { hotkey: "alt+shift+c", button: true }, null);
    inspector.mount();
  });

  afterEach(() => {
    freezer.resume();
    vi.restoreAllMocks();
    document.querySelector("cts-devtools")?.remove();
    canvas.remove();
  });

  it("is a pause button beside the inspect button while the scene plays", async () => {
    await play(1);
    expect(bar().hidden).toBe(false);
    expect(control("play").getAttribute("aria-label")).toBe("Pause the scene");
    expect(controls().hidden).toBe(true);
    const toggle = shadow().querySelector<HTMLElement>(".toggle")!;
    expect(window.innerWidth - parseFloat(bar().style.right)).toBeLessThanOrEqual(parseFloat(toggle.style.left));
  });

  it("paused, opens into a bar: seek back two seconds, a frame, forward again, and play from where the app was", async () => {
    await play(30);
    control("play").click();

    expect(freezer.frozen).toBe(true);
    expect(controls().hidden).toBe(false);
    expect(control("play").getAttribute("aria-label")).toBe("Play the scene");
    expect(time()).toBe("now");
    expect(cube.position.x).toBe(30);

    control("seek-back").click();
    expect(cube.position.x).toBe(10);
    expect(time()).toBe("−2.0 s");
    expect(Number(timeline().value)).toBe(Number(timeline().max) - 20);
    expect(control("seek-back").title).toBe("Back 2 seconds (←)");

    control("frame-back").click();
    expect(cube.position.x).toBe(9);

    control("step-frame").click();
    control("seek-forward").click();
    expect(cube.position.x).toBe(30);
    expect(time()).toBe("now");
    expect(control("seek-forward").disabled).toBe(true);

    control("seek-back").click();
    control("play").click();
    expect(freezer.frozen).toBe(false);
    expect(cube.position.x).toBe(30);
    expect(controls().hidden).toBe(true);
  });

  it("drags through time with the timeline", async () => {
    await play(10);
    control("play").click();

    timeline().value = String(Number(timeline().min) + 4);
    timeline().dispatchEvent(new Event("input"));
    expect(cube.position.x).toBe(5);
    expect(time()).toBe("−0.5 s");
  });

  it("past the newest frame, steps forward by running the app one frame", async () => {
    await play(5);
    control("play").click();
    const stepped = vi.spyOn(freezer, "step");

    control("step-frame").click();
    expect(stepped).toHaveBeenCalledTimes(1);

    control("frame-back").click();
    control("step-frame").click();
    // A replayed frame forward, not the app.
    expect(stepped).toHaveBeenCalledTimes(1);
    expect(cube.position.x).toBe(5);
  });

  it("records only the app's frames, never a replay or a redraw while paused", async () => {
    await play(10);
    control("play").click();
    const max = timeline().max;
    control("seek-back").click();
    render(); // The inspector redrawing an outline, say.
    await Promise.resolve();
    expect(timeline().max).toBe(max);
  });

  it("draws the paused frame again after the window is resized, which clears the canvas", async () => {
    await play(10);
    control("play").click();
    control("frame-back").click();
    const drawn = vi.fn();
    const discovery = (inspector as unknown as { discovery: Discovery }).discovery;
    discovery.onFrame(drawn);

    window.dispatchEvent(new Event("resize"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(drawn).toHaveBeenCalledTimes(1);
    expect(cube.position.x).toBe(9);
  });

  it("takes video player keys while paused, and only then", async () => {
    await play(40);
    const arrow = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));

    arrow();
    expect(cube.position.x).toBe(40);

    control("play").click();
    arrow();
    expect(cube.position.x).toBe(20);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", bubbles: true }));
    expect(cube.position.x).toBe(19);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", bubbles: true }));
    expect(freezer.frozen).toBe(false);
    expect(cube.position.x).toBe(40);
  });

  it("stays paused when the panel is closed", async () => {
    await play(3);
    (inspector as unknown as { openTab(tab: string): void }).openTab("agent");
    control("play").click();
    expect(freezer.frozen).toBe(true);

    shadow().querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click();
    expect(freezer.frozen).toBe(true);
    expect(controls().hidden).toBe(false);
  });

  it("keeps the panel above the player, so values and controls can both be used", async () => {
    await play(3);
    (inspector as unknown as { openTab(tab: string): void }).openTab("agent");
    const root = shadow().querySelector<HTMLElement>(".root")!;
    const bottom = parseFloat(root.style.getPropertyValue("--panel-bottom"));
    const barTop = parseFloat(bar().style.top);
    expect(window.innerHeight - bottom).toBeLessThan(barTop);
    expect(shadow().querySelector(".panel")!.parentElement).toBe(root);
  });

  it("follows the scene when it is frozen from elsewhere, such as the Live section", () => {
    freezer.freeze();
    expect(control("play").getAttribute("aria-label")).toBe("Play the scene");

    freezer.resume();
    expect(control("play").getAttribute("aria-label")).toBe("Pause the scene");
  });
});
