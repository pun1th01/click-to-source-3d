// @vitest-environment jsdom
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import type { DeviceState, SceneUsage } from "@click-to-source-3d/shared";
import { frameTimeOf, usageOf } from "../../src/client/sceneMonitor.js";
import { deviceTab } from "../../src/client/deviceTab.js";
import { PreviewSession } from "../../src/client/preview.js";
import { adviceFor, recommendedValue, screenDiameter, segmentKind } from "../../src/client/perf.js";

describe("what a geometry's setting is", () => {
  it.each([
    ["SphereGeometry", "widthSegments", "around"],
    ["SphereGeometry", "heightSegments", "half"],
    ["CylinderGeometry", "radialSegments", "around"],
    ["CylinderGeometry", "heightSegments", "flat"],
    ["TorusGeometry", "radialSegments", "tube"],
    ["TorusKnotGeometry", "tubularSegments", "knot"],
    ["BoxGeometry", "widthSegments", "flat"],
    ["IcosahedronGeometry", "detail", "detail"],
    ["SphereGeometry", "radius", null],
    ["MyOwnGeometry", "segments", null],
  ])("%s.%s is %s", (type, param, kind) => {
    expect(segmentKind(type, param)).toBe(kind);
  });
});

describe("the value a setting needs at a size on screen", () => {
  // Edges of about 8 pixels: a sphere 40 px across needs about 16 around.
  it("goes around a circle in edges a few pixels long", () => {
    expect(recommendedValue("around", 40)).toBe(16);
    expect(recommendedValue("around", 200)).toBe(80);
    expect(recommendedValue("around", 5)).toBe(8);
    expect(recommendedValue("around", 4000)).toBe(128);
    expect(recommendedValue("half", 40)).toBe(8);
  });

  it("keeps flat sides at one segment unless something bends them", () => {
    expect(recommendedValue("flat", 300)).toBe(1);
    expect(recommendedValue("flat", 300, { bent: true })).toBe(38);
  });

  it("subdivides a polyhedron only as far as it shows", () => {
    expect(recommendedValue("detail", 20)).toBe(1);
    expect(recommendedValue("detail", 400)).toBe(6);
  });

  it("calls far more than needed heavy, and fewer fine, since a faceted look is often on purpose", () => {
    expect(adviceFor("around", 128, 40)).toMatchObject({ recommended: 16, level: "heavy", reason: "16 is smooth at 40 px on screen" });
    expect(adviceFor("around", 8, 40).level).toBe("ok");
    expect(adviceFor("around", 20, 40).level).toBe("ok");
    expect(adviceFor("flat", 50, 300)).toMatchObject({ recommended: 1, level: "heavy" });
  });
});

describe("how big an object is drawn", () => {
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
  camera.position.set(0, 0, 10);
  camera.lookAt(0, 0, 0);
  const sphere = () => new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16));

  it("is its bounding sphere as the camera projects it", () => {
    // 2 units across, 10 away, a 60° view 2·10·tan(30°) ≈ 11.55 units tall, on 600 px.
    expect(screenDiameter(sphere(), camera, 600)).toBeCloseTo((2 / 11.547) * 600, 0);
  });

  it("grows with the object's scale, and with an instance's", () => {
    const big = sphere();
    big.scale.setScalar(2);
    expect(screenDiameter(big, camera, 600)).toBeCloseTo((4 / 11.547) * 600, 0);

    const many = new THREE.InstancedMesh(new THREE.SphereGeometry(1), new THREE.MeshBasicMaterial(), 2);
    many.setMatrixAt(1, new THREE.Matrix4().makeScale(3, 3, 3));
    expect(screenDiameter(many, camera, 600, 1)).toBeCloseTo((6 / 11.547) * 600, 0);
  });

  it("is nothing behind the camera, and the whole view right in front of it", () => {
    const behind = sphere();
    behind.position.set(0, 0, 20);
    expect(screenDiameter(behind, camera, 600)).toBeNull();

    const close = sphere();
    close.position.set(0, 0, 9.5);
    expect(screenDiameter(close, camera, 600)).toBe(600);
  });

  it("follows an orthographic camera's zoom", () => {
    const ortho = new THREE.OrthographicCamera(-5, 5, 5, -5, 0.1, 100);
    ortho.zoom = 2;
    ortho.updateProjectionMatrix();
    expect(screenDiameter(sphere(), ortho, 500)).toBeCloseTo((2 / 5) * 500, 3);
  });
});

