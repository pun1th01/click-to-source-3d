import { parse } from "@babel/parser";
import MagicString from "magic-string";
import type { EditRequest, SourceEditErrorCode } from "@click-to-source-3d/shared";
import { pluginsFor } from "./trace/facts.js";

export class SourceEditError extends Error {
  readonly code: SourceEditErrorCode;

  constructor(code: SourceEditErrorCode, message: string) {
    super(message);
    this.name = "SourceEditError";
    this.code = code;
  }
}

type SourcePosition = {
  line: number;
};

type BabelNode = {
  type: string;
  start?: number | null;
  end?: number | null;
  loc?: {
    start: SourcePosition;
  } | null;
  [key: string]: unknown;
};

type EditCandidate = {
  argName: string;
  valueNode: BabelNode;
  locationLines: number[];
  syntax: "jsx-string" | "expression";
};

const NON_NODE_KEYS = new Set([
  "comments",
  "extra",
  "leadingComments",
  "loc",
  "start",
  "end",
  "innerComments",
  "trailingComments",
  "tokens",
]);

function isNode(value: unknown): value is BabelNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

function getLine(node: BabelNode | undefined): number | null {
  const line = node?.loc?.start.line;
  return typeof line === "number" ? line : null;
}

function getNodeRange(node: BabelNode): { start: number; end: number } {
  if (
    typeof node.start !== "number" ||
    typeof node.end !== "number" ||
    node.start < 0 ||
    node.end < node.start
  ) {
    throw new SourceEditError(
      "PARSE_ERROR",
      "The parser did not provide a valid source range"
    );
  }

  return { start: node.start, end: node.end };
}

function getPropertyName(node: BabelNode | undefined): string | null {
  if (!node) {
    return null;
  }

  if (
    (node.type === "Identifier" || node.type === "JSXIdentifier") &&
    typeof node.name === "string"
  ) {
    return node.name;
  }

  if (node.type === "StringLiteral" && typeof node.value === "string") {
    return node.value;
  }

  return null;
}

function getSiteLines(ancestors: BabelNode[]): number[] {
  const lines: number[] = [];

  for (const ancestor of ancestors) {
    if (
      ancestor.type === "JSXOpeningElement" ||
      ancestor.type === "CallExpression" ||
      ancestor.type === "NewExpression" ||
      ancestor.type === "ObjectExpression"
    ) {
      const line = getLine(ancestor);

      if (line !== null) {
        lines.push(line);
      }
    }
  }

  return lines;
}

function addCandidate(
  candidates: EditCandidate[],
  argName: string | null,
  valueNode: BabelNode | undefined,
  node: BabelNode,
  ancestors: BabelNode[],
  syntax: EditCandidate["syntax"]
) {
  if (!argName || !valueNode) {
    return;
  }

  const locationLines = [getLine(node), ...getSiteLines(ancestors)].filter(
    (line): line is number => line !== null
  );

  candidates.push({ argName, valueNode, locationLines, syntax });
}

function isSupportedLiteral(node: BabelNode | undefined): node is BabelNode {
  if (!node) return false;
  if (
    node.type === "StringLiteral" ||
    node.type === "NumericLiteral" ||
    node.type === "BooleanLiteral" ||
    node.type === "NullLiteral"
  ) {
    return true;
  }
  
  if (node.type === "UnaryExpression" && node.operator === "-" && (node.argument as BabelNode)?.type === "NumericLiteral") {
    return true;
  }
  
  return false;
}

/**
 * Names under which provenance metadata is written by hand.
 *
 * Everything beneath them describes a value rather than being one. An author
 * who writes `args: { radius: 0.6 }` beside `<sphereGeometry args={[0.6]} />`
 * has two literals named or standing for "radius", and only the second one
 * draws anything. The copy inside the metadata used to be a candidate, and
 * since its line sits inside the mesh's own element it matched the panel's
 * request: Save rewrote the label, reported success, and the sphere did not
 * change.
 */
const METADATA_KEYS = new Set(["sourceRef", "instanceSourceRefs"]);

function isMetadata(node: BabelNode): boolean {
  if (node.type === "ObjectProperty" && node.computed !== true) {
    const key = getPropertyName(node.key as BabelNode | undefined);
    return key !== null && METADATA_KEYS.has(key);
  }

  if (node.type === "VariableDeclarator") {
    const id = node.id as BabelNode | undefined;
    return id?.type === "Identifier" && METADATA_KEYS.has(id.name as string);
  }

  return false;
}

