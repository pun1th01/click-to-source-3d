import * as THREE from "three";

/**
 * How many segments a curved geometry needs, from how big it is on screen.
 *
 * A curve is drawn as straight edges. Once each edge is a few pixels long, more of
 * them look the same and only cost triangles: a sphere 40 pixels across looks no
 * different at 16 segments than at 128, which has 64 times the triangles. So the
 * recommendation is the count that keeps each edge about EDGE_PX long at the size
 * the object is drawn now. It is a rule of thumb, and it changes with the camera:
 * an object seen up close needs more.
 */

/** About how long, in pixels, an edge of a curve can be before it shows. */
export const EDGE_PX = 8;

/** What a geometry setting does, as far as cost and looks go. */
export type SegmentKind =
  /** Segments around a full circle, such as a sphere's width or a cylinder's sides. */
  | "around"
  /** Segments around half a circle, such as a sphere's height. */
  | "half"
  /** Segments around a tube's thickness. */
  | "tube"
  /** A torus knot's length, which winds around several times. */
  | "knot"
  /** A capsule's ends. */
  | "cap"
  /** Along something straight: a box's or a plane's sides, a cylinder's height. */
  | "flat"
  /** A polyhedron's subdivision level. */
  | "detail";

const KINDS: Record<string, Record<string, SegmentKind>> = {
  SphereGeometry: { widthSegments: "around", heightSegments: "half" },
  CylinderGeometry: { radialSegments: "around", heightSegments: "flat" },
  ConeGeometry: { radialSegments: "around", heightSegments: "flat" },
  CapsuleGeometry: { radialSegments: "around", capSegments: "cap", heightSegments: "flat" },
  CircleGeometry: { segments: "around" },
  RingGeometry: { thetaSegments: "around", phiSegments: "flat" },
  LatheGeometry: { segments: "around" },
  TorusGeometry: { tubularSegments: "around", radialSegments: "tube" },
  TorusKnotGeometry: { tubularSegments: "knot", radialSegments: "tube" },
  BoxGeometry: { widthSegments: "flat", heightSegments: "flat", depthSegments: "flat" },
  PlaneGeometry: { widthSegments: "flat", heightSegments: "flat" },
  IcosahedronGeometry: { detail: "detail" },
  OctahedronGeometry: { detail: "detail" },
  DodecahedronGeometry: { detail: "detail" },
  TetrahedronGeometry: { detail: "detail" },
};

/** What a geometry's setting is, or null for one that doesn't change its cost. */
export function segmentKind(geometryType: string, param: string): SegmentKind | null {
  return KINDS[geometryType]?.[param] ?? null;
}

const roundUp = (value: number, step: number) => Math.ceil(value / step) * step;

/** Segments to go around a circle this many pixels across. */
function aroundFor(diameterPx: number): number {
  return Math.min(128, Math.max(8, roundUp((Math.PI * diameterPx) / EDGE_PX, 4)));
}

/**
 * The value a setting needs at this size on screen.
 *
 * `tubeShare` is a torus's tube as a share of its whole width, for "tube" settings.
 * `bent` says something moves the vertices, such as a displacement map, when a flat
 * side needs segments to bend.
 */
export function recommendedValue(
  kind: SegmentKind,
  diameterPx: number,
  options: { tubeShare?: number; bent?: boolean } = {}
): number {
  switch (kind) {
    case "around":
      return aroundFor(diameterPx);
    case "half":
      return Math.max(6, aroundFor(diameterPx) / 2);
    case "cap":
      return Math.max(2, Math.round(aroundFor(diameterPx) / 4));
    case "tube":
      return Math.max(6, Math.min(64, roundUp((Math.PI * diameterPx * (options.tubeShare ?? 0.3)) / EDGE_PX, 2)));
    case "knot":
      return Math.min(512, Math.max(32, roundUp((Math.PI * diameterPx * 3) / EDGE_PX, 8)));
    case "flat":
      return options.bent ? Math.min(256, Math.max(1, Math.round(diameterPx / EDGE_PX))) : 1;
    case "detail":
      // A polyhedron's (detail + 1) subdivisions give about five edges each around it.
      return Math.min(6, Math.max(0, Math.ceil((Math.PI * diameterPx) / (5 * EDGE_PX)) - 1));
  }
}