describe("what a value would cost", () => {
  it("is the triangles a copy built with it has, leaving the scene alone", () => {
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), new THREE.MeshStandardMaterial());
    const before = mesh.geometry;
    const session = new PreviewSession(mesh);

    expect(session.trianglesWith(1, 8)).toBe(new THREE.SphereGeometry(1, 8, 16).index!.count / 3);
    expect(mesh.geometry).toBe(before);
    expect(session.geometryOf()).toEqual({ type: "SphereGeometry", instances: 1, bent: false });
  });

  it("counts every copy an InstancedMesh draws, and notices a displacement map", () => {
    const material = new THREE.MeshStandardMaterial({ displacementMap: new THREE.Texture() });
    const mesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1, 4, 4), material, 50);

    expect(new PreviewSession(mesh).geometryOf()).toEqual({ type: "PlaneGeometry", instances: 50, bent: true });
  });
});

describe("the scene's usage", () => {
  it("adds up what it draws, and its largest texture", () => {
    const scene = new THREE.Scene();
    const texture = new THREE.DataTexture(new Uint8Array(64 * 32 * 4), 64, 32);
    scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ map: texture })));
    scene.add(new THREE.Mesh(new THREE.SphereGeometry(1, 8, 4)));

    const usage = usageOf(scene, 16.7);
    expect(usage.triangles).toBe(12 + new THREE.SphereGeometry(1, 8, 4).index!.count / 3);
    expect(usage.drawCalls).toBe(2);
    expect(usage.largestTexture).toEqual({ width: 64, height: 32 });
    expect(usage.frameMs).toBe(16.7);
  });

  // A median of the gaps, and none at all for an app that only draws now and then.
  it("has a frame time only while the app draws steadily", () => {
    const steady = Array.from({ length: 30 }, (_, index) => index * 16.7);
    expect(frameTimeOf(steady, 30 * 16.7)).toBeCloseTo(16.7, 1);

    const hitch = [...steady];
    hitch[15] += 200;
    expect(frameTimeOf(hitch, 30 * 16.7)).toBeCloseTo(16.7, 1);

    expect(frameTimeOf(steady, 30 * 16.7 + 2000)).toBeNull();
    expect(frameTimeOf(steady.slice(0, 3), 3 * 16.7)).toBeNull();
  });
});

describe("the Device tab", () => {
  const state: DeviceState = {
    enabled: true,
    device: {
      platform: "win32",
      cpu: { model: "AMD Ryzen 3 3250U with Radeon Graphics", threads: 4 },
      memory: { totalBytes: 14 * 1024 ** 3, freeBytes: 0 },
      gpus: [
        { name: "AMD Radeon(TM) Graphics", vramBytes: 2 * 1024 ** 3, integrated: true },
        { name: "NVIDIA GeForce MX250", vramBytes: 2 * 1024 ** 3, integrated: false },
      ],
    },
    gpu: { name: "AMD Radeon(TM) Graphics", vramBytes: 2 * 1024 ** 3, integrated: true },
    gpuConfirmed: true,
    page: { renderer: "ANGLE (AMD …)", maxTextureSize: 16384, devicePixelRatio: 1 },
    usage: null,
  };
  const usage: SceneUsage = { triangles: 900_000, drawCalls: 50, textureBytes: 0, geometryBytes: 0, largestTexture: null, frameMs: 16 };
  const render = (props: Parameters<typeof deviceTab>[0]) => {
    const root = document.createElement("div");
    root.append(...deviceTab(props));
    return root;
  };

  it("names the computer, the card the browser draws with, and the one it doesn't", () => {
    const tab = render({ state, usage });

    expect(tab.textContent).toContain("AMD Ryzen 3 3250U with Radeon Graphics · 4 threads");
    expect(tab.querySelector("[data-cts-gpu]")!.textContent).toBe("AMD Radeon(TM) Graphics · built in");
    expect(tab.textContent).toContain("draws with");
    expect(tab.textContent).toContain("NVIDIA GeForce MX250 · not used by the browser");
    expect(tab.textContent).toContain("16384 px allowed");
  });

  // Numbers, not verdicts: there are no limits to be over.
  it("shows what the scene uses as plain numbers", () => {
    const tab = render({ state, usage });

    expect(tab.textContent).toContain("900,000");
    expect(tab.querySelector("[data-cts-frame-time]")!.textContent).toBe("16 ms · 63 a second");
    expect(tab.querySelector("[data-cts-slow]")).toBeNull();
    expect(tab.querySelector("[data-cts-meter]")).toBeNull();
  });

  it("says so when frames are slow on this computer", () => {
    expect(render({ state, usage: { ...usage, frameMs: 80 } }).querySelector("[data-cts-slow]")).not.toBeNull();
  });

  it("lists only the other cards, after a trip through JSON", () => {
    const tab = render({ state: JSON.parse(JSON.stringify(state)), usage });
    expect(tab.textContent!.match(/not used by the browser/g)).toHaveLength(1);
  });

  it("waits for the hardware, and says when reading it is off", () => {
    expect(render({ state: null, usage: null }).textContent).toContain("Reading this computer");
    expect(render({ state: { ...state, enabled: false }, usage: null }).textContent).toContain("turned off");
  });
});