function collectCandidates(sourceAst: BabelNode): EditCandidate[] {
  const candidates: EditCandidate[] = [];

  function visit(value: unknown, ancestors: BabelNode[]) {
    if (!isNode(value)) {
      if (Array.isArray(value)) {
        for (const item of value) {
          visit(item, ancestors);
        }
      }
      return;
    }

    if (isMetadata(value)) {
      return;
    }

    const nextAncestors = [...ancestors, value];

    if (value.type === "JSXAttribute") {
      const name = value.name as BabelNode | undefined;
      const attributeValue = value.value as BabelNode | undefined;
      const nameText = getPropertyName(name);

      if (attributeValue?.type === "StringLiteral") {
        addCandidate(
          candidates,
          nameText,
          attributeValue,
          value,
          ancestors,
          "jsx-string"
        );
      } else if (attributeValue?.type === "JSXExpressionContainer") {
        const expression = attributeValue.expression as BabelNode | undefined;

        if (isSupportedLiteral(expression)) {
          addCandidate(
            candidates,
            nameText,
            expression,
            value,
            ancestors,
            "expression"
          );
        }
      }
    }

    if (value.type === "ObjectProperty" && value.computed !== true) {
      const key = value.key as BabelNode | undefined;
      const propertyValue = value.value as BabelNode | undefined;

      if (isSupportedLiteral(propertyValue)) {
        addCandidate(
          candidates,
          getPropertyName(key),
          propertyValue,
          value,
          ancestors,
          "expression"
        );
      }
    }

    if (value.type === "VariableDeclarator") {
      const id = value.id as BabelNode | undefined;
      const init = value.init as BabelNode | undefined;

      if (id?.type === "Identifier" && typeof id.name === "string") {
        if (isSupportedLiteral(init)) {
          addCandidate(
            candidates,
            id.name,
            init,
            value,
            ancestors,
            "expression"
          );
        }
      }
    }

    for (const [key, child] of Object.entries(value)) {
      if (NON_NODE_KEYS.has(key)) {
        continue;
      }

      visit(child, nextAncestors);
    }
  }

  visit(sourceAst, []);
  return candidates;
}

function serializeValue(value: unknown): string {
  if (value === null) {
    return "null";
  }

  if (typeof value === "string") {
    return JSON.stringify(value);
  }

  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  throw new SourceEditError(
    "UNSUPPORTED_VALUE",
    "Only string, finite number, boolean, and null values are supported"
  );
}

function serializeJsxAttributeString(value: unknown): string {
  if (typeof value !== "string") {
    throw new SourceEditError(
      "UNSUPPORTED_VALUE",
      "Raw JSX attribute values can only be replaced with strings"
    );
  }

  const escaped = value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r/g, "&#13;")
    .replace(/\n/g, "&#10;");

  return `"${escaped}"`;
}

function serializeReplacement(candidate: EditCandidate, newValue: unknown) {
  if (candidate.syntax === "jsx-string") {
    return serializeJsxAttributeString(newValue);
  }

  return serializeValue(newValue);
}

/**
 * Why a literal isn't a value to edit, or null when it is one.
 *
 * Only what a scene is made from is edited: sizes, colours, names. A module's
 * name in an `import` or `require` is code, not a value. Changed, it decides what
 * runs, and in a file the dev server's Node also loads, as a server render does, a
 * `data:` URL there would run in Node. An object's key names a property rather
 * than holding a value.
 */
function refusalFor(node: BabelNode, parent: BabelNode | undefined): string | null {
  if (!parent) {
    return null;
  }

  const isSource =
    ((parent.type === "ImportDeclaration" ||
      parent.type === "ExportNamedDeclaration" ||
      parent.type === "ExportAllDeclaration") &&
      parent.source === node) ||
    parent.type === "ImportExpression" ||
    parent.type === "TSExternalModuleReference" ||
    parent.type === "TSImportType" ||
    parent.type === "ImportAttribute" ||
    (parent.type === "CallExpression" && isModuleLoader(parent.callee as BabelNode | undefined));

  if (isSource) {
    return "it names a module to load, which is code rather than a value";
  }

  if (
    (parent.type === "ObjectProperty" ||
      parent.type === "ObjectMethod" ||
      parent.type === "ClassProperty" ||
      parent.type === "ClassMethod" ||
      parent.type === "ClassPrivateProperty" ||
      parent.type === "TSPropertySignature" ||
      parent.type === "TSEnumMember") &&
    (parent.key === node || parent.id === node)
  ) {
    return "it is the name of a property, not its value";
  }

  return null;
}

