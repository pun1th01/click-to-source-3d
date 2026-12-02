import { describe, expect, it, vi } from "vitest";
import { DeviceKeeper, readReport } from "../src/deviceKeeper.js";
import {
  detectDevice,
  mergeGpus,
  parseLspci,
  parseMacDisplays,
  parseNvidiaSmi,
  parseWindowsRegistry,
} from "../src/device.js";

const GB = 1024 ** 3;
const MB = 1024 ** 2;

/** Each system's own tool, as it really prints. */
describe("reading the graphics cards", () => {
  it("from nvidia-smi, in MiB", () => {
    expect(parseNvidiaSmi("NVIDIA GeForce RTX 3050 Laptop GPU, 4096\r\nNVIDIA RTX A2000, 6138\n")).toEqual([
      { name: "NVIDIA GeForce RTX 3050 Laptop GPU", vramBytes: 4 * GB, integrated: false },
      { name: "NVIDIA RTX A2000", vramBytes: 6138 * MB, integrated: false },
    ]);
  });

  it("from the Windows registry, matching each name to its memory", () => {
    const key = "HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}";
    const names = [
      "",
      `${key}\\0000`,
      "    DriverDesc    REG_SZ    AMD Radeon(TM) Graphics",
      "",
      `${key}\\0001`,
      "    DriverDesc    REG_SZ    NVIDIA GeForce RTX 3050 Laptop GPU",
      "",
      `${key}\\0002`,
      "    DriverDesc    REG_SZ    Microsoft Remote Display Adapter",
      "",
      "End of search: 3 match(es) found.",
    ].join("\r\n");
    const memory = [
      `${key}\\0000`,
      "    HardwareInformation.qwMemorySize    REG_QWORD    0x20000000",
      `${key}\\0001`,
      "    HardwareInformation.qwMemorySize    REG_QWORD    0x100000000",
    ].join("\r\n");

    expect(parseWindowsRegistry(names, memory)).toEqual([
      { name: "AMD Radeon(TM) Graphics", vramBytes: 512 * MB, integrated: true },
      { name: "NVIDIA GeForce RTX 3050 Laptop GPU", vramBytes: 4 * GB, integrated: false },
    ]);
  });

  it("from macOS, where Apple's chips report no memory of their own", () => {
    const json = JSON.stringify({
      SPDisplaysDataType: [
        { _name: "Apple M2 Pro", sppci_model: "Apple M2 Pro", sppci_cores: "19" },
        { _name: "AMD Radeon Pro 5500M", sppci_model: "AMD Radeon Pro 5500M", spdisplays_vram: "8 GB" },
        { _name: "Intel UHD Graphics 630", sppci_model: "Intel UHD Graphics 630", spdisplays_vram_shared: "1536 MB" },
      ],
    });

    expect(parseMacDisplays(json)).toEqual([
      { name: "Apple M2 Pro", vramBytes: null, integrated: false },
      { name: "AMD Radeon Pro 5500M", vramBytes: 8 * GB, integrated: false },
      { name: "Intel UHD Graphics 630", vramBytes: null, integrated: true },
    ]);
    expect(parseMacDisplays("not json")).toEqual([]);
  });

  it("from lspci on Linux, by the name people know", () => {
    const text = [
      "00:02.0 VGA compatible controller: Intel Corporation TigerLake-LP GT2 [Iris Xe Graphics] (rev 01)",
      "01:00.0 3D controller: NVIDIA Corporation GA107M [GeForce RTX 3050 Mobile] (rev a1)",
      "00:1f.3 Audio device: Intel Corporation Tiger Lake-LP Smart Sound Technology Audio Controller (rev 20)",
    ].join("\n");

    expect(parseLspci(text)).toEqual([
      { name: "Intel Iris Xe Graphics", vramBytes: null, integrated: true },
      { name: "NVIDIA GeForce RTX 3050 Mobile", vramBytes: null, integrated: false },
    ]);
  });

  it("puts NVIDIA's own memory figures on the card the system named, separate cards first", () => {
    const merged = mergeGpus(
      [
        { name: "Intel Iris Xe Graphics", vramBytes: null, integrated: true },
        { name: "NVIDIA GeForce RTX 3050 Mobile", vramBytes: null, integrated: false },
      ],
      [{ name: "NVIDIA GeForce RTX 3050 Laptop GPU", vramBytes: 4 * GB, integrated: false }]
    );

    // "RTX 3050 Mobile" and "RTX 3050 Laptop GPU" are one card, named twice.
    expect(merged).toEqual([
      { name: "NVIDIA GeForce RTX 3050 Mobile", vramBytes: 4 * GB, integrated: false },
      { name: "Intel Iris Xe Graphics", vramBytes: null, integrated: true },
    ]);
  });
});

