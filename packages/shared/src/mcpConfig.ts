/**
 * Registering the MCP server in an assistant's config file: `.mcp.json` for Claude
 * Code, `.cursor/mcp.json`, and VS Code's `.vscode/mcp.json`. Shared by the CLI's
 * `init --mcp` and the plugin's Turn on MCP server button, so both write the same
 * entry the same way.
 *
 * The file is edited as text, not rewritten from a parse: the developer's own
 * indentation, line endings, other servers and, in VS Code's file, comments stay
 * exactly as they were. Only the entry for this server is added or replaced.
 */

export const MCP_SERVER_NAME = "click-to-source";
export const MCP_PACKAGE = "@click-to-source-3d/mcp";

/**
 * The entry that starts the MCP server, for an assistant's config file.
 *
 * `npx -y <package>@<version>` runs that version, the copy installed in the project
 * when it matches and a fetched one otherwise, so the entry works from the
 * repository root of a monorepo whose app is further down. The version is the
 * plugin's: the two are released together and must match, and an unpinned entry
 * would run whatever was published last. On Windows, MCP clients spawn commands
 * without a shell, and npx is a .cmd script there, so it goes through `cmd /c`.
 */
export function mcpServerEntry(platform: string, version?: string): { command: string; args: string[] } {
  const run = ["npx", "-y", version ? `${MCP_PACKAGE}@${version}` : MCP_PACKAGE];
  return platform === "win32"
    ? { command: "cmd", args: ["/c", ...run] }
    : { command: run[0], args: run.slice(1) };
}

export type McpMergeResult =
  | { status: "added"; text: string }
  /** An entry this tool wrote for another version, now for this one. */
  | { status: "updated"; text: string }
  | { status: "already" }
  | { status: "invalid"; reason: string };

type Format = "standard" | "vscode";

const listKey = (format: Format) => (format === "vscode" ? "servers" : "mcpServers");

// ── A reader for JSON with comments ───────────────────────────────────────────

type JsonValue =
  | { kind: "object"; start: number; end: number; members: Array<{ key: string; keyStart: number; value: JsonValue }> }
  | { kind: "other"; start: number; end: number; value: unknown };

class JsoncError extends Error {}

/**
 * Parses JSON that may have comments and trailing commas, as VS Code's files do,
 * keeping where each value is in the text.
 */
function parseJsonc(text: string): JsonValue {
  let at = 0;

  const skip = () => {
    for (;;) {
      while (at < text.length && /\s/.test(text[at])) at++;
      if (text.startsWith("//", at)) {
        const end = text.indexOf("\n", at);
        at = end < 0 ? text.length : end + 1;
      } else if (text.startsWith("/*", at)) {
        const end = text.indexOf("*/", at + 2);
        if (end < 0) throw new JsoncError(`an unclosed comment at position ${at}`);
        at = end + 2;
      } else {
        return;
      }
    }
  };

  const fail = (what: string): never => {
    throw new JsoncError(`${what} at position ${at}`);
  };

  const string = (): string => {
    const start = at;
    at++;
    while (at < text.length && text[at] !== '"') {
      at += text[at] === "\\" ? 2 : 1;
    }
    if (at >= text.length) fail("an unclosed string");
    at++;
    return JSON.parse(text.slice(start, at)) as string;
  };

  const value = (): JsonValue => {
    skip();
    const start = at;
    const char = text[at];
    if (char === "{") {
      at++;
      const members: Array<{ key: string; keyStart: number; value: JsonValue }> = [];
      for (;;) {
        skip();
        if (text[at] === "}") {
          at++;
          return { kind: "object", start, end: at, members };
        }
        if (text[at] !== '"') fail("expected a property name");
        const keyStart = at;
        const key = string();
        skip();
        if (text[at] !== ":") fail("expected ':'");
        at++;
        members.push({ key, keyStart, value: value() });
        skip();
        if (text[at] === ",") {
          at++;
        } else if (text[at] !== "}") {
          fail("expected ',' or '}'");
        }
      }
    }
    if (char === "[") {
      at++;
      const items: unknown[] = [];
      for (;;) {
        skip();
        if (text[at] === "]") {
          at++;
          return { kind: "other", start, end: at, value: items };
        }
        items.push(plain(value()));
        skip();
        if (text[at] === ",") {
          at++;
        } else if (text[at] !== "]") {
          fail("expected ',' or ']'");
        }
      }
    }
    if (char === '"') {
      const parsed = string();
      return { kind: "other", start, end: at, value: parsed };
    }
    const literal = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(at));
    if (!literal) fail("unexpected text");
    at += literal![0].length;
    return { kind: "other", start, end: at, value: JSON.parse(literal![0]) };
  };

  const root = value();
  skip();
  if (at < text.length) fail("unexpected text after the end");
  return root;
}

/** A parsed value as plain data. */
function plain(node: JsonValue): unknown {
  if (node.kind === "other") {
    return node.value;
  }
  return Object.fromEntries(node.members.map((member) => [member.key, plain(member.value)]));
}

const memberOf = (node: JsonValue, key: string) =>
  node.kind === "object" ? [...node.members].reverse().find((member) => member.key === key) : undefined;

// ── Writing in the file's own style ────────────────────────────────────────────