/** `import(...)`, `require(...)`, `require.resolve(...)`, `importScripts(...)`. */
function isModuleLoader(callee: BabelNode | undefined): boolean {
  if (!callee) {
    return false;
  }
  if (callee.type === "Import") {
    return true;
  }
  if (callee.type === "Identifier") {
    return callee.name === "require" || callee.name === "importScripts";
  }
  if (callee.type === "MemberExpression") {
    const object = callee.object as BabelNode | undefined;
    return object?.type === "Identifier" && object.name === "require";
  }
  return false;
}

type LiteralHit = { node: BabelNode; parent: BabelNode | undefined };

/**
 * The literal starting at a 1-based line and column, outside any hand-written
 * metadata, with the node it sits directly in.
 */
function findLiteralAt(sourceAst: BabelNode, line: number, column: number): LiteralHit | null {
  return findLiteral(sourceAst, (start) => start.line === line && start.column + 1 === column);
}

/** The literal starting at a character offset into the parsed text. */
function findLiteralAtOffset(sourceAst: BabelNode, offset: number): LiteralHit | null {
  return findLiteral(sourceAst, (_start, node) => node.start === offset);
}

function findLiteral(
  sourceAst: BabelNode,
  matches: (start: { line: number; column: number }, node: BabelNode) => boolean
): LiteralHit | null {
  let found: LiteralHit | null = null;

  function visit(value: unknown, parent: BabelNode | undefined) {
    if (found) {
      return;
    }
    if (!isNode(value)) {
      if (Array.isArray(value)) {
        for (const item of value) {
          visit(item, parent);
        }
      }
      return;
    }
    if (isMetadata(value)) {
      return;
    }

    const start = value.loc?.start as { line: number; column: number } | undefined;
    if (start && matches(start, value) && isSupportedLiteral(value)) {
      found = { node: value, parent };
      return;
    }

    for (const [key, child] of Object.entries(value)) {
      if (!NON_NODE_KEYS.has(key)) {
        visit(child, value);
      }
    }
  }

  visit(sourceAst, undefined);
  return found;
}

/** A new value written the way the old one was, so a colour stays `0x88aa55`. */
function hexLike(expected: string, value: unknown): string | null {
  const match = /^0[xX]([0-9a-fA-F]+)$/.exec(expected);
  if (!match || typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return null;
  }
  const digits = value.toString(16).padStart(match[1].length, "0");
  const upper = /[A-F]/.test(match[1]) && !/[a-f]/.test(match[1]);
  return `${expected.slice(0, 2)}${upper ? digits.toUpperCase() : digits}`;
}

/**
 * Rewrites the literal at an exact position, if it still reads `expected`.
 *
 * The inspector learns positions at build time, and a file can change before
 * Save is pressed — an edit in the editor, or a previous Save that shifted
 * the line. Checking the text at the position, not just that a literal is
 * there, is what keeps a stale position from landing on a different value
 * that happens to start in the same place.
 */
/**
 * A string written with the quotes the old one used, so `'red'` becomes `'blue'`
 * rather than `"blue"`. Anything else is written as serializeValue writes it.
 */