describe("this computer", () => {
  // Whatever it is: the test only asks that what it says is sensible, and quick.
  it("is read once, with its processor and memory", async () => {
    const started = Date.now();
    const device = await detectDevice();

    expect(device.cpu.threads).toBeGreaterThan(0);
    expect(device.cpu.model.length).toBeGreaterThan(0);
    expect(device.memory.totalBytes).toBeGreaterThan(256 * MB);
    expect(Array.isArray(device.gpus)).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect((await detectDevice()).cpu).toEqual(device.cpu);
  }, 15_000);
});

describe("the page's measurements", () => {
  const good = {
    usage: { triangles: 1200, drawCalls: 3, textureBytes: 4096, geometryBytes: 2048, largestTexture: { width: 512, height: 256 }, frameMs: 16.6 },
    gpu: { renderer: "ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)", maxTextureSize: 16384, devicePixelRatio: 1.25 },
  };

  it("are taken when they make sense", () => {
    expect(readReport(good)).toEqual(good);
  });

  // A message from a browser, checked like one.
  it.each([
    ["nothing", null],
    ["no usage", { gpu: good.gpu }],
    ["a negative count", { ...good, usage: { ...good.usage, triangles: -1 } }],
    ["a string count", { ...good, usage: { ...good.usage, drawCalls: "3" } }],
    ["an endless count", { ...good, usage: { ...good.usage, textureBytes: Infinity } }],
  ])("are refused with %s", (_label, data) => {
    expect(readReport(data)).toBeNull();
  });

  it("drop a field that doesn't, and cut a long name", () => {
    const report = readReport({
      usage: { ...good.usage, frameMs: "slow", largestTexture: { width: -5, height: 2 } },
      gpu: { renderer: "x".repeat(500), maxTextureSize: "big" },
    })!;

    expect(report.usage.frameMs).toBeNull();
    expect(report.usage.largestTexture).toBeNull();
    expect(report.gpu.renderer).toHaveLength(200);
    expect(report.gpu.maxTextureSize).toBeNull();
    expect(report.gpu.devicePixelRatio).toBe(1);
  });
});

describe("what the dev server keeps about the computer", () => {
  const device = {
    platform: "win32",
    cpu: { model: "AMD Ryzen 3 3250U with Radeon Graphics", threads: 4 },
    memory: { totalBytes: 14 * GB, freeBytes: 7 * GB },
    gpus: [
      { name: "NVIDIA GeForce RTX 3050 Laptop GPU", vramBytes: 4 * GB, integrated: false },
      { name: "AMD Radeon(TM) Graphics", vramBytes: 2 * GB, integrated: true },
    ],
  };
  const report = {
    usage: { triangles: 900_000, drawCalls: 5, textureBytes: 0, geometryBytes: 0, largestTexture: null, frameMs: 20 },
    gpu: {},
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("tells pages about the computer once it is read, and again only when that changes", async () => {
    const broadcast = vi.fn();
    const keeper = new DeviceKeeper(true, broadcast);
    keeper.start(async () => device);
    await settle();

    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast.mock.calls[0][0]).toMatchObject({ enabled: true, gpu: { name: "NVIDIA GeForce RTX 3050 Laptop GPU" }, gpuConfirmed: false });

    // The first report says what the browser allows, which is news.
    keeper.report(report);
    expect(broadcast).toHaveBeenCalledTimes(2);

    // New measurements alone aren't.
    keeper.report({ ...report, usage: { ...report.usage, triangles: 1000 } });
    expect(broadcast).toHaveBeenCalledTimes(2);

    // The page saying which card it draws with is.
    keeper.report({ ...report, gpu: { renderer: "ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)" } });
    expect(broadcast).toHaveBeenCalledTimes(3);
    expect(broadcast.mock.calls[2][0]).toMatchObject({ gpu: { name: "AMD Radeon(TM) Graphics" }, gpuConfirmed: true });
  });

  it("keeps the scene's latest measurements, with no limits", async () => {
    const keeper = new DeviceKeeper(true, () => undefined);
    keeper.start(async () => device);
    await settle();
    keeper.report(report);

    const state = keeper.state();
    expect(state.usage?.triangles).toBe(900_000);
    expect(Object.keys(state).sort()).toEqual(["device", "enabled", "gpu", "gpuConfirmed", "page", "usage"]);
  });

  it("does nothing when turned off", async () => {
    const broadcast = vi.fn();
    const read = vi.fn(async () => device);
    const keeper = new DeviceKeeper(false, broadcast);
    keeper.start(read);
    keeper.report(report);

    expect(read).not.toHaveBeenCalled();
    expect(keeper.state()).toEqual({ device: null, gpu: null, gpuConfirmed: false, page: null, usage: null, enabled: false });
  });
});
