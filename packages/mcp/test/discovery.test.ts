import { mkdtempSync, existsSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DevServerEntry } from "@click-to-source-3d/shared";
import { findDevServer, isLocalOrigin, otherDevServers, versionMismatch } from "../src/discovery.js";

/** A pid that certainly belongs to no running process: one that has exited. */
const deadPid = (() => {
  const child = spawnSync(process.execPath, ["-e", "0"]);
  return child.pid as number;
})();

let directory: string;
const base = path.resolve(os.tmpdir(), "projects");

function announce(name: string, entry: Partial<DevServerEntry>) {
  const full: DevServerEntry = {
    origin: "http://localhost:5173",
    root: path.join(base, "app"),
    pid: process.pid,
    version: "0.1.5",
    startedAt: 1,
    ...entry,
  };
  writeFileSync(path.join(directory, `${name}.json`), JSON.stringify(full));
}

beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), "cts-registry-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe("findDevServer", () => {
  it("finds nothing when no dev server has announced itself", () => {
    expect(findDevServer(base, directory)).toBeNull();
    expect(findDevServer(base, path.join(directory, "missing"))).toBeNull();
  });

  it("prefers the dev server rooted where the assistant was started", () => {
    announce("other", { origin: "http://localhost:5174", root: path.join(base, "other"), startedAt: 9 });
    announce("here", { origin: "http://localhost:5175", root: path.join(base, "app"), startedAt: 1 });

    expect(findDevServer(path.join(base, "app"), directory)?.origin).toBe("http://localhost:5175");
  });

  // A monorepo: the assistant runs at the repository root, the app below it.
  it("finds an app inside the project, the nearest first", () => {
    announce("deep", { origin: "http://localhost:5176", root: path.join(base, "repo", "apps", "web", "nested") });
    announce("near", { origin: "http://localhost:5177", root: path.join(base, "repo", "apps", "web") });

    expect(findDevServer(path.join(base, "repo"), directory)?.origin).toBe("http://localhost:5177");
  });

  it("finds an app the assistant was started inside", () => {
    announce("app", { origin: "http://localhost:5181", root: path.join(base, "repo") });

    expect(findDevServer(path.join(base, "repo", "src"), directory)?.origin).toBe("http://localhost:5181");
  });

  // An assistant working in one project must not read or edit another.
  it("never chooses a dev server for an unrelated folder, and names those instead", () => {
    announce("old", { origin: "http://localhost:5178", root: path.join(base, "x"), startedAt: 1 });
    announce("new", { origin: "http://localhost:5179", root: path.join(base, "y"), startedAt: 2 });

    expect(findDevServer(path.join(base, "z"), directory)).toBeNull();
    expect(otherDevServers(path.join(base, "z"), directory).map((entry) => entry.origin)).toEqual([
      "http://localhost:5179",
      "http://localhost:5178",
    ]);
    expect(otherDevServers(path.join(base, "x"), directory).map((entry) => entry.origin)).toEqual([
      "http://localhost:5179",
    ]);
  });

  // An announcement is a file anyone with access to the folder could write.
  it("believes only an announcement of a server on this machine", () => {
    announce("planted", { origin: "http://evil.example", root: path.join(base, "app"), startedAt: 9e15 });
    announce("real", { origin: "http://localhost:5182", root: path.join(base, "app"), startedAt: 1 });

    expect(findDevServer(path.join(base, "app"), directory)?.origin).toBe("http://localhost:5182");
  });

  // A dev server killed rather than stopped leaves its file behind.
  it("ignores and clears an announcement whose process is gone", () => {
    announce("dead", { origin: "http://localhost:5180", pid: deadPid, root: path.join(base, "app") });

    expect(findDevServer(path.join(base, "app"), directory)).toBeNull();
    expect(existsSync(path.join(directory, "dead.json"))).toBe(false);
  });

  it("skips a file that is not an announcement", () => {
    writeFileSync(path.join(directory, "junk.json"), "{ not json");
    announce("good", {});

    expect(findDevServer(path.join(base, "app"), directory)?.origin).toBe("http://localhost:5173");
  });
});

describe("isLocalOrigin", () => {
  it("accepts this machine's addresses", () => {
    for (const origin of ["http://localhost:5173", "https://localhost", "http://127.0.0.1:5173", "http://[::1]:5173", "http://app.localhost:3000"]) {
      expect(isLocalOrigin(origin)).toBe(true);
    }
  });

  it("refuses everything else", () => {
    for (const origin of ["http://evil.example", "http://192.168.1.4:5173", "http://localhost.evil.example", "file:///etc", "not a url", "http://127.0.0.1.evil.example"]) {
      expect(isLocalOrigin(origin)).toBe(false);
    }
  });
});

describe("versionMismatch", () => {
  it("has nothing to say when the two match", () => {
    expect(versionMismatch("0.1.6", "0.1.6")).toBeNull();
  });

  it("names both, and what to do", () => {
    const warning = versionMismatch("0.1.5", "0.1.6")!;

    expect(warning).toContain("plugin is version 0.1.5");
    expect(warning).toContain("server is version 0.1.6");
    expect(warning).toContain("update @click-to-source-3d/vite-plugin and @click-to-source-3d/mcp together");
  });

  // Nothing announced: no dev server, which has an error of its own.
  it("says nothing when the plugin's version is not known", () => {
    expect(versionMismatch(undefined, "0.1.6")).toBeNull();
  });
});