function quotedLike(expected: string, value: unknown): string | null {
  if (typeof value !== "string" || !expected.startsWith("'")) {
    return null;
  }
  const inner = JSON.stringify(value)
    .slice(1, -1)
    .replace(/\\"/g, '"')
    .replace(/'/g, "\\'");
  return `'${inner}'`;
}

/** The text a value is written as, in the style of the literal it replaces. */
function replacementFor(expected: string, value: unknown): string {
  return hexLike(expected, value) ?? quotedLike(expected, value) ?? serializeValue(value);
}

/**
 * The replacement as it can stand where the old literal stood. A negative number
 * right after a minus sign would read as `--`: `x-1` changed to -2 is `x-(-2)`.
 */
function fitted(source: string, start: number, replacement: string): string {
  return replacement.startsWith("-") && /[-+]$/.test(source.slice(0, start)) ? `(${replacement})` : replacement;
}

/** The edited file has to parse: whatever was changed, a save never breaks a file. */
function checkParses(content: string, file: string): string {
  try {
    parse(content, { sourceFilename: file, sourceType: "module", plugins: pluginsFor(file) });
  } catch (error) {
    throw new SourceEditError(
      "UNSUPPORTED_VALUE",
      `That value would leave ${file} unable to parse (${(error as Error).message}), so nothing was saved.`
    );
  }
  return content;
}

function editAtPosition(source: string, ast: BabelNode, request: EditRequest): string {
  const line = request.line;
  const column = request.column as number;
  const expected = request.expected as string;
  const hit = findLiteralAt(ast, line, column);

  if (!hit) {
    throw new SourceEditError(
      "STALE_LOCATION",
      `No editable value starts at line ${line}, column ${column} of ${request.file}. ` +
        "The file has changed since the inspector read it; select the object again."
    );
  }

  const range = getNodeRange(hit.node);
  const current = source.slice(range.start, range.end);

  if (current !== expected) {
    throw new SourceEditError(
      "STALE_LOCATION",
      `Line ${line}, column ${column} of ${request.file} now reads ${current}, not ` +
        `${expected}. The file has changed since the inspector read it; select the ` +
        "object again."
    );
  }

  const refusal = refusalFor(hit.node, hit.parent);
  if (refusal) {
    throw new SourceEditError(
      "UNSUPPORTED_VALUE",
      `${current} at line ${line}, column ${column} of ${request.file} can't be edited: ${refusal}.`
    );
  }

  const replacement =
    hit.node.type === "StringLiteral" && hit.parent?.type === "JSXAttribute"
      ? serializeJsxAttributeString(request.newValue)
      : fitted(source, range.start, replacementFor(expected, request.newValue));

  const magicString = new MagicString(source);
  magicString.overwrite(range.start, range.end, replacement);
  return checkParses(magicString.toString(), request.file);
}

/** `<script type="module">` blocks written in a page, as the ranges of their code. */
function moduleScriptsIn(page: string): Array<{ start: number; end: number }> {
  const blocks: Array<{ start: number; end: number }> = [];
  const opening = /<script\b([^>]*)>/gi;
  for (let match = opening.exec(page); match; match = opening.exec(page)) {
    const attributes = match[1];
    const start = match.index + match[0].length;
    const close = page.toLowerCase().indexOf("</script", start);
    const end = close < 0 ? page.length : close;
    if (/\btype\s*=\s*["']?module\b/i.test(attributes) && !/\bsrc\s*=/i.test(attributes)) {
      blocks.push({ start, end });
    }
    opening.lastIndex = end;
  }
  return blocks;
}

/**
 * Rewrites a literal in a script written in a page, which is no use to a JavaScript
 * parser as a whole. The position and the text came from parsing that script when
 * it was served.
 *
 * The page's script is found and parsed again here, and the edit is made only to a
 * literal that starts at that position in it and still reads as expected. Taking the
 * caller's word for what is there let any text of the page be replaced, outside a
 * script or across one. A string is written so it can't end the script it is in.
 */
function editInPage(source: string, request: EditRequest): string {
  const { line, column, expected } = request;
  if (column === undefined || !expected) {
    throw new SourceEditError("INVALID_REQUEST", "A page's values can only be edited by position");
  }

  let offset = 0;
  for (let current = 1; current < line; current++) {
    const next = source.indexOf("\n", offset);
    if (next < 0) {
      offset = -1;
      break;
    }
    offset = next + 1;
  }
  const start = offset < 0 ? -1 : offset + column - 1;
  const stale = () =>
    new SourceEditError(
      "STALE_LOCATION",
      `Line ${line}, column ${column} of ${request.file} no longer reads ${expected}. The file has ` +
        "changed since the inspector read it; select the object again."
    );

  const block = moduleScriptsIn(source).find((script) => start >= script.start && start < script.end);
  if (start < 0 || !block) {
    throw stale();
  }

  const code = source.slice(block.start, block.end);
  let ast: BabelNode;
  try {
    ast = parse(code, { sourceType: "module", plugins: pluginsFor("page.js") }) as unknown as BabelNode;
  } catch {
    throw new SourceEditError("PARSE_ERROR", `The script at line ${line} of ${request.file} doesn't parse`);
  }

  const hit = findLiteralAtOffset(ast, start - block.start);
  if (!hit) {
    throw stale();
  }
  const range = getNodeRange(hit.node);
  if (code.slice(range.start, range.end) !== expected) {
    throw stale();
  }
  const refusal = refusalFor(hit.node, hit.parent);
  if (refusal) {
    throw new SourceEditError(
      "UNSUPPORTED_VALUE",
      `${expected} at line ${line}, column ${column} of ${request.file} can't be edited: ${refusal}.`
    );
  }

  // `</script` inside a string would end the script there and then.
  const replacement = fitted(code, range.start, replacementFor(expected, request.newValue)).replace(/</g, "\\u003c");
  const edited = code.slice(0, range.start) + replacement + code.slice(range.end);
  checkParses(edited, "page.js");
  return source.slice(0, block.start) + edited + source.slice(block.end);
}

export function editSource(source: string, request: EditRequest): string {
  const byPosition = request.column !== undefined;

  if (typeof request.file === "string" && /\.html?$/.test(request.file)) {
    return editInPage(source, request);
  }

  if (
    typeof source !== "string" ||
    typeof request.file !== "string" ||
    request.file.length === 0 ||
    !Number.isInteger(request.line) ||
    request.line < 1 ||
    (byPosition
      ? !Number.isInteger(request.column) ||
        (request.column as number) < 1 ||
        typeof request.expected !== "string" ||
        request.expected.length === 0
      : typeof request.argName !== "string" || request.argName.length === 0)
  ) {
    throw new SourceEditError("INVALID_REQUEST", "Invalid source edit request");
  }

  let ast: BabelNode;

  try {
    ast = parse(source, {
      sourceFilename: request.file,
      sourceType: "module",
      plugins: pluginsFor(request.file),
    }) as unknown as BabelNode;
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown parse error";
    throw new SourceEditError("PARSE_ERROR", `Unable to parse ${request.file}: ${message}`);
  }

  if (byPosition) {
    return editAtPosition(source, ast, request);
  }

  const candidates = collectCandidates(ast).filter(
    (candidate) => candidate.argName === request.argName
  );

  if (candidates.length === 0) {
    throw new SourceEditError(
      "ARGUMENT_NOT_FOUND",
      `Argument "${request.argName}" was not found in ${request.file}`
    );
  }

  const locationMatches = candidates.filter((candidate) =>
    candidate.locationLines.includes(request.line)
  );

  if (locationMatches.length === 0) {
    // The argument exists in this file, just not at the line asked for. Saying
    // where it does live turns a dead end into something the caller can act
    // on, and it is the difference between the two failures a consumer
    // actually hits: a stale line, and a name that is not editable at all.
    //
    // The panel reaches this constantly and cannot get past it on its own. It
    // sends `sourceRef.line`, which names the generator's call site, while a
    // hoisted constant's only location is its own declaration — so the
    // `waterLevel` -> `WATER_LEVEL` mapping that `argSources` exists to
    // support lands here every time. Reporting the declaration line does not
    // make that edit work; it makes the reason legible instead of looking
    // like the argument does not exist.
    const found = [
      ...new Set(candidates.flatMap((candidate) => candidate.locationLines)),
    ].sort((a, b) => a - b);

    throw new SourceEditError(
      "LOCATION_NOT_FOUND",
      `Argument "${request.argName}" was not found at line ${request.line} in ` +
        `${request.file}. It is declared at ${
          found.length === 1 ? `line ${found[0]}` : `lines ${found.join(", ")}`
        }.`
    );
  }

  if (locationMatches.length > 1) {
    throw new SourceEditError(
      "AMBIGUOUS_LOCATION",
      `Argument "${request.argName}" has multiple matches at line ${request.line}`
    );
  }

  const candidate = locationMatches[0];
  const range = getNodeRange(candidate.valueNode);
  const replacement =
    candidate.syntax === "jsx-string"
      ? serializeReplacement(candidate, request.newValue)
      : fitted(source, range.start, replacementFor(source.slice(range.start, range.end), request.newValue));
  const magicString = new MagicString(source);

  magicString.overwrite(range.start, range.end, replacement);
  return checkParses(magicString.toString(), request.file);
}
