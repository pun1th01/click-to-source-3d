import { otherGpus, SLOW_FRAME_MS, type DeviceState, type SceneUsage } from "@click-to-source-3d/shared";
import { h } from "./dom.js";
import { formatBytes, formatCount } from "./format.js";

export type DeviceTabProps = {
  state: DeviceState | null;
  usage: SceneUsage | null;
};

/**
 * The Device tab: this computer, the graphics card the browser draws with, and what
 * the scene uses on it. An AI assistant is given the same, and judges from it.
 */
export function deviceTab(props: DeviceTabProps): Array<Node> {
  const { state, usage } = props;

  if (state?.enabled === false) {
    return [h("div", { class: "note", text: "Reading this computer is turned off in the plugin's options." })];
  }
  if (!state?.device) {
    return [h("div", { class: "note", text: "Reading this computer's processor, memory and graphics card…" })];
  }

  const { device, gpu } = state;
  const grid = (rows: Array<[string, string, string?]>) =>
    h(
      "div",
      { class: "detail-grid" },
      rows.flatMap(([key, value, attribute]) => [
        h("div", { class: "k", text: key }),
        h("div", { class: "mono", text: value, attrs: attribute ? { [attribute]: "" } : {} }),
      ])
    );

  const graphics: Array<[string, string, string?]> = [];
  if (gpu) {
    graphics.push([
      state.gpuConfirmed ? "draws with" : "graphics",
      `${gpu.name}${gpu.integrated ? " · built in" : gpu.vramBytes ? ` · ${formatBytes(gpu.vramBytes)}` : ""}`,
      "data-cts-gpu",
    ]);
  } else if (state.page?.renderer) {
    graphics.push(["draws with", state.page.renderer, "data-cts-gpu"]);
  } else {
    graphics.push(["graphics", "couldn't be read", "data-cts-gpu"]);
  }
  for (const other of otherGpus(device, gpu)) {
    graphics.push(["also", `${other.name} · not used by the browser`]);
  }

  const machine = h("div", { class: "section", attrs: { "data-cts-device": "" } }, [
    h("div", { class: "section-title", text: "This computer" }),
    grid([
      ["processor", `${device.cpu.model} · ${device.cpu.threads} threads`],
      ["memory", formatBytes(device.memory.totalBytes)],
      ...graphics,
      ...(state.page?.maxTextureSize ? [["largest texture", `${state.page.maxTextureSize} px allowed`] as [string, string]] : []),
    ]),
  ]);

  const scene = h("div", { class: "section", attrs: { "data-cts-usage-numbers": "" } }, [
    h("div", { class: "section-title", text: "The scene" }),
    usage
      ? grid([
          ["triangles", formatCount(usage.triangles)],
          ["draw calls", formatCount(usage.drawCalls)],
          ["textures", formatBytes(usage.textureBytes)],
          ...(usage.largestTexture
            ? [["largest", `${usage.largestTexture.width}×${usage.largestTexture.height}`] as [string, string]]
            : []),
          ["geometry", formatBytes(usage.geometryBytes)],
          [
            "frame time",
            usage.frameMs === null ? "shows while the scene is drawing" : `${Math.round(usage.frameMs)} ms · ${Math.round(1000 / usage.frameMs)} a second`,
            "data-cts-frame-time",
          ],
        ])
      : h("div", { class: "note", text: "Measuring the scene…" }),
  ]);

  const slow = usage?.frameMs != null && usage.frameMs > SLOW_FRAME_MS;
  return [
    ...(slow
      ? [
          h("div", {
            class: "note bad",
            attrs: { role: "status", "data-cts-slow": "" },
            text: "Frames are slow on this computer: the scene is more than it draws smoothly.",
          }),
        ]
      : []),
    machine,
    scene,
    h("div", {
      class: "hint",
      text: "An AI assistant connected over MCP is told this computer's specs and what the scene uses, so it can keep the scene to what this machine handles.",
    }),
  ];
}
