import { DEVICE_PATH, describeDevice, describeUsage, slowFrameWarning, type DeviceState } from "@click-to-source-3d/shared";
import { getJson, type DevServerOptions } from "./devServer.js";

/**
 * The computer the app runs on and what the scene uses there, from the dev server,
 * which reads the hardware and hears the page's measurements. No limits: the
 * assistant knows the machine, and judges for itself how far to go.
 */
export async function getDeviceInfo(options: DevServerOptions): Promise<Record<string, unknown>> {
  const state = (await getJson(options, DEVICE_PATH)) as unknown as DeviceState;

  if (!state.enabled) {
    return { status: "disabled", reason: "Reading this computer is turned off in the Vite config (device: false)." };
  }
  if (!state.device) {
    return {
      status: "reading",
      hint: "The dev server is still reading this computer's hardware. Try again in a moment.",
    };
  }

  const warning = slowFrameWarning(state.usage);
  return {
    status: "ready",
    summary: [describeDevice(state), state.usage ? describeUsage(state.usage) : "The scene hasn't been measured yet: it is measured while the app is open in a browser."].join(" "),
    device: state.device,
    drawsWith: state.gpu,
    drawsWithConfirmed: state.gpuConfirmed,
    browser: state.page,
    usage: state.usage,
    ...(warning ? { slowFrames: warning } : {}),
  };
}

/**
 * For the end of any tool's answer, when frames are slow on this computer: the
 * assistant hears it after the change that caused it, without having to ask. A fact
 * about the machine now, not a limit. Quick, and silent on any failure, since it
 * rides along with another tool's answer.
 */
export async function slowFramesWarning(options: DevServerOptions): Promise<string | null> {
  try {
    const state = (await getJson({ ...options, timeoutMs: 1000 }, DEVICE_PATH)) as unknown as DeviceState;
    return slowFrameWarning(state.usage);
  } catch {
    return null;
  }
}
