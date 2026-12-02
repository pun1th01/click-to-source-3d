import { describe, expect, it } from "vitest";
import type { ObjectUsage, UsagesRequest } from "@click-to-source-3d/shared";
import { findUsages } from "../src/trace/usages.js";

/** A project in memory: files by their path from the root. */
async function usages(files: Record<string, string>, request: UsagesRequest) {
  const answer = await findUsages(request, async (file) => files[file] ?? null);
  if (answer.status !== "ready") {
    throw new Error(answer.reason);
  }
  return answer;
}

/** Each use as "file:line what (when)", the way a person would skim them. */
const lines = (found: { usages: ObjectUsage[] }) =>
  found.usages.map((usage) => `${usage.file}:${usage.line} ${usage.function} ${usage.what}${usage.when ? ` (${usage.when})` : ""}`);

/** The 1-based line and column where a piece of text starts. */
function at(code: string, text: string) {
  const index = code.indexOf(text);
  const before = code.slice(0, index);
  return { line: before.split("\n").length, column: index - before.lastIndexOf("\n") };
}

describe("every line that uses an object", () => {
  it("finds a variable's uses, and the loop that runs every frame", async () => {
    const main = [
      'import * as THREE from "three";',
      "const cube = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());",
      'cube.name = "spinner";',
      "cube.position.set(0, 2, 0);",
      "scene.add(cube);",
      "function animate() {",
      "  cube.rotation.y += 0.01;",
      "  cube.material.opacity = Math.sin(performance.now());",
      "}",
      "renderer.setAnimationLoop(animate);",
      'window.addEventListener("click", () => { cube.visible = !cube.visible; });',
      "const other = 1;",
    ].join("\n");

    const found = await usages({ "src/main.js": main }, { file: "src/main.js", ...at(main, "new THREE.Mesh") });

    expect(lines(found)).toEqual([
      "src/main.js:2 (top level) made here, held as cube",
      "src/main.js:3 (top level) sets name",
      "src/main.js:4 (top level) calls position.set()",
      "src/main.js:5 (top level) added to scene",
      "src/main.js:7 animate changes rotation.y (every frame)",
      "src/main.js:8 animate sets material.opacity (every frame)",
      "src/main.js:11 window.addEventListener callback sets visible, reads visible (on click)",
    ]);
    expect(found.usages[4]).toMatchObject({ code: "cube.rotation.y += 0.01;", via: "cube", column: 3 });
    expect(found.holders).toEqual(["cube"]);
  });

  // The runtime records which call made this very object, so a helper used for many
  // objects is followed to the one that made this one.
  it("follows an object returned from a helper to the call that made it", async () => {
    const world = [
      "export function buildWorld(scene) {",
      "  const rock = makeRock(1);",
      "  rock.position.set(7, 3, 7);",
      "  scene.add(rock);",
      "  const other = makeRock(2);",
      "  other.position.x = 1;",
      "}",
      "function makeRock(size) {",
      "  return new THREE.Mesh(new THREE.IcosahedronGeometry(size), material);",
      "}",
    ].join("\n");

    const found = await usages(
      { "src/world.js": world },
      {
        file: "src/world.js",
        ...at(world, "new THREE.Mesh"),
        frames: [{ name: "makeRock", calledAt: { file: "src/world.js", ...at(world, "makeRock(1)") } }],
      }
    );

    expect(lines(found)).toEqual([
      "src/world.js:2 buildWorld gets it from makeRock(), held as rock",
      "src/world.js:3 buildWorld calls position.set()",
      "src/world.js:4 buildWorld added to scene",
      "src/world.js:9 makeRock made here",
    ]);
  });

  it("follows it into a function it is passed to, in another file", async () => {
    const main = [
      'import { wobble } from "./motion";',
      "const ball = new THREE.Mesh();",
      "wobble(ball, 2);",
    ].join("\n");
    const motion = [
      "export function wobble(target, amount) {",
      "  target.position.y += amount;",
      "  const inner = (target) => target.scale.x;",
      "}",
    ].join("\n");

    const found = await usages({ "src/main.js": main, "src/motion.ts": motion }, { file: "src/main.js", ...at(main, "new THREE.Mesh") });

    expect(lines(found)).toEqual([
      "src/main.js:2 (top level) made here, held as ball",
      "src/main.js:3 (top level) passed to wobble()",
      "src/motion.ts:1 wobble receives it as target",
      "src/motion.ts:2 wobble changes position.y",
    ]);
  });

  it("follows a field across its class", async () => {
    const code = [
      "class Lamp {",
      "  constructor() {",
      "    this.bulb = new THREE.Mesh();",
      "    this.other = new THREE.Mesh();",
      "  }",
      "  update(time) {",
      "    this.bulb.material.emissiveIntensity = time;",
      "    this.other.visible = false;",
      "  }",
      "}",
    ].join("\n");

    const found = await usages({ "src/lamp.js": code }, { file: "src/lamp.js", ...at(code, "new THREE.Mesh") });

    expect(lines(found)).toEqual([
      "src/lamp.js:3 Lamp.constructor made here, held as this.bulb",
      "src/lamp.js:7 Lamp.update sets material.emissiveIntensity",
    ]);
  });

  it("follows a JSX element through its ref, into useFrame", async () => {
    const code = [
      "function Spinner() {",
      "  const meshRef = useRef();",
      "  useFrame((state, delta) => {",
      "    meshRef.current.rotation.x += delta;",
      "  });",
      "  return (",
      "    <mesh ref={meshRef} position={[0, 1, 0]}>",
      "      <boxGeometry />",
      "    </mesh>",
      "  );",
      "}",
    ].join("\n");

    const found = await usages({ "src/Spinner.jsx": code }, { file: "src/Spinner.jsx", ...at(code, "<mesh") });

    expect(lines(found)).toEqual([
      "src/Spinner.jsx:4 useFrame callback changes rotation.x (every frame)",
      "src/Spinner.jsx:7 Spinner made here",
    ]);
    expect(found.holders).toEqual(["meshRef.current"]);
  });

  it("keeps to the name's own reach: another variable of the same name is another object", async () => {
    const code = [
      "const mesh = new THREE.Mesh();",
      "mesh.position.x = 1;",
      "function elsewhere(mesh) {",
      "  mesh.position.x = 2;",
      "}",
      "function local() {",
      "  const mesh = 5;",
      "  return mesh;",
      "}",
      "function uses() {",
      "  mesh.visible = false;",
      "}",
    ].join("\n");

    const found = await usages({ "src/a.js": code }, { file: "src/a.js", ...at(code, "new THREE.Mesh") });

    expect(found.usages.map((usage) => usage.line)).toEqual([1, 2, 11]);
  });

  it("follows another name for the same object, and says where it ends up", async () => {
    const code = [
      "const hero = new THREE.Mesh();",
      "const same = hero;",
      "same.scale.setScalar(2);",
      "const list = [hero];",
      "group.remove(hero);",
      "hero.geometry.dispose();",
    ].join("\n");

    const found = await usages({ "src/a.js": code }, { file: "src/a.js", ...at(code, "new THREE.Mesh") });

    expect(lines(found)).toEqual([
      "src/a.js:1 (top level) made here, held as hero",
      "src/a.js:2 (top level) also called same, held as same",
      "src/a.js:3 (top level) calls scale.setScalar()",
      "src/a.js:4 (top level) put in an array",
      "src/a.js:5 (top level) removed from group",
      "src/a.js:6 (top level) calls geometry.dispose()",
    ]);
  });

  it("reads a script written in a page", async () => {
    const page = [
      "<!doctype html>",
      '<script type="module">',
      "const orb = new THREE.Mesh();",
      "orb.position.z = -3;",
      "</script>",
    ].join("\n");

    const found = await usages({ "index.html": page }, { file: "index.html", line: 3, column: 13 });

    expect(lines(found)).toEqual(["index.html:3 (top level) made here, held as orb", "index.html:4 (top level) sets position.z"]);
  });

  it("says so when nothing makes an object there, or the file can't be read", async () => {
    expect(await findUsages({ file: "src/a.js", line: 1 }, async () => "const a = 1;")).toMatchObject({ status: "not_found" });
    expect(await findUsages({ file: "src/gone.js", line: 1 }, async () => null)).toMatchObject({
      status: "not_found",
      reason: "src/gone.js couldn't be read.",
    });
  });
});
