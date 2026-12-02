import * as THREE from "three";
import type { LiveValue } from "@click-to-source-3d/shared";

/**
 * An object's values as they change, frame by frame.
 *
 * Code that animates a scene changes values every frame: a position, a rotation, a
 * shader's time, a velocity kept in `userData`. Clicking an object shows a moment;
 * a bug that comes from a value computed each frame shows over time. So the values
 * are read after every frame the app draws, and the last few seconds kept, for the
 * panel to show which change and between what, and for an assistant to ask.
 *
 * Only plain properties are read, never through a getter, which could do anything.
 */

/** How long a history is kept. */
const KEEP_MS = 4000;
/** At most this many values are watched on one object. */
const MAX_VALUES = 80;
/** How many points a graph has. */
const GRAPH_POINTS = 40;

const position = new THREE.Vector3();
const quaternion = new THREE.Quaternion();
const scale = new THREE.Vector3();
const matrix = new THREE.Matrix4();

/** A property's own value, without running a getter. */
function own(object: object | null | undefined, key: string): unknown {
  if (!object) {
    return undefined;
  }
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

/** A value as numbers: a number, a boolean, a colour as its hex, a vector as its parts. */
function numbersOf(name: string, value: unknown, into: Array<[string, number]>): void {
  if (typeof value === "number" && Number.isFinite(value)) {
    into.push([name, value]);
  } else if (typeof value === "boolean") {
    into.push([name, value ? 1 : 0]);
  } else if (value && typeof value === "object") {
    const shaped = value as { isColor?: boolean; isVector2?: boolean; isVector3?: boolean; isVector4?: boolean; isEuler?: boolean };
    if (shaped.isColor) {
      into.push([name, (value as THREE.Color).getHex()]);
    } else if (shaped.isVector2 || shaped.isVector3 || shaped.isVector4 || shaped.isEuler) {
      for (const axis of ["x", "y", "z", "w"]) {
        // An Euler keeps its angles as _x, _y and _z behind getters that only read them.
        const part = shaped.isEuler ? own(value, `_${axis}`) : own(value, axis);
        if (typeof part === "number") {
          into.push([`${name}.${axis}`, part]);
        }
      }
    }
  }
}

/**
 * Every value of an object worth watching, by the name code would use for it:
 * its transform, where it is in the world, one instance's placement, its
 * materials' numbers and uniforms, morph targets, and what `userData` keeps.
 */
export function readValues(object: THREE.Object3D, instanceId: number | null = null): Array<[string, number]> {
  const values: Array<[string, number]> = [];
  // Each part on its own: a strange material or a proxy in userData costs only its own values.
  const part = (read: () => void) => {
    try {
      read();
    } catch {
      // Not readable now; the rest still are.
    }
  };
  readTransform(object, instanceId, values, part);
  return values.slice(0, MAX_VALUES);
}

/** Longest a name from the scene, such as a userData key from a model's extras, is kept. */
const MAX_NAME = 64;
const shortName = (name: string) => (name.length > MAX_NAME ? `${name.slice(0, MAX_NAME)}…` : name);

function readTransform(
  object: THREE.Object3D,
  instanceId: number | null,
  values: Array<[string, number]>,
  part: (read: () => void) => void
): void {

  part(() => {
    for (const key of ["position", "rotation", "scale"] as const) {
      numbersOf(key, own(object, key), values);
    }
    values.push(["visible", object.visible ? 1 : 0]);
  });
  part(() => {
    object.getWorldPosition(position);
    numbersOf("world position", position, values);
  });

  part(() => {
    const instanced = object as THREE.InstancedMesh;
    if (instanced.isInstancedMesh && instanceId !== null && instanceId < instanced.count) {
      instanced.getMatrixAt(instanceId, matrix);
      matrix.decompose(position, quaternion, scale);
      numbersOf(`instance ${instanceId} position`, position, values);
      numbersOf(`instance ${instanceId} scale`, scale, values);
    }
  });

  part(() => {
    const light = object as THREE.Light;
    if (light.isLight) {
      numbersOf("intensity", own(light, "intensity"), values);
      numbersOf("color", own(light, "color"), values);
    }
  });

  part(() => {
    const material = own(object, "material") as THREE.Material | THREE.Material[] | undefined;
    const materials = Array.isArray(material) ? material.slice(0, 3) : material ? [material] : [];
    materials.forEach((entry, index) =>
      part(() => {
        const prefix = Array.isArray(material) ? `material[${index}]` : "material";
        for (const key of ["opacity", "emissiveIntensity", "roughness", "metalness", "color", "emissive"]) {
          numbersOf(`${prefix}.${key}`, own(entry, key), values);
        }
        const uniforms = own(entry, "uniforms") as Record<string, { value?: unknown }> | undefined;
        for (const [key, uniform] of Object.entries(uniforms ?? {}).slice(0, 24)) {
          numbersOf(`${prefix}.uniforms.${shortName(key)}.value`, own(uniform, "value"), values);
        }
      })
    );
  });

  part(() => {
    const influences = own(object, "morphTargetInfluences");
    if (Array.isArray(influences)) {
      influences.slice(0, 8).forEach((value, index) => numbersOf(`morphTargetInfluences[${index}]`, value, values));
    }
  });

  part(() => {
    const userData = own(object, "userData");
    if (userData && typeof userData === "object") {
      for (const key of Object.keys(userData).filter((key) => !key.startsWith("__cts")).slice(0, 12)) {
        numbersOf(`userData.${shortName(key)}`, own(userData, key), values);
      }
    }
  });
}

/**
 * Whether a line found using the object writes a value: `changes rotation.y` writes
 * rotation.y, and `calls position.set()` writes position.x. Plain comparison of text,
 * since a value's name can come from a model and hold any character.
 */
export function writesValue(what: string, name: string): boolean {
  const parent = name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : null;
  // The value itself, or all of what it is part of, set or changed, or a method called on either.
  const writes = (token: string, candidate: string) =>
    token === `sets ${candidate}` ||
    token === `changes ${candidate}` ||
    (token.startsWith(`calls ${candidate}.`) && token.endsWith("()") && !token.slice(`calls ${candidate}.`.length, -2).includes("."));
  return what.split(", ").some((token) => writes(token, name) || (parent !== null && writes(token, parent)));
}

/** Whether a value's name is a colour, shown as #rrggbb. */
export const isColorValue = (name: string) => /(^|\.)(color|emissive)$/.test(name);

/** A value as a person reads it. */
export function valueText(name: string, value: number): string {
  if (isColorValue(name)) {
    return `#${Math.round(value).toString(16).padStart(6, "0")}`;
  }
  if (name === "visible") {
    return value ? "true" : "false";
  }
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)));
}