/** The whitespace a line starts with, for the line holding `position`. */
function indentAt(text: string, position: number): string {
  const lineStart = text.lastIndexOf("\n", position - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart))![0];
}

/** One level of the file's indentation: what its first indented line uses. */
function indentUnit(text: string): string {
  return /\n([ \t]+)\S/.exec(text)?.[1] ?? "  ";
}

/** A value written as JSON at a given indentation, in the file's own style. */
function written(value: unknown, unit: string, indent: string, eol: string): string {
  return JSON.stringify(value, null, unit).split("\n").join(`${eol}${indent}`);
}

/** Whether an entry is one this tool wrote, for any version, so it may be replaced. */
function isOurEntry(entry: unknown, format: Format): boolean {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return false;
  }
  const { command, args, type, ...rest } = entry as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || (format === "vscode" ? type !== "stdio" : type !== undefined)) {
    return false;
  }
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) {
    return false;
  }
  const run = command === "cmd" && args[0] === "/c" ? args.slice(1) : command === "npx" ? ["npx", ...args] : null;
  return (
    run !== null &&
    run.length === 3 &&
    run[0] === "npx" &&
    run[1] === "-y" &&
    (run[2] === MCP_PACKAGE || run[2].startsWith(`${MCP_PACKAGE}@`))
  );
}

function entryFor(platform: string, format: Format, version?: string): Record<string, unknown> {
  const entry = mcpServerEntry(platform, version);
  return format === "vscode" ? { type: "stdio", ...entry } : entry;
}

/**
 * Adds the server to an MCP config file's text, or starts one.
 *
 * An existing entry of the same name is left as it is, unless this tool wrote it
 * for another version, when it is brought up to this one: the developer may have
 * changed it, and then it is theirs. A file that can't be read as JSON is never
 * rewritten; the caller says what to add by hand instead. `vscode` is VS Code's own
 * format, which calls the list `servers`, wants each entry to say how it is
 * reached, and may have comments.
 */
export function mergeMcpConfig(
  existing: string | null,
  platform: string,
  format: Format = "standard",
  version?: string
): McpMergeResult {
  const key = listKey(format);
  const entry = entryFor(platform, format, version);
  const bom = existing?.startsWith("﻿") ? "﻿" : "";
  const text = (existing ?? "").slice(bom.length);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";

  if (text.trim() === "") {
    return { status: "added", text: `${JSON.stringify({ [key]: { [MCP_SERVER_NAME]: entry } }, null, 2)}\n` };
  }

  let root: JsonValue;
  try {
    root = parseJsonc(text);
  } catch (error) {
    return { status: "invalid", reason: (error as Error).message };
  }
  if (root.kind !== "object") {
    return { status: "invalid", reason: "it is not a JSON object" };
  }

  const unit = indentUnit(text);
  const servers = memberOf(root, key);

  if (servers && servers.value.kind !== "object") {
    return { status: "invalid", reason: `its "${key}" is not an object` };
  }

  const current = servers ? memberOf(servers.value, MCP_SERVER_NAME) : undefined;
  if (current) {
    const wanted = JSON.stringify(entry);
    if (!isOurEntry(plain(current.value), format) || JSON.stringify(plain(current.value)) === wanted) {
      return { status: "already" };
    }
    const indent = indentAt(text, current.keyStart);
    return {
      status: "updated",
      text: bom + text.slice(0, current.value.start) + written(entry, unit, indent, eol) + text.slice(current.value.end),
    };
  }

  // Inserted as the first member of an object, at the indentation of its members.
  const insertInto = (object: Extract<JsonValue, { kind: "object" }>, name: string, value: unknown): string => {
    const memberIndent =
      object.members.length > 0 ? indentAt(text, object.members[0].keyStart) : indentAt(text, object.start) + unit;
    const member = `${JSON.stringify(name)}: ${written(value, unit, memberIndent, eol)}`;
    if (object.members.length > 0) {
      return text.slice(0, object.start + 1) + `${eol}${memberIndent}${member},` + text.slice(object.start + 1);
    }
    // An empty object, `{}` or `{ }`, opens up onto lines of its own.
    return (
      text.slice(0, object.start) +
      `{${eol}${memberIndent}${member}${eol}${indentAt(text, object.start)}}` +
      text.slice(object.end)
    );
  };

  const next = servers
    ? insertInto(servers.value as Extract<JsonValue, { kind: "object" }>, MCP_SERVER_NAME, entry)
    : insertInto(root, key, { [MCP_SERVER_NAME]: entry });
  return { status: "added", text: bom + next };
}

/**
 * Whether an MCP config file's text registers the server. With a version, an entry
 * this tool wrote for another version doesn't count: it starts the wrong server.
 */
export function registersMcpServer(text: string, format: Format = "standard", version?: string): boolean {
  try {
    const root = parseJsonc(text.replace(/^﻿/, ""));
    const servers = memberOf(root, listKey(format));
    const current = servers ? memberOf(servers.value, MCP_SERVER_NAME) : undefined;
    if (!current) {
      return false;
    }
    if (version === undefined || !isOurEntry(plain(current.value), format)) {
      return true;
    }
    const args = (plain(current.value) as { args: string[] }).args;
    return args[args.length - 1] === `${MCP_PACKAGE}@${version}`;
  } catch {
    return false;
  }
}
