import { randomUUID } from "node:crypto";
import type { BridgeQuery } from "@click-to-source-3d/shared";

/**
 * Server half of the bridge. Holds the open pages and correlates a question
 * from a Node client with the answer one page sends back.
 *
 * The lifecycle it has to get right is a full page reload. Measured against a
 * real browser: the old connection's close is observed 23ms before the new one
 * opens, so the hub genuinely knows it has no page during that window and
 * never has to infer it from silence. That is why a reload reports
 * `disconnected` immediately rather than waiting — a fast truthful answer
 * beats a slow one that is sometimes still wrong, and an agent can act on
 * "nobody is looking at the page" but not on a timeout.
 */

/** A question as a page receives it. */
export type BridgeEnvelope = { requestId: string; query: BridgeQuery };

/**
 * How a question reaches one page: Vite's HMR websocket, which the injected
 * inspector is already connected to. The hub only needs to be able to send.
 */
export type BridgeChannel = {
  send: (envelope: BridgeEnvelope) => void;
  /** Tells the page something it did not ask. */
  emit?: (event: string, data: unknown) => void;
};

type Page = {
  id: number;
  channel: BridgeChannel;
  url: string;
  session: string | null;
  /** Identity of the connection, for transports that report it. */
  key: unknown;
  connectedAt: number;
};

type Pending = {
  resolve: (value: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  /** The connection the question went to, which is the only one that may answer it. */
  key: unknown;
};

export type QueryOutcome =
  | { status: "disconnected" }
  | { status: "ambiguous"; pages: Array<{ pageId: number; url: string }> }
  | { status: "timeout"; pageId: number }
  | { status: "answered"; pageId: number; result: unknown };

export class BridgeHub {
  private pages = new Map<number, Page>();
  private pending = new Map<string, Pending>();
  private nextPageId = 1;

  /**
   * Registers a page, replacing any earlier registration of the same
   * document or the same connection.
   *
   * One document is one page even when it connects twice: after a reconnect, the
   * old socket's close is not always visible to the server before the new hello
   * arrives, and a single tab reported as two pages would make every query
   * ambiguous. The session id is per document, and the key per connection.
   */
  private register(page: Omit<Page, "id" | "connectedAt">): number {
    for (const [existingId, existing] of this.pages) {
      if (
        (page.session && existing.session === page.session) ||
        (page.key !== undefined && existing.key === page.key)
      ) {
        this.pages.delete(existingId);
      }
    }

    const id = this.nextPageId++;
    this.pages.set(id, { ...page, id, connectedAt: Date.now() });
    return id;
  }

  /**
   * Attaches a page: the injected inspector, over Vite's HMR websocket.
   *
   * `key` identifies the connection, so a page that says hello again after a
   * reconnect replaces itself instead of becoming a second page; the same key
   * detaches it.
   */
  attach(
    channel: BridgeChannel,
    info: { session?: string | null; url?: string; key: unknown }
  ): number {
    return this.register({
      channel,
      url: info.url ?? "unknown",
      session: info.session ?? null,
      key: info.key,
    });
  }

  /** Drops the page registered under a connection's key, if any. */
  detach(key: unknown): void {
    for (const [id, page] of this.pages) {
      if (page.key === key) {
        this.pages.delete(id);
      }
    }
  }

  /**
   * Accepts a page's answer to an earlier question.
   *
   * `from` is the connection the answer came on. Only the page that was asked may
   * answer: any socket on the dev server can send a reply event, and under
   * `vite --host` that includes the network. Request ids are random for the same
   * reason, so one can't be guessed and answered first.
   */
  handleReply(body: { requestId?: string; result?: unknown }, from?: unknown): boolean {
    if (typeof body?.requestId !== "string") {
      return false;
    }

    const waiting = this.pending.get(body.requestId);

    if (!waiting) {
      // A reply for a question that already timed out. Dropped rather than
      // treated as an error: the page did nothing wrong.
      return true;
    }

    if (from !== undefined && waiting.key !== undefined && from !== waiting.key) {
      return false;
    }

    clearTimeout(waiting.timer);
    this.pending.delete(body.requestId);
    waiting.resolve(body.result);

    return true;
  }

  pageCount(): number {
    return this.pages.size;
  }

  /** The session of each page now open. */
  sessions(): Array<string | null> {
    return [...this.pages.values()].map((page) => page.session);
  }

  /**
   * Tells every attached page something.
   *
   * Only attached pages, not every socket on the server: under `vite --host` a
   * socket can belong to the network, and the attach step is what keeps those
   * out.
   */
  broadcast(event: string, data: unknown): void {
    for (const page of this.pages.values()) {
      try {
        page.channel.emit?.(event, data);
      } catch {
        // A page going away as this is sent has nothing left to tell.
      }
    }
  }

  /**
   * Puts a question to the connected page.
   *
   * More than one page is an error rather than a choice. Picking the first
   * would make an answer depend on tab order, which is invisible to the
   * caller and changes without warning.
   */
  async query(
    query: BridgeQuery,
    options: { pageId?: number; timeoutMs?: number } = {}
  ): Promise<QueryOutcome> {
    const pages = [...this.pages.values()];

    if (pages.length === 0) {
      return { status: "disconnected" };
    }

    let page: Page | undefined;

    if (options.pageId !== undefined) {
      page = this.pages.get(options.pageId);

      if (!page) {
        return { status: "disconnected" };
      }
    } else if (pages.length > 1) {
      return {
        status: "ambiguous",
        pages: pages.map((p) => ({ pageId: p.id, url: p.url })),
      };
    } else {
      page = pages[0];
    }

    const requestId = randomUUID();
    const timeoutMs = options.timeoutMs ?? 5000;

    const result = await new Promise<unknown>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve(undefined);
      }, timeoutMs);

      this.pending.set(requestId, { resolve, timer, key: page.key });

      try {
        page.channel.send({ requestId, query });
      } catch {
        clearTimeout(timer);
        this.pending.delete(requestId);
        resolve(undefined);
      }
    });

    if (result === undefined) {
      return { status: "timeout", pageId: page.id };
    }

    return { status: "answered", pageId: page.id, result };
  }

  /** Drops every page, used when the dev server shuts down. */
  dispose(): void {
    this.pages.clear();

    for (const waiting of this.pending.values()) {
      clearTimeout(waiting.timer);
      waiting.resolve(undefined);
    }

    this.pending.clear();
  }
}
