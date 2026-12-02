/**
 * The computer the app runs on, and what the scene uses on it.
 *
 * The dev server runs on the developer's own computer, so it reads the hardware
 * itself: the processor, the memory, and each graphics card with its memory. The
 * page adds what the browser sees: which of those cards it actually draws with,
 * and the largest texture it allows. It also measures the scene: triangles, draw
 * calls, memory, and how long a frame takes.
 *
 * An AI assistant is given all of it, so that while it writes the scene it knows
 * the machine it runs on and what the scene already costs there, and can judge for
 * itself how far to go. Nothing here sets limits: the only warning is a fact, that
 * frames have become slow.
 */

/** A graphics card, as the operating system reports it. */
export type GpuSpec = {
  name: string;
  /** Its own memory. Null when unknown. A built-in card shares the system's. */
  vramBytes: number | null;
  /** Built into the processor, sharing system memory. */
  integrated: boolean;
};

/** The computer the dev server runs on. */
export type DeviceSpecs = {
  platform: string;
  cpu: { model: string; threads: number };
  memory: { totalBytes: number; freeBytes: number };
  /** Every graphics card found, the most capable first. Empty when none could be read. */
  gpus: GpuSpec[];
};

/** What the browser reports about drawing, from the page. */
export type PageGpu = {
  /** WebGL's name for the graphics card the browser draws with, when the browser shares it. */
  renderer: string | null;
  /** The largest texture the browser allows, in pixels a side. */
  maxTextureSize: number | null;
  devicePixelRatio: number;
};

/** What the scene uses, as the page measures it. Memory in bytes. */
export type SceneUsage = {
  triangles: number;
  drawCalls: number;
  textureBytes: number;
  geometryBytes: number;
  /** The largest texture in the scene. */
  largestTexture: { width: number; height: number } | null;
  /** Milliseconds a frame takes, from the app's own frames. Null when it isn't drawing steadily. */
  frameMs: number | null;
};

/** The page's measurements, as the dev server keeps them. */
export type DeviceReport = {
  usage: SceneUsage;
  gpu: PageGpu;
};

/** What the device endpoint answers, and the Device tab shows. */
export type DeviceState = {
  device: DeviceSpecs | null;
  /** The card the browser draws with, matched to the system's, or the most capable. */
  gpu: GpuSpec | null;
  /** Whether `gpu` is the browser's own, rather than a guess at it. */
  gpuConfirmed: boolean;
  page: PageGpu | null;
  usage: SceneUsage | null;
  /** False when the developer turned it off. */
  enabled: boolean;
};

/** The dev-server endpoint with the device and the scene's usage. */
export const DEVICE_PATH = "/__cts/device";
/** The page's measurements, sent over Vite's HMR socket. */
export const DEVICE_USAGE_EVENT = "cts:device:usage";
/** The device, sent to every page whenever it changes. */
export const DEVICE_STATE_EVENT = "cts:device:state";

/** A frame slower than this is a frame rate under 30, which feels slow. */
export const SLOW_FRAME_MS = 33;

const MB = 1024 * 1024;
const GB = 1024 * MB;

const ROUGHLY_INTEGRATED =
  /\b(intel(?!.*\barc\b)|uhd|iris|hd graphics|radeon\(tm\) graphics|radeon graphics|vega \d+ graphics|adreno|mali|powervr|apple m\d(?!\s*(pro|max|ultra)))/i;

/** Whether a graphics card's name is one built into a processor. */
export function isIntegratedGpu(name: string): boolean {
  // Apple's Pro, Max and Ultra chips share memory, but draw like a separate card.
  if (/apple m\d+\s*(pro|max|ultra)/i.test(name)) {
    return false;
  }
  return ROUGHLY_INTEGRATED.test(name);
}

/** Words of a graphics card's name that tell cards apart: "geforce rtx 3050 laptop gpu". */
function keyWords(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/\(r\)|\(tm\)|angle|direct3d\d*|vs_\d_\d|ps_\d_\d|d3d\d+|opengl|vulkan|metal|0x[0-9a-f]+/g, " ")
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1 && !["inc", "corporation", "corp", "graphics", "gpu", "laptop", "series", "renderer"].includes(word));
}