/** Evenly spaced points from a longer list, the last always included. */
function thin(values: number[], points: number): number[] {
  if (values.length <= points) {
    return values.slice();
  }
  return Array.from({ length: points }, (_, index) => values[Math.round((index * (values.length - 1)) / (points - 1))]);
}

/** One object's values, as frames go by. */
export class LiveWatch {
  private readonly history = new Map<string, number[]>();
  private readonly times: number[] = [];

  constructor(
    readonly object: THREE.Object3D,
    readonly instanceId: number | null = null
  ) {}

  /** Reads every value now. Called after each frame. */
  sample(now = performance.now()): void {
    this.times.push(now);
    let drop = 0;
    while (drop < this.times.length - 1 && now - this.times[drop] > KEEP_MS) {
      drop++;
    }
    this.times.splice(0, drop);

    const seen = new Set<string>();
    for (const [name, value] of readValues(this.object, this.instanceId)) {
      seen.add(name);
      let list = this.history.get(name);
      if (!list) {
        // A value that appeared partway, as userData can: as if it had been this all along.
        list = new Array(this.times.length - 1).fill(value);
        this.history.set(name, list);
      }
      list.push(value);
      list.splice(0, Math.max(0, list.length - this.times.length));
    }
    for (const name of [...this.history.keys()]) {
      if (!seen.has(name)) {
        this.history.delete(name);
      }
    }
  }

  get frames(): number {
    return this.times.length;
  }

  /** How long the history covers. */
  get seconds(): number {
    return this.times.length > 1 ? (this.times[this.times.length - 1] - this.times[0]) / 1000 : 0;
  }

  /** Every value watched, with whether it changed. */
  values(points = GRAPH_POINTS): LiveValue[] {
    return [...this.history].map(([name, list]) => {
      let min = Infinity;
      let max = -Infinity;
      for (const value of list) {
        min = Math.min(min, value);
        max = Math.max(max, value);
      }
      return { name, last: list[list.length - 1], min, max, changing: max !== min, samples: thin(list, points) };
    });
  }
}

/** A small graph of a value over time, as an SVG line. */
export function sparkline(samples: number[], width = 90, height = 18): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  svg.setAttribute("class", "spark");
  const min = Math.min(...samples);
  const max = Math.max(...samples);
  const span = max - min || 1;
  const points = samples
    .map((value, index) => {
      const x = samples.length > 1 ? (index / (samples.length - 1)) * width : 0;
      const y = height - 1 - ((value - min) / span) * (height - 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  const line = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
  line.setAttribute("points", points);
  svg.append(line);
  return svg;
}
