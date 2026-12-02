import {
  AGENT_REPORT_PATH,
  AGENT_SELECTION_EVENT,
  AGENT_STATE_EVENT,
  BRIDGE_HELLO_EVENT,
  BRIDGE_QUERY_EVENT,
  BRIDGE_QUERY_PATH,
  BRIDGE_REPLY_EVENT,
  MCP_SETUP_PATH,
  USAGES_PATH,
  type UsagesRequest,
  DEVICE_PATH,
  DEVICE_STATE_EVENT,
  DEVICE_USAGE_EVENT,
  OPEN_IN_EDITOR_PATH,
  READ_FILE_PATH,
  WRITE_FILE_PATH,
} from "@click-to-source-3d/shared";
import type { BridgeQuery } from "@click-to-source-3d/shared";
import launchEditor from "launch-editor";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentHub } from "./agentHub.js";
import { DeviceKeeper } from "./deviceKeeper.js";
import { detectDevice } from "./device.js";
import { BridgeHub } from "./bridgeHub.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createFilter, type Plugin, type ResolvedConfig, type UserConfig, type UserConfigExport, type ViteDevServer } from "vite";
import {
  BodyTooLargeError,
  checkCaller,
  isLoopbackAddress,
  makeHostCheck,
  readBodyText,
  readProjectFile,
  DEFAULT_ALLOWED_EXTENSIONS,
  handleFileRequest,
  handleOpenRequest,
  type FileRequestOptions,
} from "./middleware.js";
import { mcpSetupStatus, turnOnMcp } from "./mcpSetup.js";
import { announceDevServer } from "./registry.js";
import { relativeFile, stampSource } from "./stampSource.js";
import { parseSource } from "./trace/facts.js";
import { findUsages } from "./trace/usages.js";
import { isThreeBuild, MAX_MODULE_SIZE, ProjectIndex } from "./trace/project.js";

const TRAILING_SLASHES = new RegExp("/+$");

const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;
const JSX_FILE = /\.[jt]sx$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;

/**
 * Modules that are not part of the page, or not code at all. A worker has no
 * scene to inspect, and the rest are served as text or as a URL.
 */
const SKIPPED_QUERY = /(^|&)(worker|sharedworker|worker_file|raw|url|inline|html-proxy)(&|=|$)/;

/** A `<script type="module">` written in a page, as Vite serves it. */
const PAGE_SCRIPT = /\.html?\?html-proxy&index=\d+\.js$/;

/** `<script src="...">` with no `type="module"`. */
const CLASSIC_SCRIPT = /<script\b(?![^>]*\btype=["']?module)[^>]*\bsrc=["']?([^"'\s>]+)/gi;

/**
 * Hands over renderers made before the inspector has loaded. A classic script runs
 * ahead of every module script, and with no hook there for three to find, it would
 * announce its renderer to nobody.
 */
const EARLY_HOOK = `(function(){var h=window.__THREE_DEVTOOLS__||(window.__THREE_DEVTOOLS__=new EventTarget()),e=window.__CTS_EARLY_RENDERERS__=[];h.addEventListener("observe",function(v){var d=v.detail;if(d&&(d.isWebGLRenderer||d.isRenderer))e.push(d)})})();`;

/**
 * Anything in a module that could matter to the record of where objects come
 * from. A file with none of this can't make an object, or call what does.
 */
