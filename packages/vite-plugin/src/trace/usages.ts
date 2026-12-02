import path from "node:path";
import type { ObjectUsage, UsagesAnswer, UsagesRequest } from "@click-to-source-3d/shared";
import { parseSource, type Node } from "./facts.js";

/**
 * Every line that uses an object, found by reading the code.
 *
 * It starts where the object was made and works out what holds it there: the
 * variable it is assigned to, a field such as `this.rock`, a property of an object,
 * or for an element in JSX, its `ref`. Every line in that name's reach that mentions
 * it is a use. The object is followed further:
 *
 * - Returned from the function that made it, to the call that produced this very
 *   object, which the runtime recorded, and to whatever holds it there.
 * - Passed to a function of the project's, into that function as its parameter,
 *   in this file or one it imports.
 * - Given another name, `const same = rock`, under that name too.
 *
 * What it can't follow, it doesn't guess at: an object put into an array, or passed
 * to a callback through a variable, is listed where it goes in, and no further.
 */

/** How many names, and how many lines, are followed before stopping. */
const MAX_HOLDERS = 24;
const MAX_USAGES = 300;
/** How far through returns and calls. */
const MAX_DEPTH = 5;
/**
 * The largest file read. Parsing is most of the cost, and the dev server answers
 * nothing else meanwhile: a megabyte takes about a second on a slow laptop. Code a
 * person writes is far smaller; a file this size is usually a bundled library.
 */
const MAX_FILE_BYTES = 1024 * 1024;

const NOT_CHILDREN = new Set(["loc", "start", "end", "extra", "leadingComments", "trailingComments", "innerComments", "comments", "tokens"]);

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);

const isFunction = (node: Node | undefined): boolean => !!node && FUNCTION_TYPES.has(node.type);

/** Calls whose callback runs every frame, and their kind of timing. */
const EVERY_FRAME = /(^|\.)(requestAnimationFrame|setAnimationLoop|useFrame|onBeforeRender|onAfterRender)$/;
const ON_TIMER = /(^|\.)(setInterval|setTimeout)$/;
const ON_EVENT = /(^|\.)(addEventListener|on|once)$/;

/** One parsed piece of a file: a whole module, or a script written in a page. */
type Unit = {
  file: string;
  code: string;
  program: Node;
  parents: Map<Node, Node>;
  /** The file's lines, for showing a line as written. */
  lines: string[];
  /** Functions handed to requestAnimationFrame or setAnimationLoop by name: `renderer.setAnimationLoop(animate)`. */
  loops: Set<string>;
};

export type ReadFile = (file: string) => Promise<string | null>;

function children(node: Node): Node[] {
  const found: Node[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (NOT_CHILDREN.has(key) || !value || typeof value !== "object") {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === "object" && typeof (item as Node).type === "string") {
          found.push(item as Node);
        }
      }
    } else if (typeof (value as Node).type === "string") {
      found.push(value as Node);
    }
  }
  return found;
}

function walk(node: Node, visit: (node: Node) => boolean | void): void {
  if (visit(node) === false) {
    return;
  }
  for (const child of children(node)) {
    walk(child, visit);
  }
}

