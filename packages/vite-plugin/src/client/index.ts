import type * as THREE from "three";
import {
  connectBridgeOverHot,
  setBridgeScene,
  type HotChannel,
} from "@click-to-source-3d/core/devtools";
import { AgentLink } from "./agentLink.js";
import { SceneMonitor } from "./sceneMonitor.js";
import { freezer } from "./freeze.js";
import { Discovery, type R3FRoots } from "./discovery.js";
import { Inspector } from "./inspector.js";

/**
 * The inspector the Vite plugin injects into every page it serves in dev.
 *
 * Bundled into one file with everything it needs except three itself, which
 * comes from the application so that both share one copy. It is started by a
 * small virtual module the plugin writes, which hands it Vite's HMR channel
 * and, when the project uses R3F, R3F's registry of canvases.
 */

// What the plugin's transform adds calls to, in the application's own modules.
export {
  ctsCall,
  ctsEnter,
  ctsLeave,
  ctsLoadAsync,
  ctsNew,
  ctsOnLoad,
  ctsSite,
  ctsVia,
} from "@click-to-source-3d/core/devtools";

export type DevtoolsOptions = {
  inspector: boolean;
  bridge: boolean;
  hotkey: string;
  button: boolean;
};

export function startDevtools(setup: {
  hot?: HotChannel | null;
  r3fRoots?: R3FRoots | undefined;
  options: DevtoolsOptions;
}): void {
  // A worker can reach this too, through a module it shares with the page. It has
  // no page to inspect, and the recording functions above work without any of this.
  if (typeof document === "undefined") {
    return;
  }

  const global = globalThis as { __CTS_DEVTOOLS__?: unknown };

  // Once per page. The virtual module can be evaluated again by HMR; a second
  // inspector would draw a second toggle and answer every key twice.
  if (global.__CTS_DEVTOOLS__) {
    return;
  }

  const { options } = setup;
  const hot = setup.hot ?? null;
  // Before the app's own code asks for its first frame, so Freeze can hold them all.
  freezer.install();

  const discovery = new Discovery(setup.r3fRoots ?? null);
  discovery.install();

  // Before the inspector, whose first act can be to tell the server what is
  // pointed at, and the server only listens to a page that has said hello.
  const agent = options.bridge && hot ? new AgentLink(discovery, hot) : null;
  if (agent && hot) {
    connectBridgeOverHot(hot, agent.answer);
  }

  // Measures the scene, for the Device tab and an assistant, who also hears the computer's specs.
  const monitor = options.bridge && hot ? new SceneMonitor(discovery, hot) : null;

  let inspector: Inspector | null = null;
  if (options.inspector) {
    inspector = new Inspector(discovery, { hotkey: options.hotkey, button: options.button }, hot, agent, monitor);
    const mount = () => inspector!.mount();
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", mount, { once: true });
    } else {
      mount();
    }
  }

  if (agent) {
    // The bridge answers about the main canvas. Re-attached only when the
    // scene or camera actually changes: each attach advances the bridge's
    // generation counter, which an agent reads as "the scene was replaced".
    let attached: { scene: THREE.Object3D; camera: THREE.Camera } | null = null;
    const sync = () => {
      const view = discovery.primary();
      const scene = view?.scene() ?? null;
      const camera = view?.camera() ?? null;
      if (scene === attached?.scene && camera === attached?.camera) {
        return;
      }
      attached = scene && camera ? { scene, camera } : null;
      setBridgeScene(attached);
    };
    discovery.onView(sync);
    // three announces a renderer from its constructor, before R3F has given
    // the root a camera, so the first sync usually finds nothing. Until one
    // succeeds, try again after every frame: an assistant asking right after
    // a reload would otherwise be told there is no scene for up to a second.
    discovery.onFrame(() => {
      if (!attached) {
        sync();
      }
    });
    setInterval(sync, 1000);
  }

  global.__CTS_DEVTOOLS__ = {
    options,
    ...(inspector?.api() ?? {}),
  };
}
