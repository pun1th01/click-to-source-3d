import { describe, expect, it } from "vitest";
import {
  describeDevice,
  describeUsage,
  isIntegratedGpu,
  matchGpu,
  slowFrameWarning,
  type DeviceSpecs,
  type GpuSpec,
  type SceneUsage,
} from "../src/index.js";

const GB = 1024 ** 3;
const MB = 1024 ** 2;

const card = (name: string, vramGb: number | null): GpuSpec => ({
  name,
  vramBytes: vramGb === null ? null : vramGb * GB,
  integrated: isIntegratedGpu(name),
});
const laptop: DeviceSpecs = {
  platform: "win32",
  cpu: { model: "AMD Ryzen 3 3250U with Radeon Graphics", threads: 4 },
  memory: { totalBytes: 14 * GB, freeBytes: 7 * GB },
  gpus: [card("AMD Radeon(TM) Graphics", 2)],
};
const usage = (over: Partial<SceneUsage> = {}): SceneUsage => ({
  triangles: 3678,
  drawCalls: 4,
  textureBytes: 2 * MB,
  geometryBytes: 0.5 * MB,
  largestTexture: { width: 1024, height: 512 },
  frameMs: 16.7,
  ...over,
});

describe("which graphics cards are built in", () => {
  it.each([
    ["AMD Radeon(TM) Graphics", true],
    ["Intel(R) UHD Graphics 620", true],
    ["Intel(R) Iris(R) Xe Graphics", true],
    ["AMD Radeon Vega 8 Graphics", true],
    ["Apple M1", true],
    ["Apple M2 Max", false],
    ["NVIDIA GeForce RTX 3050 Laptop GPU", false],
    ["AMD Radeon RX 6700 XT", false],
    ["Intel(R) Arc(TM) A770 Graphics", false],
  ])("%s: %s", (name, integrated) => {
    expect(isIntegratedGpu(name)).toBe(integrated);
  });
});

describe("the card the browser draws with", () => {
  const two = [card("NVIDIA GeForce RTX 3050 Laptop GPU", 4), card("AMD Radeon(TM) Graphics", 0.5)];

  // A laptop with two cards usually runs the browser on the built-in one.
  it("is found in WebGL's wrapped name for it", () => {
    expect(matchGpu(two, "ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)")?.name).toBe("AMD Radeon(TM) Graphics");
    expect(matchGpu(two, "ANGLE (NVIDIA, NVIDIA GeForce RTX 3050 Laptop GPU (0x000025A2) Direct3D11 vs_5_0 ps_5_0, D3D11)")?.name).toBe(
      "NVIDIA GeForce RTX 3050 Laptop GPU"
    );
  });

  it("is nothing when the browser hides it or names another", () => {
    expect(matchGpu(two, null)).toBeNull();
    expect(matchGpu(two, "WebKit WebGL")).toBeNull();
  });
});

describe("the computer in a sentence, for an assistant", () => {
  it("names the processor, the memory and the graphics card, and what kind it is", () => {
    expect(describeDevice({ device: laptop, gpu: laptop.gpus[0], gpuConfirmed: true, page: { renderer: null, maxTextureSize: 16384, devicePixelRatio: 1 } })).toBe(
      "This computer: AMD Ryzen 3 3250U with Radeon Graphics (4 threads); 14 GB of memory; " +
        "AMD Radeon(TM) Graphics, built into the processor, sharing system memory, which the browser draws with; " +
        "textures up to 16384 px a side allowed."
    );
  });

  it("says which card the browser isn't using, on a machine with two", () => {
    const two = { ...laptop, gpus: [card("NVIDIA GeForce RTX 3070", 8), card("Intel(R) UHD Graphics 630", null)] };

    const sentence = describeDevice({ device: two, gpu: two.gpus[1], gpuConfirmed: true, page: null });
    expect(sentence).toContain("Intel(R) UHD Graphics 630, built into the processor, sharing system memory, which the browser draws with");
    expect(sentence).toContain("also NVIDIA GeForce RTX 3070, which the browser isn't using");
    expect(describeDevice({ device: two, gpu: two.gpus[0], gpuConfirmed: false, page: null })).toContain(
      "NVIDIA GeForce RTX 3070, a separate card with 8 GB of its own memory;"
    );
  });

  it("falls back to the browser's name for the card, or says it couldn't be read", () => {
    expect(describeDevice({ device: { ...laptop, gpus: [] }, gpu: null, gpuConfirmed: false, page: { renderer: "Apple GPU", maxTextureSize: null, devicePixelRatio: 2 } })).toContain(
      "the browser draws with Apple GPU"
    );
    expect(describeDevice({ device: { ...laptop, gpus: [] }, gpu: null, gpuConfirmed: false, page: null })).toContain("couldn't be read");
  });
});

// The state reaches the MCP server as JSON: the card is a copy, never the same object.
it("doesn't name the card the browser uses twice, after a trip through JSON", () => {
  const copy = JSON.parse(JSON.stringify({ device: laptop, gpu: laptop.gpus[0], gpuConfirmed: true, page: null }));
  expect(describeDevice(copy)).not.toContain("also");
});

describe("what the scene uses, in a sentence", () => {
  it("has every number and the frame time", () => {
    expect(describeUsage(usage())).toBe(
      "The scene now: 3,678 triangles, 4 draw calls, 2 MB of textures, the largest 1024×512, 1 MB of geometry. A frame takes 17 ms, about 60 a second."
    );
    expect(describeUsage(usage({ frameMs: null, largestTexture: null }))).toContain("Frame time isn't known");
  });
});

// No limits: only a fact about the machine now.
describe("slow frames", () => {
  it("are said only when frames take longer than 33 ms", () => {
    expect(slowFrameWarning(usage({ frameMs: 16.7 }))).toBeNull();
    expect(slowFrameWarning(usage({ frameMs: null }))).toBeNull();
    expect(slowFrameWarning(null)).toBeNull();
    expect(slowFrameWarning(usage({ frameMs: 80 }))).toContain("Frames now take 80 ms on this computer, under 13 a second");
  });
});
