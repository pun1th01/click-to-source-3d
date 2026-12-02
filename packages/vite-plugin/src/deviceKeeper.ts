import { matchGpu, type DeviceReport, type DeviceSpecs, type DeviceState, type PageGpu, type SceneUsage } from "@click-to-source-3d/shared";

/** A number from a page, or null when it isn't a sensible one. */
function count(value: unknown, max = 1e12): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max ? value : null;
}

/**
 * A page's measurements, as far as they can be believed. Anything that sends this
 * event has passed the same check as the bridge, but it is still a message from a
 * browser, so every field is checked and bounded.
 */
export function readReport(data: unknown): DeviceReport | null {
  const raw = data as { usage?: Record<string, unknown>; gpu?: Record<string, unknown> } | null;
  const usage = raw?.usage;
  if (!usage || typeof usage !== "object") {
    return null;
  }
  const triangles = count(usage.triangles);
  const drawCalls = count(usage.drawCalls);
  const textureBytes = count(usage.textureBytes);
  const geometryBytes = count(usage.geometryBytes);
  if (triangles === null || drawCalls === null || textureBytes === null || geometryBytes === null) {
    return null;
  }
  const largest = usage.largestTexture as { width?: unknown; height?: unknown } | null | undefined;
  const width = count(largest?.width, 1e6);
  const height = count(largest?.height, 1e6);
  const gpu = raw?.gpu ?? {};

  return {
    usage: {
      triangles,
      drawCalls,
      textureBytes,
      geometryBytes,
      largestTexture: width !== null && height !== null ? { width, height } : null,
      frameMs: count(usage.frameMs, 60_000),
    },
    gpu: {
      renderer: typeof gpu.renderer === "string" ? gpu.renderer.slice(0, 200) : null,
      maxTextureSize: count(gpu.maxTextureSize, 1e6),
      devicePixelRatio: count(gpu.devicePixelRatio, 16) ?? 1,
    },
  };
}

/**
 * The computer and the latest measurements from the page.
 *
 * The computer is read once, in the background, when the dev server starts. Pages
 * are told about it, and told again when the page says which graphics card it
 * draws with. Measurements change all the time and are only kept, for the MCP server.
 */
export class DeviceKeeper {
  private device: DeviceSpecs | null = null;
  private pageGpu: PageGpu | null = null;
  private usage: SceneUsage | null = null;
  private announced = "";

  constructor(
    readonly enabled: boolean,
    private readonly broadcast: (state: DeviceState) => void
  ) {}

  /** Starts reading the computer. */
  start(read: () => Promise<DeviceSpecs>): void {
    if (!this.enabled) {
      return;
    }
    void read().then(
      (device) => {
        this.device = device;
        this.announce();
      },
      () => undefined
    );
  }

  /** A page's measurements arrived. */
  report(data: unknown): void {
    const report = readReport(data);
    if (!report || !this.enabled) {
      return;
    }
    this.usage = report.usage;
    this.pageGpu = report.gpu;
    this.announce();
  }

  /** The computer, without the measurements: what pages are sent. */
  forPage(): DeviceState {
    if (!this.enabled) {
      return { device: null, gpu: null, gpuConfirmed: false, page: null, usage: null, enabled: false };
    }
    const matched = this.device ? matchGpu(this.device.gpus, this.pageGpu?.renderer ?? null) : null;
    return {
      device: this.device,
      gpu: matched ?? this.device?.gpus[0] ?? null,
      gpuConfirmed: matched !== null,
      page: this.pageGpu,
      usage: null,
      enabled: true,
    };
  }

  /** Everything, with the scene's latest measurements. */
  state(): DeviceState {
    return { ...this.forPage(), usage: this.enabled ? this.usage : null };
  }

  /** Tells pages, if what they are shown changed. */
  private announce(): void {
    const state = this.forPage();
    const key = JSON.stringify(state);
    if (key !== this.announced) {
      this.announced = key;
      this.broadcast(state);
    }
  }
}
