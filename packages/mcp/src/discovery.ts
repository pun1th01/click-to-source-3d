import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEV_SERVER_REGISTRY, type DevServerEntry } from "@click-to-source-3d/shared";

function isAlive(pid: number): boolean {
  try {
    // Signal 0 checks for the process without touching it.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, it is just not ours to signal.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isWithin(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Whether an origin is a dev server on this machine.
 *
 * An announcement is only a file in a temporary folder, and anything that can write
 * there could name any address. Edits are sent to the origin found, so only a
 * loopback one is believed.
 */
export function isLocalOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      (host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host))
    );
  } catch {
    return false;
  }
}

/**
 * Whether a file was written by this user. On Linux and macOS the temporary folder
 * can be shared between users, and one of them could announce a server for another.
 * Windows gives each user a temporary folder of their own, and reports no owner.
 */
function ownedByMe(file: string): boolean {
  if (typeof process.getuid !== "function") {
    return true;
  }
  try {
    return statSync(file).uid === process.getuid();
  } catch {
    return false;
  }
}

/** Every believable announcement of a dev server that is still running. */
function liveDevServers(directory: string): DevServerEntry[] {
  let files: string[];
  try {
    files = readdirSync(directory).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }

  const live: DevServerEntry[] = [];
  for (const name of files) {
    const file = path.join(directory, name);
    try {
      if (!ownedByMe(file)) {
        continue;
      }
      const entry = JSON.parse(readFileSync(file, "utf8")) as DevServerEntry;
      if (
        typeof entry.origin !== "string" ||
        typeof entry.root !== "string" ||
        !Number.isInteger(entry.pid) ||
        !isLocalOrigin(entry.origin)
      ) {
        continue;
      }
      if (!isAlive(entry.pid)) {
        rmSync(file, { force: true });
        continue;
      }
      live.push(entry);
    } catch {
      // Unreadable or half-written; skip it.
    }
  }
  return live;
}

/** How closely a dev server's root is related to the folder the assistant runs in. Lower is closer. */
function closeness(cwd: string, entry: DevServerEntry): number | null {
  const here = path.resolve(cwd);
  const root = path.resolve(entry.root);
  if (root === here) {
    return 0;
  }
  if (isWithin(root, here)) {
    return 1 + path.relative(here, root).split(path.sep).length;
  }
  if (isWithin(here, root)) {
    return 100 + path.relative(root, here).split(path.sep).length;
  }
  return null;
}

/**
 * The running dev server for the project at `cwd`, from the announcements
 * the Vite plugin writes when it starts.
 *
 * An AI assistant starts this server from the project it is working in, so
 * `cwd` is that project. Preference, in order: a dev server rooted exactly
 * there; one rooted inside it — an app within a monorepo — the nearest
 * first; then one rooted above it. Ties go to the most recent, which is usually
 * the one the developer is looking at.
 *
 * A dev server for an unrelated folder is never chosen: an assistant working in
 * one project would otherwise read and edit another. otherDevServers names them,
 * so the error can say what is running instead.
 *
 * An announcement whose process has died — a dev server killed rather than
 * stopped — is removed rather than returned.
 */
export function findDevServer(
  cwd: string,
  directory = path.join(os.tmpdir(), DEV_SERVER_REGISTRY)
): DevServerEntry | null {
  const related = liveDevServers(directory)
    .map((entry) => ({ entry, rank: closeness(cwd, entry) }))
    .filter((candidate): candidate is { entry: DevServerEntry; rank: number } => candidate.rank !== null);

  related.sort((a, b) => a.rank - b.rank || b.entry.startedAt - a.entry.startedAt);
  return related[0]?.entry ?? null;
}

/** Dev servers running for folders unrelated to `cwd`, most recent first. */
export function otherDevServers(
  cwd: string,
  directory = path.join(os.tmpdir(), DEV_SERVER_REGISTRY)
): DevServerEntry[] {
  return liveDevServers(directory)
    .filter((entry) => closeness(cwd, entry) === null)
    .sort((a, b) => b.startedAt - a.startedAt);
}

/**
 * A warning when this server and the plugin are not the same version.
 *
 * The two share a protocol and are released together, but they are installed
 * separately, so updating one is easy. The symptoms otherwise are strange: an
 * older plugin answers a new tool with an error about undefined, and an older
 * server is simply not shown as connected.
 */
export function versionMismatch(plugin: string | undefined, server: string): string | null {
  if (!plugin || plugin === server) {
    return null;
  }
  return (
    `The Vite plugin is version ${plugin} and this MCP server is version ${server}. ` +
    "They need to match, or some tools will not work. Ask the developer to update " +
    "@click-to-source-3d/vite-plugin and @click-to-source-3d/mcp together."
  );
}