/**
 * The card the browser draws with, of those the system has. A laptop with two
 * usually runs the browser on the built-in one, and that is the one that matters.
 * Matched by the words of the browser's name for it, which is often wrapped:
 * "ANGLE (NVIDIA, NVIDIA GeForce RTX 3050 Laptop GPU Direct3D11 vs_5_0 ps_5_0, D3D11)".
 */
export function matchGpu(gpus: GpuSpec[], renderer: string | null): GpuSpec | null {
  if (!renderer || gpus.length === 0) {
    return null;
  }
  const seen = new Set(keyWords(renderer));
  let best: { gpu: GpuSpec; score: number } | null = null;
  for (const gpu of gpus) {
    const words = keyWords(gpu.name);
    const score = words.filter((word) => seen.has(word)).length / Math.max(words.length, 1);
    if (score > 0.5 && (!best || score > best.score)) {
      best = { gpu, score };
    }
  }
  return best?.gpu ?? null;
}

const gigabytes = (bytes: number) => `${Math.round((bytes / GB) * 10) / 10} GB`;
const megabytes = (bytes: number) => `${Math.round(bytes / MB).toLocaleString("en-US")} MB`;
const count = (n: number) => Math.round(n).toLocaleString("en-US");

/**
 * The machine's other graphics cards, besides the one given. By name: the state
 * reaches pages and the MCP server as JSON, where it is never the same object.
 */
export function otherGpus(device: DeviceSpecs | null, gpu: GpuSpec | null): GpuSpec[] {
  const all = device?.gpus ?? [];
  const index = gpu ? all.findIndex((other) => other.name === gpu.name && other.vramBytes === gpu.vramBytes) : -1;
  return all.filter((_, at) => at !== index);
}

/** The machine in a sentence, for an assistant. */
export function describeDevice(state: Pick<DeviceState, "device" | "gpu" | "gpuConfirmed" | "page">): string {
  const { device, gpu, page } = state;
  const parts: string[] = [];
  if (device) {
    parts.push(`${device.cpu.model} (${device.cpu.threads} threads)`, `${gigabytes(device.memory.totalBytes)} of memory`);
  }
  if (gpu) {
    const kind = gpu.integrated
      ? "built into the processor, sharing system memory"
      : gpu.vramBytes
        ? `a separate card with ${gigabytes(gpu.vramBytes)} of its own memory`
        : "a separate card";
    parts.push(`${gpu.name}, ${kind}${state.gpuConfirmed ? ", which the browser draws with" : ""}`);
  } else if (page?.renderer) {
    parts.push(`the browser draws with ${page.renderer}`);
  } else {
    parts.push("a graphics card that couldn't be read");
  }
  const others = otherGpus(device, gpu);
  if (others.length > 0) {
    parts.push(`also ${others.map((other) => other.name).join(", ")}, which the browser isn't using`);
  }
  if (page?.maxTextureSize) {
    parts.push(`textures up to ${page.maxTextureSize} px a side allowed`);
  }
  return `This computer: ${parts.join("; ")}.`;
}

/** What the scene uses, in a sentence. */
export function describeUsage(usage: SceneUsage): string {
  const texture = usage.largestTexture ? `, the largest ${usage.largestTexture.width}×${usage.largestTexture.height}` : "";
  const frame =
    usage.frameMs === null
      ? "Frame time isn't known: the app isn't drawing steadily."
      : `A frame takes ${Math.round(usage.frameMs)} ms, about ${Math.round(1000 / usage.frameMs)} a second.`;
  return (
    `The scene now: ${count(usage.triangles)} triangles, ${count(usage.drawCalls)} draw calls, ` +
    `${megabytes(usage.textureBytes)} of textures${texture}, ${megabytes(usage.geometryBytes)} of geometry. ${frame}`
  );
}

/**
 * A fact worth interrupting for: frames have become slow on this machine. Not a
 * limit someone chose, but what the machine is doing now. Null when they aren't.
 */
export function slowFrameWarning(usage: SceneUsage | null): string | null {
  if (!usage || usage.frameMs === null || usage.frameMs <= SLOW_FRAME_MS) {
    return null;
  }
  return (
    `Frames now take ${Math.round(usage.frameMs)} ms on this computer, under ${Math.round(1000 / usage.frameMs)} a second, ` +
    "so the scene is more than it draws smoothly. Look at what changed last: geometry, textures, lights and " +
    "shadows, or a shader. get_device_info has the machine and what the scene uses."
  );
}
