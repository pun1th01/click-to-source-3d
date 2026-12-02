// @vitest-environment jsdom
import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { Discovery } from "../../src/client/discovery.js";
import { readValues, writesValue } from "../../src/client/live.js";
import { findUsages } from "../../src/trace/usages.js";

/**
 * What the inspector runs inside an app's own frame, and next to it, has to survive
 * whatever the app's scene holds. These were found by a checkup.
 */

describe("the app's render, whatever the inspector meets", () => {
  it("still draws, and the next listener still runs, when one listener throws", () => {
    delete (globalThis as { __THREE_DEVTOOLS__?: EventTarget }).__THREE_DEVTOOLS__;
    const discovery = new Discovery(null);
    discovery.install();
    const canvas = document.createElement("canvas");
    const drawn: unknown[] = [];
    const renderer = {
      isWebGLRenderer: true,
      domElement: canvas,
      getRenderTarget: () => null,
      render: (scene: unknown) => drawn.push(scene),
    } as unknown as THREE.WebGLRenderer;
    (globalThis as { __THREE_DEVTOOLS__?: EventTarget }).__THREE_DEVTOOLS__!.dispatchEvent(new CustomEvent("observe", { detail: renderer }));

    const after = vi.fn();
    discovery.onFrame(() => {
      throw new Error("a listener's own trouble");
    });
    discovery.onFrame(after);

    expect(() => renderer.render(new THREE.Scene(), new THREE.PerspectiveCamera())).not.toThrow();
    expect(drawn).toHaveLength(1);
    expect(after).toHaveBeenCalledTimes(1);
  });
});

describe("reading an object's values, whatever it holds", () => {
  const mesh = () => new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
  const names = (object: THREE.Object3D, instanceId: number | null = null) => readValues(object, instanceId).map(([name]) => name);

  it("reads the rest when userData is a proxy that throws", () => {
    const m = mesh();
    m.userData = new Proxy({}, { ownKeys() { throw new Error("trap"); } });

    expect(names(m)).toContain("rotation.y");
  });

  it("reads the rest when the material throws", () => {
    const m = mesh();
    m.material = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error("trap"); } }) as never;

    expect(names(m)).toContain("position.x");
  });

  it("reads the rest when the world matrix or an instance's matrix is gone", () => {
    const m = mesh();
    (m as unknown as { matrixWorld: unknown }).matrixWorld = null;
    expect(names(m)).toContain("scale.z");

    const many = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial(), 2);
    (many as unknown as { instanceMatrix: unknown }).instanceMatrix = null;
    expect(names(many, 1)).toContain("visible");
  });

  // A glTF's extras become userData, with any names at all.
  it("keeps a name from a model short", () => {
    const m = mesh();
    m.userData = { ["x".repeat(500)]: 1 };

    const name = names(m).find((entry) => entry.startsWith("userData."))!;
    expect(name.length).toBeLessThan(80);
  });
});

describe("which line writes a value", () => {
  it("matches by the value's name or its parent's", () => {
    expect(writesValue("changes rotation.y", "rotation.y")).toBe(true);
    expect(writesValue("calls position.set()", "position.x")).toBe(true);
    expect(writesValue("sets material.opacity", "material.opacity")).toBe(true);
    expect(writesValue("made here, held as cube", "position.x")).toBe(false);
    expect(writesValue("reads rotation.y", "rotation.y")).toBe(false);
    expect(writesValue("changes rotation.yaw", "rotation.y")).toBe(false);
  });

  // It used to build a pattern from the name, and a bracket in it broke the Live section.
  it("takes names with any characters", () => {
    expect(() => writesValue("sets userData.speed(m/s", "userData.speed(m/s")).not.toThrow();
    expect(writesValue("sets userData.speed(m/s", "userData.speed(m/s")).toBe(true);
    expect(writesValue("sets userData.a", "userData.(a+)+$")).toBe(false);
  });
});

describe("finding every line in a big file", () => {
  // Each line used to search the whole file again for what runs every frame.
  it("stays quick, and stops at its limit", async () => {
    const code = `const m = new THREE.Mesh();\n${Array.from({ length: 30_000 }, (_, i) => `m.position.x = ${i};`).join("\n")}\nrenderer.setAnimationLoop(animate);\n`;

    const started = performance.now();
    const answer = await findUsages({ file: "a.js", line: 1, column: 11 }, async () => code);

    expect(answer).toMatchObject({ status: "ready", truncated: true });
    expect(performance.now() - started).toBeLessThan(1500);
  });

  // Parsing it would hold up every other request to the dev server.
  it("skips a file over a megabyte, and says why", async () => {
    const code = `const m = new THREE.Mesh();\n${"// padding\n".repeat(110_000)}`;

    expect(await findUsages({ file: "vendor/huge.js", line: 1, column: 11 }, async () => code)).toEqual({
      status: "not_found",
      reason: "vendor/huge.js is over 1 MB, too large to follow every use of it without holding up the dev server.",
    });
  });
});