const MAY_NEED_TRACING = /\bnew\s+[\w$.]|\.clone\s*\(|\.(load|parse)(Async)?\s*\(|\bimport\b/;

/** Writes a JSON reply. */
function sendJsonReply(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Content-Length", Buffer.byteLength(body));
  response.end(body);
}

/**
 * Reads a JSON object from a POST, runs a handler, and writes the JSON result.
 *
 * Anything that isn't a POST of a JSON object is answered here, and so is a
 * handler that throws. These run outside any request handling of Vite's own, so
 * an error that escaped would be an unhandled rejection, which stops the dev
 * server: a POST of `null` used to do exactly that.
 */
async function handleBridgePost(
  request: IncomingMessage,
  response: ServerResponse,
  handler: (body: Record<string, unknown>) => unknown | Promise<unknown>
): Promise<void> {
  try {
    if (request.method !== "POST") {
      response.setHeader("Allow", "POST");
      sendJsonReply(response, 405, { error: "Method not allowed" });
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse((await readBodyText(request)) || "{}");
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        // The rest of the body was never read, so the connection can't carry another request.
        response.setHeader("Connection", "close");
      }
      sendJsonReply(
        response,
        error instanceof BodyTooLargeError ? 413 : 400,
        { error: error instanceof BodyTooLargeError ? "Request body too large" : "Invalid JSON body" }
      );
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendJsonReply(response, 400, { error: "The body must be a JSON object" });
      return;
    }

    sendJsonReply(response, 200, await handler(body as Record<string, unknown>));
  } catch (error) {
    if (!response.headersSent) {
      sendJsonReply(response, 500, { error: `Internal error: ${(error as Error)?.message ?? "unknown"}` });
    }
  }
}

/** A position in a file, as a request names one: 1-based, finite. */
function positionOf(value: unknown): { file: string; line: number; column?: number } | null {
  const raw = value as { file?: unknown; line?: unknown; column?: unknown } | null;
  if (typeof raw?.file !== "string" || raw.file.length === 0 || raw.file.length > 1024) {
    return null;
  }
  if (!Number.isInteger(raw.line) || (raw.line as number) < 1) {
    return null;
  }
  const column = Number.isInteger(raw.column) && (raw.column as number) >= 1 ? (raw.column as number) : undefined;
  return { file: raw.file, line: raw.line as number, ...(column !== undefined ? { column } : {}) };
}

/** A request for an object's uses, or null when it isn't one. */
function usagesRequestOf(body: Record<string, unknown>): UsagesRequest | null {
  const made = positionOf(body);
  if (!made) {
    return null;
  }
  const frames = Array.isArray(body.frames)
    ? (body.frames as unknown[]).slice(0, 32).flatMap((frame) => {
        const raw = frame as { name?: unknown; calledAt?: unknown } | null;
        if (typeof raw?.name !== "string") {
          return [];
        }
        const calledAt = positionOf(raw.calledAt);
        return [{ name: raw.name.slice(0, 200), ...(calledAt ? { calledAt } : {}) }];
      })
    : undefined;
  return { ...made, ...(frames ? { frames } : {}) };
}

/** A question for a page, as the bridge endpoint accepts it, or null when it isn't one. */
function bridgeRequestOf(body: Record<string, unknown>): {
  query: BridgeQuery;
  pageId?: number;
  timeoutMs: number;
} | null {
  const query = body.query as { kind?: unknown } | null | undefined;
  if (typeof query !== "object" || query === null || typeof query.kind !== "string") {
    return null;
  }
  const pageId = Number.isInteger(body.pageId) ? (body.pageId as number) : undefined;
  // A page answers in milliseconds; a caller can't make the server hold a request open for long.
  const asked = typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs) ? body.timeoutMs : 5000;
  return { query: query as BridgeQuery, pageId, timeoutMs: Math.min(Math.max(asked, 100), 30_000) };
}

export type ClickToSourceOptions = {
  /**
   * File extensions the editor may read and write. Replaces the default set
   * rather than extending it. Defaults to DEFAULT_ALLOWED_EXTENSIONS.
   */
  allowedExtensions?: string[];
  /**
   * Extra browser origins permitted to call the endpoints, beyond the dev
   * server's own. Defaults to none.
   */
  allowedOrigins?: string[];
  /**
   * Record where every three.js object comes from, so file, function and line
   * never have to be written by hand. In JSX, each host element is stamped into
   * `userData.__ctsSource`. In plain code, on its way to a browser from the dev
   * server, calls are added around what makes objects, and the records are kept
   * apart from the objects; `false` turns off everything that touches your code.
   *
   * Emitted paths are always relative to the Vite root, in dev as well as in
   * a build. The panel displays whatever it resolves, so an absolute path
   * would put the developer's home directory on screen in every screenshot
   * and shared session.
   *
   * On by default. `true` stamps in dev only. `"always"` also stamps
   * production builds — not the default, and not merely to save bytes: a stamp
   * names a source file
   * and the component that produced it, so shipping one publishes your
   * project's file layout and internal component names to every visitor, with
   * no user-facing benefit, since the overlay that reads these is not in a
   * production bundle.
   *
   * Stamping needs JSX still to be present when this plugin's transform runs.
   * @vitejs/plugin-react performs no JSX transform of its own — it configures
   * Vite's, which runs later — so either plugin order stamps identically. A
   * React plugin that does compile JSX in a "pre" transform of its own would
   * consume it first if listed first; the transform below warns when it finds
   * a .jsx/.tsx file with no JSX left in it.
   */
  stampSource?: boolean | "always";
  /**
   * Files to leave exactly as they are: glob patterns relative to the Vite root,
   * or regular expressions, as Vite's own `createFilter` takes them. Their objects
   * show no source.
   *
   * For code that has to stay as written, such as a function turned into text with
   * `toString()` and run somewhere else, like an inline worker.
   */
  exclude?: string | RegExp | Array<string | RegExp>;
  /**
   * Serve the read, write and bridge endpoints to callers beyond this
   * machine.
   *
   * Off by default. The endpoints read and write files under the project
   * root, and a request with no Origin header is allowed because a local
   * non-browser client could edit those files directly anyway. Started with
   * `vite --host`, the same request can arrive from the network, where that
   * reasoning does not apply. Turn this on only on a network you control.
   */
  allowRemote?: boolean;
  /**
   * Open the scene bridge, letting an out-of-process client — the MCP server
   * an AI assistant runs — ask the running page about its own contents.
   *
   * On by default, dev only. The injected inspector answers over Vite's own
   * HMR websocket, which is already open, so an idle bridge costs nothing.
   */
  bridge?: boolean;
  /**
   * Read this computer's processor, memory and graphics cards, and measure what the
   * scene uses on it, for the inspector's Device tab and for an AI assistant, which
   * then knows the machine it is writing the scene for.
   *
   * On by default, dev only. `false` turns it off: nothing is read or measured.
   */
  device?: boolean;
  /**
   * Inject the inspector into every page the dev server serves: a toggle
   * button on the canvas and a keyboard shortcut that turn on inspect mode,
   * in which clicking an object shows where it came from and lets its values
   * be edited in place.
   *
   * On by default, dev only — nothing is added to a build. `false` turns it
   * off; an object configures it.
   */
  inspector?:
    | boolean
    | {
        /** Default "alt+shift+c". */
        hotkey?: string;
        /** Show the toggle button on the canvas. Default true. */
        button?: boolean;
      };
};

