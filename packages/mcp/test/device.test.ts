import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { DeviceSpecs, DeviceState } from "@click-to-source-3d/shared";
import { getDeviceInfo, slowFramesWarning } from "../src/device.js";

const GB = 1024 ** 3;
const device: DeviceSpecs = {
  platform: "win32",
  cpu: { model: "AMD Ryzen 3 3250U with Radeon Graphics", threads: 4 },
  memory: { totalBytes: 14 * GB, freeBytes: 7 * GB },
  gpus: [{ name: "AMD Radeon(TM) Graphics", vramBytes: 2 * GB, integrated: true }],
};
const usage = (frameMs: number | null) => ({
  triangles: 900_000,
  drawCalls: 4,
  textureBytes: 0,
  geometryBytes: 0,
  largestTexture: null,
  frameMs,
});
const ready = (frameMs: number | null): DeviceState => ({
  enabled: true,
  device,
  gpu: device.gpus[0],
  gpuConfirmed: true,
  page: { renderer: "ANGLE (AMD …)", maxTextureSize: 16384, devicePixelRatio: 1 },
  usage: usage(frameMs),
});

let server: Server | null = null;

/** A dev server that answers the device endpoint with this state. */
async function devServer(state: DeviceState | "broken"): Promise<string> {
  server = createServer((request, response) => {
    if (request.url === "/__cts/device" && state !== "broken") {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(state));
    } else {
      response.statusCode = 500;
      response.end("{}");
    }
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
}

afterEach(async () => {
  if (server) {
    await new Promise((resolve) => server!.close(resolve));
  }
  server = null;
});

describe("get_device_info", () => {
  // No limits, no tier: the machine and the scene, for the assistant to judge.
  it("gives the computer, the card the browser draws with, and what the scene uses", async () => {
    const origin = await devServer(ready(16));

    const answer = await getDeviceInfo({ origin });

    expect(answer).toMatchObject({ status: "ready", drawsWith: { name: "AMD Radeon(TM) Graphics" }, drawsWithConfirmed: true, usage: { triangles: 900_000 } });
    expect(answer.summary).toContain("This computer: AMD Ryzen 3 3250U with Radeon Graphics (4 threads)");
    expect(answer.summary).toContain("The scene now: 900,000 triangles");
    expect(answer).not.toHaveProperty("slowFrames");
    expect(answer).not.toHaveProperty("limits");
  });

  it("says when frames are slow", async () => {
    const origin = await devServer(ready(80));
    expect((await getDeviceInfo({ origin })).slowFrames).toContain("Frames now take 80 ms");
  });

  it("says when the hardware is still being read, or reading it is off", async () => {
    const reading = await devServer({ ...ready(null), device: null });
    expect(await getDeviceInfo({ origin: reading })).toMatchObject({ status: "reading" });
    await new Promise((resolve) => server!.close(resolve));

    server = null;
    const off = await devServer({ ...ready(null), device: null, enabled: false });
    expect(await getDeviceInfo({ origin: off })).toMatchObject({ status: "disabled" });
  });
});

describe("the warning on every other tool's answer", () => {
  it("is there only while frames are slow", async () => {
    const slow = await devServer(ready(80));
    expect(await slowFramesWarning({ origin: slow })).toContain("under 13 a second");
    await new Promise((resolve) => server!.close(resolve));

    // 900,000 triangles on a small laptop, drawing smoothly: not for the plugin to judge.
    server = null;
    const smooth = await devServer(ready(16));
    expect(await slowFramesWarning({ origin: smooth })).toBeNull();
  });

  it("is nothing when the dev server can't say", async () => {
    const broken = await devServer("broken");
    expect(await slowFramesWarning({ origin: broken })).toBeNull();
    expect(await slowFramesWarning({ origin: "http://127.0.0.1:9" })).toBeNull();
  });
});
