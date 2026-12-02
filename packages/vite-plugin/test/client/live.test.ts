// @vitest-environment jsdom
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { LiveWatch, readValues, sparkline, valueText } from "../../src/client/live.js";

const names = (object: THREE.Object3D, instanceId: number | null = null) => readValues(object, instanceId).map(([name]) => name);

describe("the values of an object worth watching", () => {
  it("are its transform, where it is in the world, and its material's numbers", () => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ opacity: 0.5 }));
    const parent = new THREE.Group();
    parent.position.set(10, 0, 0);
    parent.add(mesh);
    mesh.position.set(1, 2, 3);

    const values = Object.fromEntries(readValues(mesh));
    expect(values["position.x"]).toBe(1);
    expect(values["world position.x"]).toBe(11);
    expect(values["material.opacity"]).toBe(0.5);
    expect(values["material.color"]).toBe(0xffffff);
    expect(values.visible).toBe(1);
  });

  it("include shader uniforms, morph targets and numbers kept in userData, but no getters", () => {
    const material = new THREE.ShaderMaterial({ uniforms: { uTime: { value: 1.5 }, uDir: { value: new THREE.Vector2(1, 2) } } });
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), material);
    mesh.morphTargetInfluences = [0.25];
    mesh.userData = { speed: 4, velocity: new THREE.Vector3(0, 9, 0), label: "x", __ctsSource: 1 };
    let called = false;
    Object.defineProperty(mesh.userData, "lazy", { get: () => ((called = true), 1), enumerable: true });

    const values = Object.fromEntries(readValues(mesh));
    expect(values["material.uniforms.uTime.value"]).toBe(1.5);
    expect(values["material.uniforms.uDir.value.y"]).toBe(2);
    expect(values["morphTargetInfluences[0]"]).toBe(0.25);
    expect(values["userData.speed"]).toBe(4);
    expect(values["userData.velocity.y"]).toBe(9);
    expect(names(mesh)).not.toContain("userData.__ctsSource");
    expect(called).toBe(false);
  });

  it("include one instance's placement", () => {
    const many = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial(), 3);
    many.setMatrixAt(2, new THREE.Matrix4().makeTranslation(5, 6, 7));

    expect(Object.fromEntries(readValues(many, 2))["instance 2 position.y"]).toBe(6);
  });
});

describe("watching values over frames", () => {
  it("says which changed and between what, and keeps a few seconds", () => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    const watch = new LiveWatch(mesh);
    for (let frame = 0; frame < 10; frame++) {
      mesh.rotation.y = frame * 0.1;
      watch.sample(frame * 16);
    }

    const rotation = watch.values().find((value) => value.name === "rotation.y")!;
    expect(rotation).toMatchObject({ changing: true, min: 0, last: 0.9 });
    expect(rotation.max).toBeCloseTo(0.9);
    expect(watch.values().find((value) => value.name === "position.x")!.changing).toBe(false);
    expect(watch.frames).toBe(10);

    // Four seconds on, the old frames are gone.
    watch.sample(10_000);
    expect(watch.frames).toBe(1);
  });

  it("reads a value as a person would", () => {
    expect(valueText("material.color", 0xff8800)).toBe("#ff8800");
    expect(valueText("visible", 0)).toBe("false");
    expect(valueText("position.x", 1.23456)).toBe("1.235");
    expect(sparkline([0, 1, 0.5]).querySelector("polyline")!.getAttribute("points")).toBe("0.0,17.0 45.0,1.0 90.0,9.0");
  });
});