/**
 * Whether a package is installed where the project can import it: in a
 * node_modules beside the project or above it, as a monorepo hoists.
 */
function isInstalled(root: string, name: string): boolean {
  for (let dir = root; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, "node_modules", name, "package.json"))) {
      return true;
    }
    if (path.dirname(dir) === dir) {
      return false;
    }
  }
}

/**
 * Whether a file is a module the browser has loaded. From Vite 6 that is the client
 * environment's graph. Vite 5 has one graph for both, where a module only a server
 * render loaded has a server transform and no client one.
 */
function isLoadedByPage(server: ViteDevServer, file: string): boolean {
  type Node = { transformResult?: unknown; ssrTransformResult?: unknown };
  type Graph = { getModulesByFile(file: string): Set<Node> | undefined };
  const client = (server as unknown as { environments?: { client?: { moduleGraph?: Graph } } }).environments?.client
    ?.moduleGraph;
  if (client) {
    return (client.getModulesByFile(file)?.size ?? 0) > 0;
  }
  const nodes = (server.moduleGraph as unknown as Graph).getModulesByFile(file);
  return [...(nodes ?? [])].some((node) => node.transformResult != null || node.ssrTransformResult == null);
}

/** Reported to the MCP server, which shows it if the two disagree. */
const PLUGIN_VERSION = (createRequire(import.meta.url)("../package.json") as { version: string }).version;

const CLIENT_MODULE_ID = "virtual:click-to-source/client";
const RESOLVED_CLIENT_ID = `\0${CLIENT_MODULE_ID}`;

/**
 * The bundled inspector. Built beside this file in dist/; when this file runs
 * from src/ — under the test runner — the bundle is in the sibling dist/.
 */
const CLIENT_FILE = (() => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.join(here, "client.js"), path.join(here, "..", "dist", "client.js")];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
})();

/**
 * Serves the source read/write endpoints the Click-to-Source overlay calls.
 *
 * Dev-server only — `apply: "serve"` keeps it out of production builds.
 * Source paths in requests are resolved relative to Vite's own `root`, which
 * is also what `SourceRef.file` values are expected to be relative to.
 */