/** Module scripts written in a page, as their code and where each starts. */
function pageScripts(page: string): Array<{ code: string; line: number; column: number }> {
  const scripts: Array<{ code: string; line: number; column: number }> = [];
  const opening = /<script\b([^>]*)>/gi;
  for (let match = opening.exec(page); match; match = opening.exec(page)) {
    const start = match.index + match[0].length;
    const close = page.toLowerCase().indexOf("</script", start);
    const end = close < 0 ? page.length : close;
    if (/\btype\s*=\s*["']?module\b/i.test(match[1]) && !/\bsrc\s*=/i.test(match[1])) {
      const before = page.slice(0, start);
      scripts.push({
        code: page.slice(start, end),
        line: before.split("\n").length,
        column: start - (before.lastIndexOf("\n") + 1),
      });
    }
    opening.lastIndex = end;
  }
  return scripts;
}

/** Reads and parses files once for a request. */
class Project {
  private readonly units = new Map<string, Promise<Unit[]>>();
  /** Files skipped for their size. */
  readonly tooLarge = new Set<string>();

  constructor(
    private readonly read: ReadFile,
    readonly root: string
  ) {}

  /** The parsed pieces of a file, by its path relative to the root. */
  load(file: string): Promise<Unit[]> {
    let pending = this.units.get(file);
    if (!pending) {
      pending = this.parse(file);
      this.units.set(file, pending);
    }
    return pending;
  }

  private async parse(file: string): Promise<Unit[]> {
    const text = await this.read(file);
    if (text === null) {
      return [];
    }
    if (text.length > MAX_FILE_BYTES) {
      this.tooLarge.add(file);
      return [];
    }
    const lines = text.split(/\r?\n/);
    const pieces = /\.html?$/i.test(file)
      ? pageScripts(text).map((script) => ({
          code: script.code,
          at: { startLine: script.line, startColumn: script.column },
        }))
      : [{ code: text, at: undefined }];

    const units: Unit[] = [];
    for (const piece of pieces) {
      const program = parseSource(piece.code, /\.html?$/i.test(file) ? "page.js" : file, piece.at);
      if (!program) {
        continue;
      }
      const parents = new Map<Node, Node>();
      walk(program, (node) => {
        for (const child of children(node)) {
          parents.set(child, node);
        }
      });
      const loops = new Set<string>();
      for (const match of piece.code.matchAll(/(?:requestAnimationFrame|setAnimationLoop)\(\s*([A-Za-z_$][\w$]*)\s*\)/g)) {
        loops.add(match[1]);
      }
      units.push({ file, code: piece.code, program, parents, lines, loops });
    }
    return units;
  }

  /** A relative import's file, by the extensions Vite would try. */
  async resolveImport(from: string, source: string): Promise<string | null> {
    if (!source.startsWith(".")) {
      return null;
    }
    const base = path.posix.join(path.posix.dirname(from), source);
    const candidates = [base, ...[".js", ".ts", ".jsx", ".tsx", ".mjs"].map((ext) => base + ext), ...["/index.js", "/index.ts"].map((index) => base + index)];
    // `import "./a.js"` written for a file that is really a.ts.
    if (/\.js$/.test(base)) {
      candidates.push(base.replace(/\.js$/, ".ts"), base.replace(/\.js$/, ".tsx"));
    }
    for (const candidate of candidates) {
      if ((await this.load(candidate)).length > 0) {
        return candidate;
      }
    }
    return null;
  }
}

const lineOf = (node: Node) => node.loc?.start.line ?? 0;
const columnOf = (node: Node) => (node.loc?.start.column ?? 0) + 1;
const textOf = (unit: Unit, node: Node) => unit.code.slice(node.start ?? 0, node.end ?? 0);

/** The smallest node starting at a 1-based line and column that makes or is an object. */
function nodeAt(unit: Unit, line: number, column: number | undefined): Node | null {
  let found: Node | null = null;
  walk(unit.program, (node) => {
    const start = node.loc?.start;
    if (!start) {
      return;
    }
    if (start.line > line) {
      return false;
    }
    if (
      start.line === line &&
      (column === undefined || start.column + 1 === column) &&
      ["NewExpression", "CallExpression", "JSXElement", "JSXOpeningElement", "OptionalCallExpression"].includes(node.type)
    ) {
      found ??= node.type === "JSXOpeningElement" ? (unit.parents.get(node) ?? node) : node;
    }
  });
  return found;
}

/** A name for the function a node is in, as the panel names functions. */
function functionNameOf(unit: Unit, node: Node): string {
  for (let current: Node | undefined = node; current; current = unit.parents.get(current)) {
    if (!isFunction(current)) {
      continue;
    }
    const id = current.id as Node | null | undefined;
    if (id?.name) {
      return id.name as string;
    }
    const parent = unit.parents.get(current);
    if (current.type === "ClassMethod" || current.type === "ObjectMethod" || current.type === "ClassPrivateMethod") {
      const key = current.key as Node;
      const method = (key.name ?? key.value ?? "method") as string;
      const owner = findUp(unit, current, (candidate) => candidate.type === "ClassDeclaration" || candidate.type === "ClassExpression");
      const className = (owner?.id as Node | null | undefined)?.name as string | undefined;
      return className ? `${className}.${method}` : method;
    }
    if (parent?.type === "VariableDeclarator" && (parent.id as Node).type === "Identifier") {
      return (parent.id as Node).name as string;
    }
    if (parent?.type === "AssignmentExpression") {
      return textOf(unit, parent.left as Node);
    }
    if (parent?.type === "CallExpression") {
      // A callback: named after what it is given to, `useFrame(() => …)`.
      return `${textOf(unit, parent.callee as Node)} callback`;
    }
    if (parent?.type === "ObjectProperty" || parent?.type === "ClassProperty") {
      const key = parent.key as Node;
      return (key.name ?? key.value ?? "callback") as string;
    }
    return "callback";
  }
  return "(top level)";
}

function findUp(unit: Unit, node: Node, test: (node: Node) => boolean): Node | undefined {
  for (let current = unit.parents.get(node); current; current = unit.parents.get(current)) {
    if (test(current)) {
      return current;
    }
  }
  return undefined;
}

/** The nearest enclosing function, or the program. */
const scopeOf = (unit: Unit, node: Node): Node => findUp(unit, node, isFunction) ?? unit.program;

/** Whether a function declares a name itself, which hides the same name outside it. */
function declares(fn: Node, name: string): boolean {
  for (const param of (fn.params as Node[] | undefined) ?? []) {
    let declared = false;
    walk(param, (node) => {
      if (node.type === "Identifier" && node.name === name) {
        declared = true;
      }
      // A default value is an expression, not a declaration.
      if (node.type === "AssignmentPattern") {
        walk(node.left as Node, (inner) => {
          if (inner.type === "Identifier" && inner.name === name) {
            declared = true;
          }
        });
        return false;
      }
    });
    if (declared) {
      return true;
    }
  }
  const body = fn.body as Node | undefined;
  for (const statement of (body?.type === "BlockStatement" ? (body.body as Node[]) : [])) {
    if (statement.type === "VariableDeclaration") {
      for (const declarator of statement.declarations as Node[]) {
        if ((declarator.id as Node).type === "Identifier" && (declarator.id as Node).name === name) {
          return true;
        }
      }
    }
    if ((statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration") && (statement.id as Node | null)?.name === name) {
      return true;
    }
  }
  return false;
}

/** When a line runs, from the functions around it. */
function whenOf(unit: Unit, node: Node): string | null {
  for (let current: Node | undefined = node; current; current = unit.parents.get(current)) {
    if (!isFunction(current)) {
      continue;
    }
    const parent = unit.parents.get(current);
    if (parent?.type === "CallExpression" && (parent.arguments as Node[]).includes(current)) {
      const callee = textOf(unit, parent.callee as Node);
      if (EVERY_FRAME.test(callee)) {
        return "every frame";
      }
      if (ON_TIMER.test(callee)) {
        return callee.endsWith("setInterval") ? "on a timer" : "after a delay";
      }
      if (ON_EVENT.test(callee)) {
        const event = (parent.arguments as Node[])[0];
        return event?.type === "StringLiteral" ? `on ${event.value as string}` : "on an event";
      }
    }
    if (parent?.type === "AssignmentExpression" && /\.(onBeforeRender|onAfterRender)$/.test(textOf(unit, parent.left as Node))) {
      return "every frame";
    }
    // `function animate() { …; requestAnimationFrame(animate) }`, and the same given to setAnimationLoop.
    const name = (current.id as Node | null | undefined)?.name as string | undefined
      ?? (parent?.type === "VariableDeclarator" ? ((parent.id as Node).name as string | undefined) : undefined);
    if (name && unit.loops.has(name)) {
      return "every frame";
    }
  }
  return null;
}

/** A name, or a path such as `this.rock` or `meshRef.current`, and where it means this object. */
type Holder = {
  unit: Unit;
  /** The first part: an identifier, or `this`. */
  base: string;
  /** What follows it: `.current`, `.rock`. */
  rest: string[];
  /** Where the name is looked for. */
  scope: Node;
  depth: number;
  /** The assignment that gave it this object, which is where it is held, not a new value. */
  origin?: Node;
};

const holderText = (holder: Pick<Holder, "base" | "rest">) => [holder.base, ...holder.rest].join(".");

/** A member expression's path, `this.rock.position` as ["this", "rock", "position"], or null if computed. */
function memberPath(node: Node): string[] | null {
  if (node.type === "Identifier") {
    return [node.name as string];
  }
  if (node.type === "ThisExpression") {
    return ["this"];
  }
  if ((node.type === "MemberExpression" || node.type === "OptionalMemberExpression") && !node.computed) {
    const object = memberPath(node.object as Node);
    const property = (node.property as Node).name as string | undefined;
    return object && property ? [...object, property] : null;
  }
  return null;
}

class Finder {
  private readonly usages = new Map<string, ObjectUsage>();
  private readonly holders: Holder[] = [];
  private readonly seenHolders = new Set<string>();
  truncated = false;

  constructor(
    private readonly project: Project,
    private readonly request: UsagesRequest
  ) {}

  add(unit: Unit, node: Node, what: string, via: string): void {
    if (this.usages.size >= MAX_USAGES) {
      this.truncated = true;
      return;
    }
    const line = lineOf(node);
    const key = `${unit.file}:${line}`;
    const existing = this.usages.get(key);
    if (existing) {
      if (!existing.what.split(", ").includes(what)) {
        existing.what = `${existing.what}, ${what}`;
      }
      return;
    }
    this.usages.set(key, {
      file: unit.file,
      function: functionNameOf(unit, node),
      line,
      column: columnOf(node),
      code: (unit.lines[line - 1] ?? "").trim().slice(0, 160),
      what,
      via,
      when: whenOf(unit, node),
    });
  }

  private addHolder(holder: Holder): void {
    const key = `${holder.unit.file}|${holder.scope.start}|${holderText(holder)}`;
    if (this.seenHolders.has(key)) {
      return;
    }
    if (this.holders.length >= MAX_HOLDERS) {
      this.truncated = true;
      return;
    }
    this.seenHolders.add(key);
    this.holders.push(holder);
  }

  /**
   * What holds a value made or found at `node`: walks out through what doesn't
   * change it (parentheses, `await`, a type assertion) to where it is kept.
   */
  async holdersOf(unit: Unit, node: Node, depth: number, rest: string[] = []): Promise<void> {
    let value = node;
    let parent = unit.parents.get(value);
    while (
      parent &&
      (parent.type === "TSAsExpression" ||
        parent.type === "TSNonNullExpression" ||
        parent.type === "TSSatisfiesExpression" ||
        parent.type === "AwaitExpression" ||
        parent.type === "ParenthesizedExpression" ||
        (parent.type === "ConditionalExpression" && parent.test !== value) ||
        (parent.type === "LogicalExpression" && parent.operator !== "&&"))
    ) {
      value = parent;
      parent = unit.parents.get(value);
    }
    if (!parent) {
      return;
    }

    switch (parent.type) {
      case "VariableDeclarator": {
        const id = parent.id as Node;
        if (id.type === "Identifier") {
          this.addHolder({ unit, base: id.name as string, rest, scope: scopeOf(unit, parent), depth });
        }
        return;
      }
      case "AssignmentExpression": {
        if (parent.right !== value) {
          return;
        }
        const target = memberPath(parent.left as Node);
        if (!target) {
          return;
        }
        if (target.length === 1) {
          this.addHolder({ unit, base: target[0], rest, scope: this.declaringScope(unit, parent, target[0]), depth, origin: parent });
        } else if (target[0] === "this") {
          // A field: read and written across its class.
          const owner = findUp(unit, parent, (candidate) => candidate.type === "ClassBody") ?? scopeOf(unit, parent);
          this.addHolder({ unit, base: "this", rest: [...target.slice(1), ...rest], scope: owner, depth, origin: parent });
        } else {
          this.addHolder({
            unit,
            base: target[0],
            rest: [...target.slice(1), ...rest],
            scope: this.declaringScope(unit, parent, target[0]),
            depth,
            origin: parent,
          });
        }
        return;
      }
      case "ClassProperty":
      case "ClassPrivateProperty": {
        const key = (parent.key as Node).name as string | undefined;
        const owner = findUp(unit, parent, (candidate) => candidate.type === "ClassBody");
        if (key && owner) {
          this.addHolder({ unit, base: "this", rest: [key, ...rest], scope: owner, depth });
        }
        return;
      }
      case "ObjectProperty": {
        // `{ rock: new Mesh() }`: held by whatever holds the object, under its key.
        const key = parent.computed ? null : (((parent.key as Node).name ?? (parent.key as Node).value) as string | undefined);
        const object = unit.parents.get(parent);
        if (key && object?.type === "ObjectExpression") {
          await this.holdersOf(unit, object, depth, [key, ...rest]);
        }
        return;
      }
      case "ReturnStatement":
        await this.followReturn(unit, parent, depth, rest);
        return;
      case "ArrowFunctionExpression":
        if (parent.body === value) {
          await this.followReturn(unit, parent, depth, rest);
        }
        return;
      case "CallExpression":
      case "NewExpression":
        if ((parent.arguments as Node[]).includes(value) && rest.length === 0) {
          await this.passedInto(unit, value, parent, "", depth);
        }
        return;
      case "ArrayExpression":
        if (rest.length === 0) {
          this.add(unit, value, "put in an array", "");
        }
        return;
      case "JSXExpressionContainer": {
        // `<primitive object={rock} />` and the like: the element is where it is drawn.
        return;
      }
      default:
        return;
    }
  }

  /**
   * The object given to a call: `scene.add(rock)`, `animate(rock)`. Followed into a
   * function of the project's, under its parameter's name.
   */
  private async passedInto(unit: Unit, value: Node, call: Node, via: string, depth: number): Promise<void> {
    const callee = textOf(unit, call.callee as Node);
    const short = callee.length > 40 ? `${callee.slice(0, 37)}…` : callee;
    const into = /\.add$/.test(callee)
      ? `added to ${callee.replace(/\.add$/, "")}`
      : /\.remove$/.test(callee)
        ? `removed from ${callee.replace(/\.remove$/, "")}`
        : `passed to ${short}()`;
    this.add(unit, value, into, via);

    if (depth >= MAX_DEPTH) {
      return;
    }
    const called = await this.functionCalled(unit, call.callee as Node);
    const index = (call.arguments as Node[]).indexOf(value);
    const param = (called?.fn.params as Node[] | undefined)?.[index];
    const name =
      param?.type === "Identifier"
        ? (param.name as string)
        : param?.type === "AssignmentPattern"
          ? ((param.left as Node).name as string | undefined)
          : undefined;
    if (called && name) {
      this.add(called.unit, param!, `receives it as ${name}`, name);
      this.addHolder({ unit: called.unit, base: name, rest: [], scope: called.fn, depth: depth + 1 });
    }
  }

  /** The function a name is declared in, or the file for one it doesn't declare. */
  private declaringScope(unit: Unit, node: Node, name: string): Node {
    for (let current = findUp(unit, node, isFunction); current; current = findUp(unit, current, isFunction)) {
      if (declares(current, name)) {
        return current;
      }
    }
    return unit.program;
  }

  /**
   * An object returned from a function: to the call that made this very one, which
   * the runtime recorded as the frame's `calledAt`, and to what holds it there.
   */
  private async followReturn(unit: Unit, node: Node, depth: number, rest: string[]): Promise<void> {
    if (rest.length > 0 || depth >= MAX_DEPTH) {
      return;
    }
    const fn = isFunction(node) ? node : findUp(unit, node, isFunction);
    if (!fn) {
      return;
    }
    const name = functionNameOf(unit, fn).split(".").pop()!;
    const frame = [...(this.request.frames ?? [])].reverse().find((candidate) => candidate.name === name && candidate.calledAt);
    const site = frame?.calledAt;
    if (!site) {
      return;
    }
    for (const caller of await this.project.load(site.file)) {
      const call = nodeAt(caller, site.line, site.column);
      if (call) {
        this.add(caller, call, `gets it from ${name}()`, name);
        await this.holdersOf(caller, call, depth + 1);
        return;
      }
    }
  }

  /** A function of the project's that a call calls: in this file, or one it imports. */
  private async functionCalled(unit: Unit, callee: Node): Promise<{ unit: Unit; fn: Node } | null> {
    if (callee.type !== "Identifier") {
      return null;
    }
    const name = callee.name as string;
    const local = this.declaredFunction(unit, name);
    if (local) {
      return { unit, fn: local };
    }
    for (const statement of unit.program.body as Node[]) {
      if (statement.type !== "ImportDeclaration") {
        continue;
      }
      for (const specifier of statement.specifiers as Node[]) {
        if (specifier.type === "ImportSpecifier" && (specifier.local as Node).name === name) {
          const file = await this.project.resolveImport(unit.file, (statement.source as Node).value as string);
          if (!file) {
            return null;
          }
          const imported = ((specifier.imported as Node).name ?? (specifier.imported as Node).value) as string;
          for (const other of await this.project.load(file)) {
            const fn = this.declaredFunction(other, imported);
            if (fn) {
              return { unit: other, fn };
            }
          }
        }
      }
    }
    return null;
  }

  /** A function declared at a module's top, by name: `function f() {}` or `const f = () => {}`. */
  private declaredFunction(unit: Unit, name: string): Node | null {
    for (const raw of unit.program.body as Node[]) {
      const statement = raw.type === "ExportNamedDeclaration" && raw.declaration ? (raw.declaration as Node) : raw;
      if (statement.type === "FunctionDeclaration" && (statement.id as Node | null)?.name === name) {
        return statement;
      }
      if (statement.type === "VariableDeclaration") {
        for (const declarator of statement.declarations as Node[]) {
          const init = declarator.init as Node | null;
          if ((declarator.id as Node).name === name && init && isFunction(init)) {
            return init;
          }
        }
      }
    }
    return null;
  }

  /** Every mention of a holder in its scope, each one a use. */
  async usesOf(holder: Holder): Promise<void> {
    const { unit } = holder;
    const via = holderText(holder);

    const visit = async (node: Node, ancestors: Node[]): Promise<void> => {
      if (this.truncated) {
        return;
      }
      // A function of its own that declares the same name means something else by it.
      if (node !== holder.scope && isFunction(node) && holder.base !== "this" && declares(node, holder.base)) {
        return;
      }
      // `this` means another object inside a function that isn't an arrow, or another class.
      if (holder.base === "this" && node !== holder.scope && (node.type === "ClassBody" || node.type === "FunctionDeclaration" || node.type === "FunctionExpression")) {
        return;
      }

      const matched = this.matches(holder, node);
      if (matched) {
        await this.describe(unit, matched, via, holder);
        return;
      }
      for (const child of children(node)) {
        await visit(child, [...ancestors, node]);
      }
    };
    await visit(holder.scope, []);
  }

  /** The expression a node is, when it names the holder, such as `meshRef.current` for `meshRef`. */
  private matches(holder: Holder, node: Node): Node | null {
    const parent = holder.unit.parents.get(node);
    if (holder.base === "this" ? node.type !== "ThisExpression" : node.type !== "Identifier" || node.name !== holder.base) {
      return null;
    }
    // A property name, a key, or the name in its own declaration aren't uses of the value.
    if (parent && (parent.type === "MemberExpression" || parent.type === "OptionalMemberExpression") && parent.property === node && !parent.computed) {
      return null;
    }
    if (parent?.type === "ObjectProperty" && parent.key === node && !parent.shorthand) {
      return null;
    }
    if ((parent?.type === "ClassMethod" || parent?.type === "ObjectMethod") && parent.key === node) {
      return null;
    }
    if (parent?.type === "ImportSpecifier" || parent?.type === "ExportSpecifier") {
      return null;
    }
    if (parent && isFunction(parent) && (parent.params as Node[]).includes(node)) {
      return null;
    }
    if (parent?.type === "AssignmentPattern" && parent.left === node && isFunction(holder.unit.parents.get(parent))) {
      return null;
    }

    let expression = node;
    for (const part of holder.rest) {
      const outer = holder.unit.parents.get(expression);
      if (
        !outer ||
        (outer.type !== "MemberExpression" && outer.type !== "OptionalMemberExpression") ||
        outer.object !== expression ||
        outer.computed ||
        (outer.property as Node).name !== part
      ) {
        return null;
      }
      expression = outer;
    }
    return expression;
  }

  /** What a line does with the object, from what is around the expression naming it. */
  private async describe(unit: Unit, expression: Node, via: string, holder: Holder): Promise<void> {
    const path: string[] = [];
    let current = expression;
    let parent = unit.parents.get(current);
    while (parent && (parent.type === "MemberExpression" || parent.type === "OptionalMemberExpression") && parent.object === current) {
      const property = parent.property as Node;
      path.push(parent.computed ? "[…]" : ((property.name as string | undefined) ?? "[…]"));
      current = parent;
      parent = unit.parents.get(current);
    }
    const member = path.join(".");

    if (!parent) {
      this.add(unit, expression, member ? `uses ${member}` : "uses it", via);
      return;
    }

    if (parent.type === "VariableDeclarator" && parent.id === current && !member) {
      this.add(unit, expression, `held as ${via}`, via);
      return;
    }
    if (parent.type === "AssignmentExpression" && parent.left === current) {
      if (!member && parent === holder.origin) {
        this.add(unit, expression, `held as ${via}`, via);
        return;
      }
      if (!member) {
        // Given a new value: what follows is about another object.
        this.add(unit, expression, `${via} is given a new value`, via);
        return;
      }
      this.add(unit, expression, `${parent.operator === "=" ? "sets" : "changes"} ${member}`, via);
      return;
    }
    if (parent.type === "UpdateExpression") {
      this.add(unit, expression, `changes ${member || via}`, via);
      return;
    }
    if ((parent.type === "CallExpression" || parent.type === "OptionalCallExpression") && parent.callee === current) {
      this.add(unit, expression, member ? `calls ${member}()` : `calls ${via}()`, via);
      return;
    }
    if ((parent.type === "CallExpression" || parent.type === "NewExpression") && (parent.arguments as Node[]).includes(current)) {
      const callee = textOf(unit, parent.callee as Node);
      const short = callee.length > 40 ? `${callee.slice(0, 37)}…` : callee;
      if (member) {
        this.add(unit, expression, `${member} passed to ${short}()`, via);
        return;
      }
      await this.passedInto(unit, current, parent, via, holder.depth);
      return;
    }
    if (parent.type === "VariableDeclarator" && parent.init === current && (parent.id as Node).type === "Identifier") {
      if (member) {
        this.add(unit, expression, `reads ${member}`, via);
        return;
      }
      // Another name for the same object.
      const alias = (parent.id as Node).name as string;
      this.add(unit, expression, `also called ${alias}`, via);
      this.addHolder({ unit, base: alias, rest: [], scope: scopeOf(unit, parent), depth: holder.depth });
      return;
    }
    if (parent.type === "ReturnStatement" && !member) {
      this.add(unit, expression, "returned", via);
      await this.followReturn(unit, parent, holder.depth, []);
      return;
    }
    if (parent.type === "ArrayExpression" && !member) {
      this.add(unit, expression, "put in an array", via);
      return;
    }
    this.add(unit, expression, member ? `reads ${member}` : "uses it", via);
  }

  /** Each holder's uses, including holders found along the way. */
  async run(): Promise<void> {
    for (let index = 0; index < this.holders.length; index++) {
      await this.usesOf(this.holders[index]);
    }
  }

  answer(): UsagesAnswer {
    const first = this.request.file;
    const usages = [...this.usages.values()].sort(
      (a, b) => Number(b.file === first) - Number(a.file === first) || a.file.localeCompare(b.file) || a.line - b.line
    );
    return {
      status: "ready",
      usages,
      holders: [...new Set(this.holders.map(holderText))],
      truncated: this.truncated,
    };
  }

  /** For JSX: an element's `ref`, which is how a component reaches its object. */
  refHolder(unit: Unit, element: Node): void {
    const opening = (element.type === "JSXElement" ? element.openingElement : element) as Node;
    for (const attribute of (opening.attributes as Node[]) ?? []) {
      if (attribute.type !== "JSXAttribute" || (attribute.name as Node).name !== "ref") {
        continue;
      }
      const value = (attribute.value as Node | null)?.expression as Node | undefined;
      if (!value) {
        continue;
      }
      if (value.type === "Identifier") {
        // `useRef()`'s object: the mesh is its `.current`.
        this.addHolder({
          unit,
          base: value.name as string,
          rest: ["current"],
          scope: this.declaringScope(unit, attribute, value.name as string),
          depth: 0,
        });
      } else if (isFunction(value)) {
        const param = (value.params as Node[])[0];
        if (param?.type === "Identifier") {
          this.addHolder({ unit, base: param.name as string, rest: [], scope: value, depth: 0 });
        }
      }
    }
  }
}

/**
 * Every line that uses the object made at a position. `read` gives a file's text by
 * its path relative to the project's root, or null when it can't be read.
 */
export async function findUsages(request: UsagesRequest, read: ReadFile, root = ""): Promise<UsagesAnswer> {
  const project = new Project(read, root);
  const units = await project.load(request.file);
  if (units.length === 0) {
    return {
      status: "not_found",
      reason: project.tooLarge.has(request.file)
        ? `${request.file} is over 1 MB, too large to follow every use of it without holding up the dev server.`
        : `${request.file} couldn't be read.`,
    };
  }

  for (const unit of units) {
    const made = nodeAt(unit, request.line, request.column) ?? (request.column !== undefined ? nodeAt(unit, request.line, undefined) : null);
    if (!made) {
      continue;
    }
    const finder = new Finder(project, request);
    finder.add(unit, made, "made here", "");
    if (made.type === "JSXElement" || made.type === "JSXOpeningElement") {
      finder.refHolder(unit, made);
    } else {
      await finder.holdersOf(unit, made, 0);
    }
    await finder.run();
    return finder.answer();
  }
  return {
    status: "not_found",
    reason: `Nothing that makes an object starts at line ${request.line} of ${request.file}. The file may have changed; select the object again.`,
  };
}