/** Why the recommended value is what it is, in a few words. */
export function recommendationReason(kind: SegmentKind, value: number, diameterPx: number, bent = false): string {
  const size = `${Math.round(diameterPx)} px`;
  if (kind === "flat") {
    return bent
      ? `${value} lets the surface bend smoothly at ${size} on screen`
      : "flat sides need no more unless something bends them";
  }
  return `${value} is smooth at ${size} on screen`;
}

export type Advice = {
  recommended: number;
  reason: string;
  level: "ok" | "heavy";
};

/**
 * How a value compares with what it needs. Fewer segments than recommended is left
 * alone: a faceted look is often on purpose. Much more is heavy.
 */
export function adviceFor(
  kind: SegmentKind,
  value: number,
  diameterPx: number,
  options: { tubeShare?: number; bent?: boolean } = {}
): Advice {
  const recommended = recommendedValue(kind, diameterPx, options);
  const reason = recommendationReason(kind, recommended, diameterPx, options.bent);
  const heavy = kind === "flat" ? value > Math.max(recommended * 2, recommended + 3) : value > recommended * 1.5 && value - recommended >= 4;
  const detailHeavy = kind === "detail" && value > recommended + 1;
  return { recommended, reason, level: heavy || detailHeavy ? "heavy" : "ok" };
}

const sphere = new THREE.Sphere();
const center = new THREE.Vector3();
const instanceMatrix = new THREE.Matrix4();

/**
 * How many pixels across an object is drawn now: its bounding sphere, projected by
 * the camera onto a canvas this many pixels tall. One instance of an InstancedMesh
 * when it says which. Null when it can't be told, as when it is behind the camera.
 */
export function screenDiameter(
  object: THREE.Object3D,
  camera: THREE.Camera,
  heightPx: number,
  instanceId: number | null = null
): number | null {
  const geometry = (object as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
  if (!geometry) {
    return null;
  }
  geometry.boundingSphere ?? geometry.computeBoundingSphere();
  if (!geometry.boundingSphere) {
    return null;
  }

  object.updateWorldMatrix(true, false);
  const world = object.matrixWorld.clone();
  const instanced = object as THREE.InstancedMesh;
  if (instanced.isInstancedMesh && instanceId !== null && instanceId < instanced.count) {
    instanced.getMatrixAt(instanceId, instanceMatrix);
    world.multiply(instanceMatrix);
  }
  sphere.copy(geometry.boundingSphere).applyMatrix4(world);
  center.copy(sphere.center);

  camera.updateMatrixWorld();
  if ((camera as THREE.OrthographicCamera).isOrthographicCamera) {
    const ortho = camera as THREE.OrthographicCamera;
    const viewHeight = (ortho.top - ortho.bottom) / ortho.zoom;
    return viewHeight > 0 ? ((2 * sphere.radius) / viewHeight) * heightPx : null;
  }

  const perspective = camera as THREE.PerspectiveCamera;
  if (!perspective.isPerspectiveCamera) {
    return null;
  }
  const inView = center.applyMatrix4(perspective.matrixWorldInverse);
  const distance = -inView.z;
  if (distance <= 0) {
    return null;
  }
  // Closer than its own size: it fills the view.
  if (distance <= sphere.radius) {
    return heightPx;
  }
  const visibleHeight = 2 * distance * Math.tan(THREE.MathUtils.degToRad(perspective.fov) / 2) / perspective.zoom;
  return Math.min(heightPx * 4, ((2 * sphere.radius) / visibleHeight) * heightPx);
}