export function clickToSource(options: ClickToSourceOptions = {}): Plugin {
  let resolvedConfig: ResolvedConfig;

  const requestOptions: FileRequestOptions = {
    allowedExtensions:
      options.allowedExtensions ?? [...DEFAULT_ALLOWED_EXTENSIONS],
    allowedOrigins: options.allowedOrigins ?? [],
    allowRemote: options.allowRemote ?? false,
  };

  const stamping = options.stampSource ?? true;
  /** Whether the developer's `exclude` leaves a file to be traced. Set once the root is known. */
  let traced: (file: string) => boolean = () => true;
  const bridging = options.bridge ?? true;
  const inspector =
    options.inspector === false
      ? null
      : {
          hotkey: (typeof options.inspector === "object" && options.inspector.hotkey) || "alt+shift+c",
          button: typeof options.inspector === "object" ? options.inspector.button !== false : true,
        };
  const injecting = inspector !== null || bridging;
  const hub = new BridgeHub();
  const agents = new AgentHub((event, data) => hub.broadcast(event, data));
  const devices = new DeviceKeeper(options.device !== false, (state) => hub.broadcast(DEVICE_STATE_EVENT, state));
  let warnedAboutOrder = false;

  /** Set by each transform: resolving needs a context from Vite, and any of them will do. */
  let resolveImport: (source: string, importer: string) => Promise<string | null> = async () => null;
  const project = new ProjectIndex({
    resolve: (source, importer) => resolveImport(source, importer),
    read: (file) => readFile(file, "utf8").catch(() => null),
    relative: (file) => relativeFile(resolvedConfig.root, file.split("?")[0]),
  });
  /** Files a page loads as a classic script, where an `import` would be a syntax error. */
  const classicScripts = new Set<string>();
  /** Pages the dev server has served, as absolute paths with forward slashes. */
  const servedPages = new Set<string>();

  /**
   * Why a file may not be written from the page, or null when it may: only what the
   * browser has loaded, which is what a scene is made from. Not vite.config.js or any
   * other file Node runs, and nothing in node_modules.
   */
  const writeRefusal = (server: ViteDevServer, absolutePath: string): string | null => {
    const file = path.resolve(absolutePath).split(path.sep).join("/");
    // Vite loads a linked file under the path it leads to, and a save names the link.
    let real = file;
    try {
      real = realpathSync(absolutePath).split(path.sep).join("/");
    } catch {
      // Missing: the edit itself will say so.
    }
    const shown = relativeFile(resolvedConfig.root, file);
    const notLoaded =
      `${shown} isn't loaded by the page open in the browser, so it can't be edited from there. ` +
      "Values can be saved only in the files the running page uses; edit this one in your editor.";

    if (file.includes("/node_modules/") || real.includes("/node_modules/")) {
      return `${shown} belongs to an installed package, so it can't be edited from the page.`;
    }
    if (/\.html?$/i.test(file)) {
      return servedPages.has(file) || servedPages.has(real) ? null : notLoaded;
    }
    return isLoadedByPage(server, file) || isLoadedByPage(server, real) ? null : notLoaded;
  };

  return {
    name: "click-to-source",
    // "pre" so the transform runs before Vite's own JSX compilation, which is
    // where @vitejs/plugin-react's JSX is compiled — so with that plugin,
    // either array order works. A plugin that compiles JSX in a "pre"
    // transform of its own would need this one listed ahead of it, since Vite
    // keeps array order within a bucket; the transform warns if it finds a
    // .jsx/.tsx file with no JSX left in it.
    enforce: "pre",
    apply(_config, env) {
      // The endpoints are dev-only. The build is entered only to stamp, and
      // only when the caller opted into production stamping.
      return env.command === "serve" || stamping === "always";
    },
    config(config, env) {
      if (env.command !== "serve" || !injecting) {
        return;
      }

      // The inspector imports three, and R3F's registry when the project has
      // R3F. Vite's start-up scan reads the application's own code, and an
      // application whose code imports only R3F never names three itself —
      // so the inspector's import was discovered late, after the first page
      // had loaded, and Vite re-optimised and reloaded the page. Measured in
      // a freshly created app. Naming both up front puts them in the first
      // optimisation. Only what is installed is named, so a project without
      // R3F gets no "failed to resolve" warning.
      const root = path.resolve(config.root ?? process.cwd());
      const include = ["three", "@react-three/fiber"].filter((name) => isInstalled(root, name));
      return include.length > 0 ? { optimizeDeps: { include } } : undefined;
    },
    configResolved(config) {
      resolvedConfig = config;
      if (options.exclude !== undefined) {
        traced = createFilter(null, options.exclude, { resolve: config.root });
      }
    },
    transform(code, id, transformOptions) {
      if (!stamping) {
        return null;
      }
      const isBuild = resolvedConfig.command === "build";
      if (isBuild && stamping !== "always") {
        return null;
      }

      const [file, query] = id.split("?");

      // A dependency's code is the dependency's: its paths would be outside
      // the project and its values nothing a developer edits.
      if (id.startsWith("\0") || id.includes("/node_modules/") || !traced(file)) {
        return null;
      }
      const isPageScript = PAGE_SCRIPT.test(id);
      if (!isPageScript) {
        if (!SCRIPT_FILE.test(file) || DECLARATION_FILE.test(file)) {
          return null;
        }
        if (query && SKIPPED_QUERY.test(query)) {
          return null;
        }
      }

      // Plain three.js code is only ever recorded on its way to a browser, with
      // the inspector there to read the record. Not a build, not a server render,
      // and not a test runner, which also serves modules through Vite.
      // Vite 6 and later say where a module is going through its environment, and
      // may stop passing `ssr` one day.
      const environment = (this as { environment?: { config?: { consumer?: string } } }).environment;
      const forServer = transformOptions?.ssr === true || environment?.config?.consumer === "server";
      const tracing =
        !isBuild &&
        injecting &&
        !forServer &&
        resolvedConfig.mode !== "test" &&
        !classicScripts.has(file);
      const isJsx = JSX_FILE.test(file);
      if (!isJsx && !tracing) {
        return null;
      }

      // An empty module is a file caught mid-write by the watcher, not a
      // compiled one; there is nothing to warn about, and the next change
      // event brings the real contents.
      if (code.trim() === "") {
        return null;
      }

      if (isJsx && !warnedAboutOrder && !code.includes("<")) {
        // A .jsx file with no JSX left in it means something compiled it
        // first. @vitejs/plugin-react does not — Vite's own compilation runs
        // after this transform — but a plugin that compiles JSX itself in a
        // "pre" transform does. Silently stamping nothing is the worst
        // outcome, so say so once.
        warnedAboutOrder = true;
        this.warn(
          "click-to-source: no JSX found in " +
            id +
            ". Another plugin compiled it before click-to-source ran; list " +
            "clickToSource() first in your Vite plugins, or source stamping " +
            "will do nothing."
        );
        if (!tracing) {
          return null;
        }
      }

      const root = resolvedConfig.root;

      // Too big to be something being worked on, or a copy of three.js itself,
      // which is full of `new` and has no business being recorded.
      if (
        !tracing ||
        !MAY_NEED_TRACING.test(code) ||
        code.length > MAX_MODULE_SIZE ||
        isThreeBuild(file, code)
      ) {
        return isJsx ? stampSource(code, file, { root }) : null;
      }

      resolveImport = async (source, importer) =>
        (await this.resolve(source, importer, { skipSelf: true }))?.id ?? null;

      if (isPageScript) {
        // Vite hands over the script alone. Its lines are the page's lines, so what
        // is recorded has to say where in the page it is.
        return readFile(file, "utf8")
          .catch(() => "")
          // An HTML parser reads every line ending as \n, so that is what the script it
          // hands over has, whatever the file on disk does. Lines and columns don't change.
          .then((page) => page.replace(/\r\n?/g, "\n"))
          .then(async (page) => {
            const at = page.indexOf(code);
            if (at < 0) {
              return null;
            }
            const before = page.slice(0, at);
            const startLine = before.split("\n").length;
            const startColumn = at - (before.lastIndexOf("\n") + 1);
            const inPage = parseSource(code, file, { startLine, startColumn });
            if (!inPage) {
              return null;
            }
            const plan = await project.plan(id, code, inPage, startLine);
            return stampSource(code, file, { root, trace: { program: inPage, plan, client: CLIENT_MODULE_ID } });
          });
      }

      const program = parseSource(code, file);
      if (!program) {
        return null;
      }

      return project.plan(file, code, program).then((plan) =>
        stampSource(code, file, { root, trace: { program, plan, client: CLIENT_MODULE_ID } })
      );
    },

    transformIndexHtml: {
      order: "pre",
      handler(html, context) {
        // Dev only. In a build there is no dev server to answer the inspector
        // or the bridge, and nothing should reach a visitor.
        if (!context.server || !injecting) {
          return;
        }

        if (context.filename) {
          servedPages.add(path.resolve(context.filename).split(path.sep).join("/"));
        }

        const folder = path.posix.dirname(context.path);
        let hasClassicScript = false;
        for (const [, src] of html.matchAll(CLASSIC_SCRIPT)) {
          if (!/^(https?:)?\/\//.test(src)) {
            const from = src.startsWith("/") ? src : path.posix.join(folder, src);
            classicScripts.add(path.join(resolvedConfig.root, from.split("?")[0]).split(path.sep).join("/"));
          }
          hasClassicScript = true;
        }

        // A module script at the very top of <head>. Module scripts run in
        // document order, so the inspector is listening on three's devtools
        // hook before the application constructs its first renderer.
        return [
          ...(hasClassicScript
            ? [{ tag: "script", children: EARLY_HOOK, injectTo: "head-prepend" as const }]
            : []),
          {
            tag: "script",
            attrs: { type: "module", src: `/@id/__x00__${CLIENT_MODULE_ID}` },
            injectTo: "head-prepend" as const,
          },
        ];
      },
    },

    resolveId(id) {
      return id === CLIENT_MODULE_ID ? RESOLVED_CLIENT_ID : null;
    },

    async load(id) {
      if (id !== RESOLVED_CLIENT_ID) {
        return null;
      }

      // R3F's registry of canvases, when the project has R3F. Imported here,
      // in the application's module graph, so it is the application's own
      // copy — the one holding its canvases.
      const r3f = await this.resolve(
        "@react-three/fiber",
        path.join(resolvedConfig.root, "index.html")
      ).catch(() => null);

      const clientOptions = {
        inspector: inspector !== null,
        bridge: bridging,
        hotkey: inspector?.hotkey ?? "alt+shift+c",
        button: inspector?.button ?? false,
      };

      // The bundled inspector's own source, served as this virtual module
      // rather than imported from inside node_modules.
      //
      // The difference is which three it gets. Imported from its file in
      // node_modules, the bundle is a dependency Vite has not pre-bundled,
      // and its `import "three"` resolved to three's raw module while the
      // application had the pre-bundled one: two copies of three in one page,
      // and three's own "Multiple instances" warning in every project that
      // installed the plugin. This repository's example never showed it,
      // because there the plugin is a workspace symlink, which Vite treats as
      // source. As a virtual module the code is source in every project, so
      // its imports resolve exactly as the application's do.
      // The bundle's own sourcemap comment would point the browser at a .map
      // beside the virtual module, which does not exist; the map is returned
      // with the code instead.
      const client = readFileSync(CLIENT_FILE, "utf8").replace(
        /\/\/# sourceMappingURL=\S+\s*$/,
        ""
      );
      const mapFile = `${CLIENT_FILE}.map`;
      const map = existsSync(mapFile) ? readFileSync(mapFile, "utf8") : null;

      return {
        // Appended after the bundle, so the bundle's sourcemap still lines up.
        code: [
          client,
          r3f ? `import * as __ctsR3F from "@react-three/fiber";` : "const __ctsR3F = null;",
          `startDevtools({ hot: import.meta.hot, r3fRoots: __ctsR3F ? __ctsR3F._roots : null, options: ${JSON.stringify(clientOptions)} });`,
        ].join("\n"),
        map,
      };
    },

    configureServer(server) {
      // A module's record says things about what it calls in other files: where
      // a helper is, and whether a function makes objects at all. Vite only
      // transforms again what changed, so what depends on a changed file is
      // marked to be transformed again the next time it is asked for.
      const normalize = (file: string) => file.split(path.sep).join("/");
      server.watcher.on("change", (changed: string) => {
        const file = normalize(changed);
        project.invalidate(file);

        const graph = server.moduleGraph;
        const seen = new Set<object>();
        const visit = (node: { importers: Set<never> }) => {
          for (const importer of node.importers) {
            if (!seen.has(importer)) {
              seen.add(importer);
              graph.invalidateModule(importer);
              visit(importer);
            }
          }
        };
        for (const node of graph.getModulesByFile(file) ?? []) {
          visit(node as unknown as { importers: Set<never> });
        }
      });
      // Code only. Saving a value makes a temporary file appear and go, and that
      // shouldn't throw away everything known about how the project's imports resolve.
      const fileListChanged = (changed: string) => {
        if (SCRIPT_FILE.test(changed)) {
          project.invalidate(normalize(changed));
          project.forgetResolutions();
        }
      };
      server.watcher.on("add", fileListChanged);
      server.watcher.on("unlink", fileListChanged);

      // Announce the server once it is listening, so the MCP server can find
      // it without being configured. Its address is known only then:
      // resolvedUrls is null at the httpServer "listening" event and is
      // assigned only after listen() resolves, so listen() itself is wrapped.
      const listen = server.listen.bind(server);
      server.listen = async (...args: Parameters<typeof server.listen>) => {
        const listening = await listen(...args);
        const origin = server.resolvedUrls?.local[0];
        if (origin) {
          const withdraw = announceDevServer({
            origin: new URL(origin).origin,
            root: resolvedConfig.root,
            version: PLUGIN_VERSION,
          });
          server.httpServer?.once("close", withdraw);
        }
        return listening;
      };

      // Read in the background; nothing waits for it.
      devices.start(detectDevice);

      if (bridging) {
        server.httpServer?.on("close", () => {
          hub.dispose();
          agents.dispose();
        });

        // The injected inspector's transport: Vite's own HMR websocket, which
        // is already open to every page and refuses a browser on a foreign
        // origin. It does admit a client that sends no Origin at all, which
        // under `vite --host` includes the network, so the same loopback rule
        // as the HTTP endpoints applies to who may register as a page.
        // A page is keyed by its socket, so a repeat hello after a reconnect
        // replaces it, and the socket closing removes it.
        const remoteAddresses = new WeakMap<object, string | undefined>();
        const attached = new WeakMap<object, { pageId: number; session: string | null; url: string }>();

        server.ws.on("connection", (socket: object, request?: IncomingMessage) => {
          remoteAddresses.set(socket, request?.socket?.remoteAddress);
        });

        server.ws.on(BRIDGE_HELLO_EVENT, (data, client) => {
          const hello = (data ?? {}) as { session?: unknown; url?: unknown };
          const socket = (client as { socket?: { once?: (e: string, f: () => void) => void } })
            .socket;
          const key = (socket ?? client) as object;

          if (
            !requestOptions.allowRemote &&
            !isLoopbackAddress(remoteAddresses.get(key))
          ) {
            return;
          }

          const session = typeof hello.session === "string" ? hello.session : null;
          const url = typeof hello.url === "string" ? hello.url : "unknown";
          const pageId = hub.attach(
            {
              send: (envelope) => client.send(BRIDGE_QUERY_EVENT, envelope),
              emit: (event, payload) => client.send(event, payload),
            },
            { key, session, url }
          );

          if (!attached.has(key)) {
            socket?.once?.("close", () => {
              hub.detach(key);
              const page = attached.get(key);
              if (page) {
                agents.pageLeft(page);
              }
            });
          }
          attached.set(key, { pageId, session, url });
          client.send(AGENT_STATE_EVENT, agents.state());
          client.send(DEVICE_STATE_EVENT, devices.forPage());
        });

        server.ws.on(BRIDGE_REPLY_EVENT, (data, client) => {
          const key = ((client as { socket?: object }).socket ?? client) as object;
          hub.handleReply((data ?? {}) as { requestId?: string; result?: unknown }, key);
        });

        // Only from a socket that passed the check above and said hello.
        server.ws.on(AGENT_SELECTION_EVENT, (data, client) => {
          const key = ((client as { socket?: object }).socket ?? client) as object;
          const page = attached.get(key);
          if (page) {
            agents.setSelection(page, data);
          }
        });

        server.ws.on(DEVICE_USAGE_EVENT, (data, client) => {
          const key = ((client as { socket?: object }).socket ?? client) as object;
          if (attached.has(key)) {
            devices.report(data);
          }
        });
      }

      /**
       * The server's own origins, read at request time.
       *
       * Not captured when the server starts: resolvedUrls is still null at
       * the httpServer "listening" event and is assigned only after
       * server.listen() resolves. Reading it eagerly silently yielded an
       * empty list, which rejected the page's own same-origin requests —
       * caught by driving the real overlay rather than by a test.
       */
      const serverOrigins = (): readonly string[] => {
        const urls = server.resolvedUrls;

        if (!urls) {
          return requestOptions.allowedOrigins;
        }

        return [
          ...new Set([
            ...requestOptions.allowedOrigins,
            // resolvedUrls carry a trailing slash; an Origin header never does.
            ...[...urls.local, ...urls.network].map((url) =>
              url.replace(TRAILING_SLASHES, "")
            ),
          ]),
        ];
      };

      // The names this server answers to: those in its own URLs, and the host it was
      // started with.
      const isAllowedHost = makeHostCheck(
        resolvedConfig.server.allowedHosts as true | string[] | undefined,
        () => {
          const urls = server.resolvedUrls;
          const names = [...(urls?.local ?? []), ...(urls?.network ?? [])].map((url) => new URL(url).hostname);
          const host = resolvedConfig.server.host;
          return typeof host === "string" ? [...names, host] : names;
        }
      );

      server.middlewares.use((request, response, next) => {
        let pathname: string;

        try {
          pathname = new URL(request.url ?? "/", "http://localhost").pathname;
        } catch {
          next();
          return;
        }

        // Every bridge path is subject to the same caller policy as the file
        // endpoints. The query surface is read-only, but it discloses source
        // paths, function names and argument values, which is not something to
        // hand to any page that happens to be open — or, under `vite --host`,
        // to the network. Checked before `bridging` is consulted, so a
        // disallowed caller cannot even learn whether the bridge is enabled.
        if (
          pathname === BRIDGE_QUERY_PATH ||
          pathname === AGENT_REPORT_PATH ||
          pathname === MCP_SETUP_PATH ||
          pathname === DEVICE_PATH ||
          pathname === USAGES_PATH
        ) {
          const refusal = checkCaller(request, {
            allowedOrigins: serverOrigins(),
            allowRemote: requestOptions.allowRemote,
            isAllowedHost,
          });

          if (refusal) {
            response.statusCode = refusal.status;
            response.setHeader("Content-Type", "application/json; charset=utf-8");
            response.end(JSON.stringify({ error: refusal.error }));
            return;
          }
        }

        // The Agent tab's button: registers the MCP server where the assistant reads
        // its config. It writes only that entry, and only to those files.
        if (pathname === MCP_SETUP_PATH) {
          const send = (status: number, payload: unknown) => {
            response.statusCode = status;
            response.setHeader("Content-Type", "application/json; charset=utf-8");
            response.end(JSON.stringify(payload));
          };
          if (!bridging) {
            send(404, { error: "The scene bridge is off, so an assistant couldn't see the page anyway." });
          } else if (request.method === "GET") {
            send(200, mcpSetupStatus(resolvedConfig.root, PLUGIN_VERSION));
          } else if (request.method === "POST") {
            try {
              send(200, turnOnMcp(resolvedConfig.root, process.platform, PLUGIN_VERSION));
            } catch (error) {
              send(500, { error: `Could not write the config: ${(error as Error).message}` });
            }
          } else {
            response.setHeader("Allow", "GET, POST");
            send(405, { error: "Method not allowed" });
          }
          return;
        }

        // Every line that uses an object, for the panel and the MCP server. Reads
        // only what the read endpoint would, and writes nothing.
        if (pathname === USAGES_PATH) {
          void handleBridgePost(request, response, async (body) => {
            const asked = usagesRequestOf(body);
            if (!asked) {
              return { status: "not_found", reason: "Expected { file, line, column?, frames? }." };
            }
            const options = { allowedExtensions: requestOptions.allowedExtensions, allowedRoots: resolvedConfig.server.fs.allow };
            return findUsages(asked, (file) => readProjectFile(resolvedConfig.root, file, options), resolvedConfig.root);
          });
          return;
        }

        // The computer and what the scene uses on it: for the MCP server.
        if (pathname === DEVICE_PATH) {
          if (request.method !== "GET") {
            response.setHeader("Allow", "GET");
            sendJsonReply(response, 405, { error: "Method not allowed" });
          } else {
            sendJsonReply(response, 200, devices.state());
          }
          return;
        }

        if (pathname === AGENT_REPORT_PATH) {
          void handleBridgePost(request, response, (body) => {
            if (bridging) {
              agents.report(body);
            }
            return { ok: true };
          });
          return;
        }

        if (pathname === BRIDGE_QUERY_PATH) {
          void handleBridgePost(request, response, async (body) => {
            if (!bridging) {
              return {
                status: "disabled",
                reason:
                  "The scene bridge is off. Remove bridge: false from " +
                  "clickToSource() in the Vite config.",
              };
            }

            const asked = bridgeRequestOf(body);
            if (!asked) {
              return { status: "invalid", reason: "Expected { query: { kind, ... } }." };
            }

            if (asked.query.kind === "get_selection") {
              return agents.selectionOutcome(hub.sessions());
            }

            return hub.query(asked.query, { pageId: asked.pageId, timeoutMs: asked.timeoutMs });
          });
          return;
        }

        // Vite's own serving boundary, so a component from a sibling
        // workspace package is as editable as it is loadable.
        const fileOptions = (): FileRequestOptions => ({
          ...requestOptions,
          allowedOrigins: serverOrigins(),
          isAllowedHost,
          allowedRoots: resolvedConfig.server.fs.allow,
          canWrite: (absolutePath) => writeRefusal(server, absolutePath),
        });

        if (pathname === READ_FILE_PATH) {
          void handleFileRequest(
            request,
            response,
            resolvedConfig.root,
            "read",
            fileOptions()
          );
          return;
        }

        if (pathname === OPEN_IN_EDITOR_PATH) {
          void handleOpenRequest(
            request,
            response,
            resolvedConfig.root,
            fileOptions(),
            (file, line, column) => {
              // launch-editor picks the editor from LAUNCH_EDITOR, EDITOR or the
              // running processes, and reports a failure to the terminal.
              launchEditor(`${file}:${line}:${column}`);
            }
          );
          return;
        }

        if (pathname === WRITE_FILE_PATH) {
          void handleFileRequest(
            request,
            response,
            resolvedConfig.root,
            "write",
            fileOptions()
          );
          return;
        }

        next();
      });
    },
  };
}

/**
 * Adds the plugin to a Vite config of any shape, for a config whose plugin list
 * can't be reached by adding to an array:
 *
 *   export default withClickToSource(defineConfig(({ mode }) => ({ ... })));
 *
 * Vite flattens nested plugin arrays and drops empty entries, so this needs to
 * know nothing about what was already there.
 */
export function withClickToSource(
  config: UserConfigExport = {},
  options?: ClickToSourceOptions
): UserConfigExport {
  const add = (resolved: UserConfig): UserConfig => ({
    ...resolved,
    plugins: [clickToSource(options), ...(resolved.plugins ?? [])],
  });

  if (typeof config === "function") {
    return (env) => {
      const made = config(env);
      return made instanceof Promise ? made.then(add) : add(made);
    };
  }
  return config instanceof Promise ? config.then(add) : add(config);
}
