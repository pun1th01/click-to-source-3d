import type * as THREE from "three";
import {
  DEVICE_STATE_EVENT,
  DEVICE_USAGE_EVENT,
  SLOW_FRAME_MS,
  type DeviceState,
  type PageGpu,
  type SceneUsage,
} from "@click-to-source-3d/shared";
import { measureObject, type HotChannel } from "@click-to-source-3d/core/devtools";
import type { Discovery } from "./discovery.js";

/** How often the scene is measured. A traversal of the scene, so not every frame. */
const MEASURE_MS = 1500;
/** Sent again at least this often, so a dev server that restarted hears soon. */
const RESEND_MS = 10_000;
/** Frames remembered for frame time. */
const FRAME_SAMPLES = 60;
/** A pause longer than this means the app stopped drawing, not that a frame was slow. */
const IDLE_MS = 500;

/**
 * Frame time from the app's own frames: the median gap between the last few. A
 * median, so one hitch while a texture uploads doesn't read as a slow scene, and
 * null when the app isn't drawing steadily, since an app that only draws when
 * something changes has gaps that say nothing about speed.
 */
export function frameTimeOf(times: readonly number[], now: number): number | null {
  if (times.length < 10 || now - times[times.length - 1] > IDLE_MS) {
    return null;
  }
  const gaps: number[] = [];
  for (let index = 1; index < times.length; index++) {
    gaps.push(times[index] - times[index - 1]);
  }
  gaps.sort((a, b) => a - b);
  const median = gaps[Math.floor(gaps.length / 2)];
  return median > IDLE_MS ? null : Math.round(median * 10) / 10;
}

/** The graphics card the browser draws with, as WebGL names it, and what it allows. */
export function pageGpuOf(renderer: THREE.WebGLRenderer): PageGpu {
  let name: string | null = null;
  try {
    const gl = renderer.getContext?.() as WebGLRenderingContext | undefined;
    const info = gl?.getExtension("WEBGL_debug_renderer_info");
    name = info ? String(gl!.getParameter(info.UNMASKED_RENDERER_WEBGL)) : gl ? String(gl.getParameter(gl.RENDERER)) : null;
  } catch {
    // A renderer without a WebGL context, such as WebGPU's.
  }
  const maxTextureSize = (renderer as { capabilities?: { maxTextureSize?: number } }).capabilities?.maxTextureSize;
  return {
    renderer: name,
    maxTextureSize: typeof maxTextureSize === "number" ? maxTextureSize : null,
    devicePixelRatio: renderer.getPixelRatio?.() ?? globalThis.devicePixelRatio ?? 1,
  };
}

/** What a scene uses, measured. */
export function usageOf(scene: THREE.Object3D, frameMs: number | null): SceneUsage {
  const cost = measureObject(scene);
  let largest: SceneUsage["largestTexture"] = null;
  for (const texture of cost?.textures ?? []) {
    if (texture.width !== null && texture.height !== null) {
      if (!largest || texture.width * texture.height > largest.width * largest.height) {
        largest = { width: texture.width, height: texture.height };
      }
    }
  }
  return {
    triangles: cost?.triangles ?? 0,
    drawCalls: cost?.drawCalls ?? 0,
    textureBytes: cost?.textureBytes ?? 0,
    geometryBytes: cost?.geometryBytes ?? 0,
    largestTexture: largest,
    frameMs,
  };
}

/**
 * Measures the scene now and then, and keeps what the dev server read about the
 * computer. The measurements go to the dev server, which gives them to an AI
 * assistant with the computer's specs; the Device tab reads both from here.
 */
export class SceneMonitor {
  state: DeviceState | null = null;
  usage: SceneUsage | null = null;
  private readonly frames: number[] = [];
  private readonly listeners = new Set<() => void>();
  private sent = "";
  private sentAt = 0;
  /** Vite's socket is down: a send now would only log an error, and is left for later. */
  private disconnected = false;

  constructor(
    private readonly discovery: Discovery,
    private readonly hot: HotChannel | null
  ) {
    hot?.on(DEVICE_STATE_EVENT, (data) => {
      this.state = data as DeviceState;
      this.changed();
    });
    hot?.on("vite:ws:disconnect", () => {
      this.disconnected = true;
    });
    // A dev server that came back has forgotten the scene: tell it again straight away.
    hot?.on("vite:ws:connect", () => {
      this.disconnected = false;
      this.sent = "";
    });
    // Cheap: one number into an array, on every frame.
    discovery.onFrame(() => {
      this.frames.push(performance.now());
      if (this.frames.length > FRAME_SAMPLES) {
        this.frames.shift();
      }
    });
    setInterval(() => this.measure(), MEASURE_MS);
  }

  get enabled(): boolean {
    return this.state?.enabled !== false;
  }

  /** Calls back whenever the computer or the usage changes. Returns an unsubscribe. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Measures the scene, and tells the dev server when anything changed. */
  measure(): void {
    if (!this.enabled || (typeof document !== "undefined" && document.hidden)) {
      return;
    }
    try {
      this.measureNow();
    } catch {
      // Something in the scene couldn't be measured this time.
    }
  }

  private measureNow(): void {
    const view = this.discovery.primary();
    const scene = view?.scene();
    if (!view || !scene) {
      return;
    }

    const usage = usageOf(scene, frameTimeOf(this.frames, performance.now()));
    const gpu = pageGpuOf(view.renderer);
    const changed = JSON.stringify(usage) !== JSON.stringify(this.usage);
    this.usage = usage;

    const payload = JSON.stringify({ usage, gpu });
    const now = performance.now();
    if (this.hot && !this.disconnected && (payload !== this.sent || now - this.sentAt > RESEND_MS)) {
      try {
        this.hot.send(DEVICE_USAGE_EVENT, { usage, gpu });
        this.sent = payload;
        this.sentAt = now;
      } catch {
        // The dev server is away; it hears the next one.
      }
    }
    if (changed) {
      this.changed();
    }
  }

  /** Frames are taking longer than a smooth frame rate allows, on this computer, now. */
  get slow(): boolean {
    return this.usage?.frameMs != null && this.usage.frameMs > SLOW_FRAME_MS;
  }

  private changed(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}
