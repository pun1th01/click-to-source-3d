import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { findUsages } from "../src/devServer.js";
import { describeCall } from "../src/activity.js";

let server: Server | null = null;
let received: unknown = null;

afterEach(async () => {
  if (server) {
    await new Promise((resolve) => server!.close(resolve));
  }
  server = null;
});

/** A dev server whose usages endpoint records what it was asked, and answers. */
async function devServer(answer: unknown): Promise<string> {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      received = { path: request.url, method: request.method, body: JSON.parse(body || "{}") };
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
}

describe("find_usages", () => {
  it("asks the dev server, passing the trace's call sites so a helper's object is followed to its caller", async () => {
    const answer = { status: "ready", usages: [{ file: "src/a.js", line: 3 }], holders: ["rock"], truncated: false };
    const origin = await devServer(answer);

    const result = await findUsages(
      { origin },
      {
        file: "src/world.js",
        line: 52,
        column: 10,
        trace: [{ name: "makeRock", calledAt: { file: "src/world.js", line: 18, column: 16 } }],
      }
    );

    expect(result).toEqual(answer);
    expect(received).toEqual({
      path: "/__cts/usages",
      method: "POST",
      body: {
        file: "src/world.js",
        line: 52,
        column: 10,
        frames: [{ name: "makeRock", calledAt: { file: "src/world.js", line: 18, column: 16 } }],
      },
    });
  });
});

describe("the activity log", () => {
  it("says how many lines were found, and how many values change", () => {
    expect(
      describeCall("find_usages", { file: "src/a.js", line: 3 }, { result: { status: "ready", usages: [{}, {}, {}] } }, 5)
    ).toMatchObject({ detail: "src/a.js:3", result: "3 lines", status: "ok" });
    expect(
      describeCall(
        "sample_values",
        {},
        { result: { status: "answered", result: { status: "ready", changing: [{}, {}] } } },
        2000
      )
    ).toMatchObject({ result: "2 values changing", status: "ok" });
  });
});
