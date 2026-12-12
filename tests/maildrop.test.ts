import { EventEmitter } from "node:events";
import { Duplex, Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Maildrop, {
  MaildropApiError,
  MaildropHttpError,
  MaildropResponseError,
  MaildropTimeoutError,
} from "../src/index.js";
import type { MaildropClient, MaildropOptions } from "../src/index.js";

const mockedFetch = vi.fn();
vi.stubGlobal("fetch", mockedFetch);

const runTimedRequest = async (customFetch: NonNullable<MaildropOptions["fetch"]>) => {
  vi.useFakeTimers();
  try {
    const client = Maildrop({ fetch: customFetch, timeout: 25 });
    const request = client.getStatus().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(25);
    const error = await request;
    expect(error).toBeInstanceOf(MaildropTimeoutError);
    return error;
  } finally {
    vi.useRealTimers();
  }
};

describe("Maildrop", () => {
  let maildrop: MaildropClient;
  type Request = (client: MaildropClient) => Promise<unknown>;

  beforeEach(() => {
    maildrop = Maildrop();
    mockedFetch.mockReset();
  });

  const requestWithPayload = async (payload: unknown) => {
    mockedFetch.mockResolvedValueOnce(
      new Response(JSON.stringify(payload), {
        headers: { "content-type": "application/json" },
      }),
    );

    return maildrop.getStatus().catch((error: unknown) => error);
  };

  it.each([
    [
      "gets a mailbox",
      (client: MaildropClient) => client.getMailbox({ mailbox: "test" }),
      { mailbox: "test" },
      { inbox: [] },
    ],
    [
      "gets an alternative inbox",
      (client: MaildropClient) => client.getAltInbox({ mailbox: "test" }),
      { mailbox: "test" },
      { altinbox: "alias@maildrop.cc" },
    ],
    [
      "gets statistics",
      (client: MaildropClient) => client.getStatistics({}),
      {},
      { statistics: { blocked: 1, saved: 2 } },
    ],
    [
      "gets status",
      (client: MaildropClient) => client.getStatus({}),
      {},
      { status: "operational" },
    ],
    [
      "gets a message",
      (client: MaildropClient) => client.getMessage({ mailbox: "test", id: "1" }),
      { mailbox: "test", id: "1" },
      { message: null },
    ],
    [
      "deletes a message",
      (client: MaildropClient) => client.deleteMessage({ mailbox: "test", id: "1" }),
      { mailbox: "test", id: "1" },
      { delete: true },
    ],
    [
      "pings the API",
      (client: MaildropClient) => client.ping({ message: "hello" }),
      { message: "hello" },
      { ping: "pong" },
    ],
    [
      "pings the API without a message",
      (client: MaildropClient) => client.ping(),
      {},
      { ping: "pong" },
    ],
  ] as [string, Request, Record<string, unknown>, Record<string, unknown>][])(
    "%s",
    async (_name, request, variables, expected) => {
      mockedFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ data: expected }), {
          headers: { "content-type": "application/json" },
        }),
      );

      const data = await request(maildrop);

      expect(data).toEqual(expected);
      const [url, fetchRequest] = mockedFetch.mock.calls[0];
      expect(url).toBe("https://api.maildrop.cc/graphql");
      expect(fetchRequest).toMatchObject({
        method: "POST",
        redirect: "manual",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "user-agent": "simple-maildrop",
        },
      });
      expect(JSON.parse(fetchRequest.body)).toEqual({
        query: expect.any(String),
        variables,
      });
    },
  );

  it("reports HTTP failures", async () => {
    mockedFetch.mockResolvedValueOnce(new Response("service unavailable", { status: 503 }));

    const error = await maildrop.getStatus({}).catch((requestError: unknown) => requestError);

    expect(error).toBeInstanceOf(MaildropHttpError);
    expect(error).toMatchObject({ status: 503, body: "service unavailable" });
  });

  it("reports a redirect as an HTTP error without following it", async () => {
    mockedFetch.mockResolvedValueOnce(Response.redirect("https://example.test/graphql", 307));

    const request = maildrop.getStatus();
    await expect(request).rejects.toBeInstanceOf(MaildropHttpError);
    await expect(request).rejects.toMatchObject({ status: 307, body: "" });
    expect(mockedFetch).toHaveBeenCalledExactlyOnceWith(
      "https://api.maildrop.cc/graphql",
      expect.objectContaining({ redirect: "manual" }),
    );
  });

  it("reports a redirect status without waiting for its response body", async () => {
    const cancel = vi.fn().mockRejectedValue(new Error("cancel failed"));
    const stream = new ReadableStream<Uint8Array>({ cancel });
    mockedFetch.mockResolvedValueOnce(
      new Response(stream, { status: 308, headers: { location: "https://example.test/graphql" } }),
    );
    const client = Maildrop({ timeout: 250 });

    const request = client.getStatus();
    await expect(request).rejects.toBeInstanceOf(MaildropHttpError);
    await expect(request).rejects.toMatchObject({ status: 308, body: "" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(mockedFetch.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it("reads successful responses from a Node byte stream", async () => {
    const body = Readable.from([Buffer.from('{"data":'), Buffer.from('{"status":"operational"}}')]);
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    await expect(Maildrop({ fetch }).getStatus()).resolves.toEqual({ status: "operational" });
    await vi.waitFor(() => expect(body.eventNames()).toEqual([]));
  });

  it("leaves the writable side of a half-open Node response stream usable after EOF", async () => {
    const writes: string[] = [];
    const body = new Duplex({
      allowHalfOpen: true,
      read() {
        this.push(Buffer.from('{"data":{"status":"operational"}}'));
        this.push(null);
      },
      write(chunk: Buffer, _encoding, callback) {
        writes.push(chunk.toString());
        callback();
      },
    });
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    await expect(Maildrop({ fetch }).getStatus()).resolves.toEqual({ status: "operational" });
    await vi.waitFor(() => expect(body.eventNames()).toEqual([]));
    expect(body.destroyed).toBe(false);
    await new Promise<void>((resolve) => body.end("still open", resolve));
    expect(writes).toEqual(["still open"]);
  });

  it.each([false, true])(
    "keeps a successful Node read when auto-destruction reports an error asynchronously: %s",
    async (asyncDestroy) => {
      const body = new Readable({
        read() {
          this.push(Buffer.from('{"data":{"status":"operational"}}'));
          this.push(null);
        },
        destroy(_error, callback) {
          const fail = () => callback(new Error("auto-destroy error"));
          if (asyncDestroy) setTimeout(fail, 10);
          else fail();
        },
      });
      const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

      await expect(Maildrop({ fetch }).getStatus()).resolves.toEqual({ status: "operational" });
      await vi.waitFor(() => {
        expect(body.closed).toBe(true);
        expect(body.eventNames()).toEqual([]);
      });
    },
  );

  it("coalesces synchronous readability notifications before the next byte arrives", async () => {
    const body = new Readable({ read() {} });
    const read = body.read.bind(body);
    let notified = false;
    const readCalls = vi.spyOn(body, "read").mockImplementation((size?: number) => {
      if (!notified && size !== 0) {
        notified = true;
        for (let index = 0; index < 1_024; index += 1) body.emit("readable");
        setImmediate(() => {
          body.push(Buffer.from('{"data":{"status":"operational"}}'));
          body.push(null);
        });
        return null;
      }
      return read(size);
    });
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    await expect(Maildrop({ fetch }).getStatus()).resolves.toEqual({ status: "operational" });
    expect(readCalls.mock.calls.filter(([size]) => size !== 0).length).toBeLessThan(32);
  });

  it("rejects a Node response stream that closes before reaching EOF", async () => {
    const body = new Readable({
      read() {
        this.destroy();
      },
    });
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    await expect(Maildrop({ fetch }).getStatus()).rejects.toHaveProperty(
      "cause.message",
      "Maildrop API response body closed before reaching EOF",
    );
    await vi.waitFor(() => expect(body.eventNames()).toEqual([]));
  });

  it.each([200, 503])("reports a Node body closed before reading for HTTP %s", async (status) => {
    const body = new Readable({ read() {} });
    const closed = new Promise<void>((resolve) => body.once("close", resolve));
    body.destroy();
    await closed;
    const fetch = vi.fn().mockResolvedValueOnce({ ok: status === 200, status, body });

    const request = Maildrop({ fetch }).getStatus();
    await expect(request).rejects.toBeInstanceOf(MaildropResponseError);
    await expect(request).rejects.toHaveProperty(
      "cause.message",
      "Maildrop API response body closed before reaching EOF",
    );
    await vi.waitFor(() => expect(body.eventNames()).toEqual([]));
  });

  it.each([200, 503])(
    "reports a silent Node close during a pending read for status %s",
    async (status) => {
      const body = new Readable({
        emitClose: false,
        read() {
          setImmediate(() => this.destroy());
        },
      });
      const fetch = vi.fn().mockResolvedValueOnce({ ok: status === 200, status, body });

      const request = Maildrop({ fetch, timeout: 1_000 }).getStatus();
      await expect(request).rejects.toBeInstanceOf(MaildropResponseError);
      await expect(request).rejects.toHaveProperty(
        "cause.message",
        "Maildrop API response body closed before reaching EOF",
      );
      await vi.waitFor(() => expect(body.eventNames()).toEqual([]));
    },
  );

  it.each([200, 503])(
    "reports a silent Node close that occurs between observer checks for status %s",
    async (status) => {
      const body = new Readable({
        emitClose: false,
        read() {
          setTimeout(() => this.destroy(), 24);
        },
      });
      const fetch = vi.fn().mockResolvedValueOnce({ ok: status === 200, status, body });

      vi.useFakeTimers();
      try {
        const request = Maildrop({ fetch, timeout: 25 })
          .getStatus()
          .catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(25);
        const error = await request;
        expect(error).toBeInstanceOf(MaildropResponseError);
        expect(error).toHaveProperty(
          "cause.message",
          "Maildrop API response body closed before reaching EOF",
        );
        await vi.advanceTimersByTimeAsync(60);
        expect(body.eventNames()).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("reads successful responses from a legacy async iterable byte stream", async () => {
    const body = Object.assign(new EventEmitter(), {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('{"data":{"status":"operational"}}');
        body.emit("close");
      },
    });
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    await expect(Maildrop({ fetch }).getStatus()).resolves.toEqual({ status: "operational" });
    await vi.waitFor(() => expect(body.listenerCount("error")).toBe(0));
  });

  it("accepts a legacy iterator that returns response chunks synchronously", async () => {
    const chunks = [Buffer.from('{"data":{"status":"operational"}}')][Symbol.iterator]();
    const body = { [Symbol.asyncIterator]: () => chunks };
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    await expect(Maildrop({ fetch }).getStatus()).resolves.toEqual({ status: "operational" });
  });

  it("removes legacy response listeners through the adapter's off method", async () => {
    const events = new EventEmitter();
    const body = {
      on: events.on.bind(events),
      off: events.off.bind(events),
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('{"data":{"status":"operational"}}');
        events.emit("close");
      },
    };
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    await expect(Maildrop({ fetch }).getStatus()).resolves.toEqual({ status: "operational" });
    await vi.waitFor(() => expect(events.eventNames()).toEqual([]));
  });

  it("rejects evented adapters that cannot remove listeners and guards their teardown", async () => {
    const events = new EventEmitter();
    const body = {
      on: events.on.bind(events),
      [Symbol.asyncIterator]: vi.fn(),
      destroy: vi.fn(() => events.emit("error", new Error("adapter teardown failed"))),
    };
    const fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, body });
    const client = Maildrop({ fetch });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(client.getStatus()).rejects.toHaveProperty(
        "cause.message",
        "Evented Maildrop response bodies must support listener removal",
      );
    }
    expect(body[Symbol.asyncIterator]).not.toHaveBeenCalled();
    expect(body.destroy).toHaveBeenCalledTimes(2);
    expect(events.eventNames()).toEqual(["error"]);
    expect(events.listenerCount("error")).toBe(1);
  });

  it("preserves bytes from a legacy stream that reuses its buffer", async () => {
    const body = {
      async *[Symbol.asyncIterator]() {
        const bytes = Buffer.alloc(32);
        const prefixLength = bytes.write('{"data":');
        yield bytes.subarray(0, prefixLength);
        yield new Uint8Array(0);
        const suffixLength = bytes.write('{"status":"operational"}}');
        yield bytes.subarray(0, suffixLength);
      },
    };
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    await expect(Maildrop({ fetch }).getStatus()).resolves.toEqual({ status: "operational" });
  });

  it.each([undefined, {}])(
    "rejects a custom response with an unreadable body: %s",
    async (body) => {
      const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

      const request = Maildrop({ fetch }).getStatus();
      await expect(request).rejects.toBeInstanceOf(MaildropResponseError);
      await expect(request).rejects.toHaveProperty(
        "cause.message",
        "Maildrop API response body must be a readable byte stream or null",
      );
    },
  );

  it("destroys a legacy response body even when opening its iterator fails", async () => {
    const destroy = vi.fn();
    const openIterator = vi.fn(() => {
      throw new Error("iterator setup failed");
    });
    const body = { [Symbol.asyncIterator]: openIterator, destroy };
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    await expect(Maildrop({ fetch }).getStatus()).rejects.toHaveProperty(
      "cause.message",
      "iterator setup failed",
    );
    expect(openIterator).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
  });

  it("keeps the first legacy error when opening the iterator also throws", async () => {
    const firstError = new Error("transport stopped");
    const body = Object.assign(new EventEmitter(), {
      [Symbol.asyncIterator]() {
        body.emit("error", firstError);
        throw new Error("iterator setup failed");
      },
      destroy: vi.fn().mockResolvedValue(undefined),
    });
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    await expect(Maildrop({ fetch }).getStatus()).rejects.toHaveProperty("cause", firstError);
    expect(body.destroy).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(body.eventNames()).toEqual([]));
  });

  it("guards late legacy EOF errors through close without destroying the adapter", async () => {
    const body = Object.assign(new EventEmitter(), {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('{"data":{"status":"operational"}}');
      },
      destroy: vi.fn(),
    });
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    await expect(Maildrop({ fetch }).getStatus()).resolves.toEqual({ status: "operational" });
    await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
    expect(() => body.emit("error", new Error("late EOF teardown error"))).not.toThrow();
    expect(body.destroy).not.toHaveBeenCalled();
    body.emit("close");
    await vi.waitFor(() => expect(body.eventNames()).toEqual([]));
  });

  it("bounds HTTP error bodies from a Node byte stream", async () => {
    const prefix = "x".repeat(64 * 1024);
    const body = Readable.from([Buffer.from(prefix + "more")]);
    const fetch = vi.fn().mockResolvedValueOnce({ ok: false, status: 503, body });

    const request = Maildrop({ fetch }).getStatus();
    await expect(request).rejects.toBeInstanceOf(MaildropHttpError);
    await expect(request).rejects.toMatchObject({ status: 503, body: prefix });
  });

  it("reads buffered Node bytes in bounded chunks", async () => {
    const chunkBytes = 64 * 1024;
    const body = new Readable({ read() {} });
    const read = vi.spyOn(body, "read");
    body.push(Buffer.alloc(chunkBytes, "x"));
    body.push(Buffer.alloc(chunkBytes, "y"));
    body.push(null);
    const fetch = vi.fn().mockResolvedValueOnce({ ok: false, status: 503, body });

    await expect(Maildrop({ fetch }).getStatus()).rejects.toMatchObject({
      status: 503,
      body: "x".repeat(chunkBytes),
    });
    expect(read).toHaveBeenCalledWith(chunkBytes);
    expect(
      read.mock.results.every(({ value }) => !Buffer.isBuffer(value) || value.length <= chunkBytes),
    ).toBe(true);
  });

  it.each([200, 503])("honors a lower transport size limit for status %s", async (status) => {
    const body = Readable.from([Buffer.from('{"data":{"status":"operational"}}')]);
    const fetch = vi.fn().mockResolvedValueOnce({ ok: status === 200, status, size: 8, body });

    const request = Maildrop({ fetch }).getStatus();
    await expect(request).rejects.toBeInstanceOf(MaildropResponseError);
    await expect(request).rejects.toThrow("Maildrop API response exceeded 8 bytes");
  });

  it("returns an unread legacy iterator without advancing it on redirect", async () => {
    const self = {
      [Symbol.asyncIterator]() {
        return this;
      },
      next: vi.fn(),
      return: vi.fn().mockResolvedValue({ done: true }),
    };
    const fetch = vi.fn().mockResolvedValueOnce({ ok: false, status: 307, body: self });

    await expect(Maildrop({ fetch }).getStatus()).rejects.toMatchObject({ status: 307, body: "" });
    expect(self.return).toHaveBeenCalledOnce();
    expect(self.next).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "handles Node teardown errors when destruction is async: %s",
    async (asyncDestroy) => {
      const read = vi.fn();
      const body = new Readable({
        read,
        destroy(_error, callback) {
          const fail = () => callback(new Error("destroy failed"));
          if (asyncDestroy) setImmediate(fail);
          else fail();
        },
      });
      const closed = new Promise<void>((resolve) => body.once("close", resolve));
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockImplementationOnce(async (_input, init) => {
          init?.signal?.addEventListener("abort", () =>
            body.emit("error", new Error("fetch aborted")),
          );
          return { ok: false, status: 307, body } as unknown as Response;
        });

      const request = Maildrop({ fetch }).getStatus();
      await expect(request).rejects.toBeInstanceOf(MaildropHttpError);
      await expect(request).rejects.toMatchObject({ status: 307, body: "" });
      await closed;
      expect(body.destroyed).toBe(true);
      expect(read).not.toHaveBeenCalled();
    },
  );

  it("handles asynchronous teardown errors from an evented legacy body", async () => {
    const body = Object.assign(new EventEmitter(), {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from("redirect body");
      },
      destroy() {
        queueMicrotask(() => {
          body.emit("error", new Error("destroy failed"));
          body.emit("close");
        });
      },
    });
    const closed = new Promise<void>((resolve) => body.once("close", resolve));
    const fetch = vi.fn().mockResolvedValueOnce({ ok: false, status: 307, body });

    await expect(Maildrop({ fetch }).getStatus()).rejects.toBeInstanceOf(MaildropHttpError);
    await closed;
    await vi.waitFor(() => expect(body.listenerCount("error")).toBe(0));
  });

  it("observes transport abort errors after an adapter closes synchronously", async () => {
    const body = Object.assign(new EventEmitter(), {
      [Symbol.asyncIterator]: () => ({ next: vi.fn() }),
      destroy: () => body.emit("close"),
    });
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(async (_input, init) => {
      const reportAbort = () => body.emit("error", new Error("fetch aborted"));
      init?.signal?.addEventListener("abort", reportAbort);
      return { ok: false, status: 307, body } as unknown as Response;
    });

    await expect(Maildrop({ fetch }).getStatus()).rejects.toBeInstanceOf(MaildropHttpError);
    await vi.waitFor(() => expect(body.listenerCount("error")).toBe(0));
  });

  it("accepts an asynchronous legacy EOF after the transport closes", async () => {
    const body = Object.assign(new EventEmitter(), {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('{"data":{"status":"operational"}}');
        body.emit("close");
        await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
      },
      destroy: vi.fn(),
    });
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    await expect(Maildrop({ fetch }).getStatus()).resolves.toEqual({ status: "operational" });
    expect(body.destroy).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(body.eventNames()).toEqual([]));
  });

  it.each([false, true])(
    "reports a stalled legacy read after close when abort emits an error: %s",
    async (abortEmitsError) => {
      const stop = vi.fn().mockResolvedValue({ done: true });
      const body = Object.assign(new EventEmitter(), {
        [Symbol.asyncIterator]() {
          return {
            next: () =>
              new Promise<never>(() => {
                setImmediate(() => body.emit("close"));
              }),
            return: stop,
          };
        },
      });
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockImplementationOnce(async (_input, init) => {
          if (abortEmitsError) {
            init?.signal?.addEventListener("abort", () =>
              body.emit("error", new Error("transport abort failed")),
            );
          }
          return { ok: true, status: 200, body } as unknown as Response;
        });

      vi.useFakeTimers();
      try {
        const request = Maildrop({ fetch, timeout: 25 })
          .getStatus()
          .catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(25);
        const error = await request;
        expect(error).toBeInstanceOf(MaildropResponseError);
        expect(error).toHaveProperty(
          "cause.message",
          "Maildrop API response body closed before reaching EOF",
        );
      } finally {
        vi.useRealTimers();
      }
      expect(stop).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(body.eventNames()).toEqual([]));
    },
  );

  it("observes destruction errors after a Node response stream has ended", async () => {
    const body = new Readable({
      autoDestroy: false,
      read() {
        this.push(null);
      },
      destroy(_error, callback) {
        setImmediate(() => callback(new Error("late destroy failure")));
      },
    });
    const ended = new Promise<void>((resolve) => body.once("end", resolve));
    body.resume();
    await ended;
    const closed = new Promise<void>((resolve) => body.once("close", resolve));
    const fetch = vi.fn().mockResolvedValueOnce({ ok: false, status: 307, body });

    await expect(Maildrop({ fetch }).getStatus()).rejects.toBeInstanceOf(MaildropHttpError);
    await closed;
    await vi.waitFor(() => expect(body.listenerCount("error")).toBe(0));
  });

  it("removes teardown observers from a Node response stream with close events disabled", async () => {
    const body = new Readable({
      emitClose: false,
      read() {},
      destroy(_error, callback) {
        setImmediate(() => callback(null));
      },
    });
    const fetch = vi.fn().mockResolvedValueOnce({ ok: false, status: 307, body });

    await expect(Maildrop({ fetch }).getStatus()).rejects.toBeInstanceOf(MaildropHttpError);
    await vi.waitFor(() => {
      expect(body.closed).toBe(true);
      expect(body.listenerCount("error")).toBe(0);
      expect(body.listenerCount("close")).toBe(0);
    });
  });

  it("removes teardown observers from a Node response stream that was already closed", async () => {
    const body = new Readable({ read() {} });
    const closed = new Promise<void>((resolve) => body.once("close", resolve));
    body.destroy();
    await closed;
    const fetch = vi.fn().mockResolvedValueOnce({ ok: false, status: 307, body });

    await expect(Maildrop({ fetch }).getStatus()).rejects.toBeInstanceOf(MaildropHttpError);
    await vi.waitFor(() => {
      expect(body.listenerCount("error")).toBe(0);
      expect(body.listenerCount("close")).toBe(0);
    });
  });

  it("shares observers when a Node stream is repeatedly canceled during silent destruction", async () => {
    let finishDestroy: (() => void) | undefined;
    const body = new Readable({
      emitClose: false,
      read() {},
      destroy(_error, callback) {
        finishDestroy = () => callback(null);
      },
    });
    body.destroy();
    const fetch = vi.fn().mockResolvedValue({ ok: false, status: 307, body });
    const client = Maildrop({ fetch });

    for (let attempt = 0; attempt < 4; attempt += 1) {
      await expect(client.getStatus()).rejects.toBeInstanceOf(MaildropHttpError);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(body.listenerCount("error")).toBe(1);
    expect(body.listenerCount("close")).toBe(1);
    finishDestroy?.();
    await vi.waitFor(() => {
      expect(body.listenerCount("error")).toBe(0);
      expect(body.listenerCount("close")).toBe(0);
    });
  });

  it("guards an evented body until the transport closes after returning its iterator", async () => {
    const stop = vi.fn().mockResolvedValue({ done: true });
    const next = vi.fn().mockResolvedValue({ value: Buffer.alloc(64 * 1024), done: false });
    const body = Object.assign(new EventEmitter(), {
      [Symbol.asyncIterator]: () => ({ next, return: stop }),
    });
    const fetch = vi.fn().mockResolvedValueOnce({ ok: false, status: 503, body });

    await expect(Maildrop({ fetch }).getStatus()).rejects.toBeInstanceOf(MaildropHttpError);
    expect(stop).toHaveBeenCalledOnce();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(body.listenerCount("error")).toBe(1);
    expect(() => body.emit("error", new Error("late transport error"))).not.toThrow();
    body.emit("close");
    await vi.waitFor(() => expect(body.eventNames()).toEqual([]));
  });

  it("keeps just one teardown guard for an evented body with no completion signal", async () => {
    const destroy = vi.fn();
    const body = Object.assign(new EventEmitter(), {
      [Symbol.asyncIterator]: () => ({ next: vi.fn() }),
      destroy,
    });
    const fetch = vi.fn().mockResolvedValue({ ok: false, status: 307, body });
    const client = Maildrop({ fetch });

    await expect(client.getStatus()).rejects.toMatchObject({ status: 307 });
    await expect(client.getStatus()).rejects.toMatchObject({ status: 307 });
    expect(destroy).toHaveBeenCalledTimes(2);
    expect(body.listenerCount("error")).toBe(1);
    expect(body.listenerCount("close")).toBe(1);
    body.emit("close");
    body.emit("close");
    await vi.waitFor(() => expect(body.eventNames()).toEqual([]));
  });

  it("guards an evented body until every overlapping iterator teardown finishes", async () => {
    let finishFirst: (() => void) | undefined;
    const firstClosed = new Promise<IteratorResult<Uint8Array>>((resolve) => {
      finishFirst = () => resolve({ done: true, value: undefined });
    });
    const open = vi
      .fn()
      .mockReturnValueOnce({ next: vi.fn(), return: () => firstClosed })
      .mockReturnValueOnce({ next: vi.fn(), return: () => Promise.resolve({ done: true }) });
    const body = Object.assign(new EventEmitter(), {
      [Symbol.asyncIterator]: open,
      destroy: () => body.emit("close"),
    });
    const fetch = vi.fn().mockResolvedValue({ ok: false, status: 307, body });
    const client = Maildrop({ fetch });

    try {
      await expect(client.getStatus()).rejects.toMatchObject({ status: 307 });
      await expect(client.getStatus()).rejects.toMatchObject({ status: 307 });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(body.listenerCount("error")).toBe(1);
      expect(() => body.emit("error", new Error("first iterator is still closing"))).not.toThrow();
    } finally {
      finishFirst?.();
    }
    await vi.waitFor(() => expect(body.eventNames()).toEqual([]));
  });

  it("keeps observing teardown errors when cancellation ends an active read", async () => {
    let finishRead: (() => void) | undefined;
    let finishDestroy: (() => void) | undefined;
    const destroyed = new Promise<void>((resolve) => {
      finishDestroy = resolve;
    });
    const next = vi.fn(
      () =>
        new Promise<IteratorResult<Uint8Array>>((resolve) => {
          finishRead = () => resolve({ done: true, value: undefined });
        }),
    );
    const body = Object.assign(new EventEmitter(), {
      [Symbol.asyncIterator]: () => ({ next }),
      destroy: () => {
        finishRead?.();
        body.emit("close");
        return destroyed;
      },
    });
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    try {
      await runTimedRequest(fetch);
      expect(next).toHaveBeenCalledOnce();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(() => body.emit("error", new Error("late teardown error"))).not.toThrow();
    } finally {
      finishDestroy?.();
    }
    await vi.waitFor(() => expect(body.listenerCount("error")).toBe(0));
  });

  it("closes the iterator even while its adapter waits for closure during destruction", async () => {
    let finishDestroy: (() => void) | undefined;
    const destruction = new Promise<void>((resolve) => {
      finishDestroy = resolve;
    });
    const stop = vi.fn(async () => {
      finishDestroy?.();
      return { done: true };
    });
    const next = vi.fn().mockResolvedValue({ value: Buffer.alloc(64 * 1024), done: false });
    const body = Object.assign(new EventEmitter(), {
      [Symbol.asyncIterator]: () => ({ next, return: stop }),
      destroy: () => destruction,
    });
    const fetch = vi.fn().mockResolvedValueOnce({ ok: false, status: 503, body });

    await expect(Maildrop({ fetch }).getStatus()).rejects.toBeInstanceOf(MaildropHttpError);
    expect(stop).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(body.listenerCount("error")).toBe(0));
  });

  it.each([false, true])(
    "guards legacy iterator closure when destroy returns a promise: %s",
    async (returnsPromise) => {
      let returnIterator: (() => void) | undefined;
      const iteratorClosed = new Promise<IteratorResult<Uint8Array>>((resolve) => {
        returnIterator = () => resolve({ done: true, value: undefined });
      });
      const body = Object.assign(new EventEmitter(), {
        [Symbol.asyncIterator]: () => ({ next: vi.fn(), return: () => iteratorClosed }),
        destroy() {
          body.emit("close");
          return returnsPromise ? Promise.resolve() : undefined;
        },
      });
      const fetch = vi.fn().mockResolvedValueOnce({ ok: false, status: 307, body });

      try {
        await expect(Maildrop({ fetch }).getStatus()).rejects.toMatchObject({ status: 307 });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(() => body.emit("error", new Error("late iterator teardown error"))).not.toThrow();
      } finally {
        returnIterator?.();
      }
      await vi.waitFor(() => expect(body.eventNames()).toEqual([]));
    },
  );

  it("aborts the transport when truncating a legacy async iterable HTTP error body", async () => {
    const destroy = vi.fn();
    const finish = vi.fn();
    const prefix = "x".repeat(64 * 1024);
    const body = {
      destroy,
      async *[Symbol.asyncIterator]() {
        try {
          yield Buffer.from(prefix + "more");
        } finally {
          finish();
        }
      },
    };
    const fetch = vi.fn<typeof globalThis.fetch>();
    fetch.mockResolvedValueOnce({ ok: false, status: 503, body } as unknown as Response);

    const request = Maildrop({ fetch }).getStatus();
    await expect(request).rejects.toMatchObject({ status: 503, body: prefix });
    await vi.waitFor(() => expect(finish).toHaveBeenCalledOnce());
    expect(destroy).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it("cleans up a legacy iterator that rejects without masking its read error", async () => {
    const readError = new Error("read failed");
    const stop = vi.fn().mockRejectedValue(new Error("cleanup failed"));
    const destroy = vi.fn(() => {
      throw new Error("destroy failed");
    });
    const iterator = { next: vi.fn().mockRejectedValue(readError), return: stop };
    const body = { [Symbol.asyncIterator]: () => iterator, destroy };
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    const error = await Maildrop({ fetch })
      .getStatus()
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(MaildropResponseError);
    expect((error as Error).cause).toBe(readError);
    expect(destroy).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
  });

  it.each([
    { name: "successful Fetch response", status: 200, errorClass: MaildropResponseError },
    { name: "HTTP error Fetch response", status: 503, errorClass: TypeError },
    {
      name: "response from a custom adapter",
      status: 200,
      errorClass: MaildropResponseError,
      custom: true,
    },
  ])("rejects a partially consumed $name", async ({ status, errorClass, custom }) => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("discarded prefix"));
        controller.enqueue(encoder.encode('{"data":{"status":"operational"}}'));
        controller.close();
      },
    });
    const response = custom ? { ok: true, status, body } : new Response(body, { status });
    const reader = body.getReader();
    await reader.read();
    reader.releaseLock();
    mockedFetch.mockResolvedValueOnce(response);

    await expect(maildrop.getStatus()).rejects.toBeInstanceOf(errorClass);
  });

  it("rejects a partially consumed Node response stream", async () => {
    const body = Readable.from([
      Buffer.from("discarded prefix"),
      Buffer.from('{"data":{"status":"operational"}}'),
    ]);
    await body.iterator({ destroyOnReturn: false }).next();
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    try {
      await expect(Maildrop({ fetch }).getStatus()).rejects.toBeInstanceOf(MaildropResponseError);
      expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
      expect(body.destroyed).toBe(true);
    } finally {
      body.destroy();
    }
  });

  it("retains a bounded prefix of an HTTP error body and cancels its stream", async () => {
    const prefix = "x".repeat(64 * 1024 - 1);
    const encoder = new TextEncoder();
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(prefix));
        controller.enqueue(encoder.encode("y remaining text"));
      },
      cancel,
    });
    mockedFetch.mockResolvedValueOnce(new Response(stream, { status: 503 }));

    const request = maildrop.getStatus();
    await expect(request).rejects.toBeInstanceOf(MaildropHttpError);
    await expect(request).rejects.toMatchObject({ status: 503, body: prefix + "y" });
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    expect(mockedFetch.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it.each([undefined, 64 * 1024, 128 * 1024])(
    "stops reading a full HTTP error prefix with transport size %s",
    async (size) => {
      const prefix = "x".repeat(64 * 1024);
      const cancel = vi.fn();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(prefix));
        },
        cancel,
      });
      const response = Object.assign(new Response(stream, { status: 503 }), { size });
      mockedFetch.mockResolvedValueOnce(response);
      const client = Maildrop({ timeout: 250 });

      const request = client.getStatus();
      await expect(request).rejects.toBeInstanceOf(MaildropHttpError);
      await expect(request).rejects.toMatchObject({ status: 503, body: prefix });
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    },
  );

  it("rejects oversized successful responses and cancels their streams", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(4 * 1024 * 1024).fill(32);
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.enqueue(Uint8Array.of(32));
      },
      cancel,
    });
    mockedFetch.mockResolvedValueOnce(new Response(stream));

    const request = maildrop.getStatus();
    await expect(request).rejects.toBeInstanceOf(MaildropResponseError);
    await expect(request).rejects.toThrow("Maildrop API response exceeded 8388608 bytes");
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });

  it("retains an empty HTTP error body", async () => {
    mockedFetch.mockResolvedValueOnce(new Response(null, { status: 503 }));

    await expect(maildrop.getStatus()).rejects.toMatchObject({ status: 503, body: "" });
  });

  it("rejects non-byte chunks before decoding an HTTP error", async () => {
    const body = new ReadableStream<Uint16Array>({
      start(controller) {
        controller.enqueue(Uint16Array.of(256));
        controller.close();
      },
    });
    mockedFetch.mockResolvedValueOnce(new Response(body, { status: 503 }));

    await expect(maildrop.getStatus()).rejects.toThrow(
      "Maildrop API response body must contain Uint8Array chunks",
    );
  });

  it("propagates transport failures", async () => {
    mockedFetch.mockRejectedValueOnce(new Error("network unavailable"));

    await expect(maildrop.getStatus({})).rejects.toThrow("network unavailable");
  });

  it.each([
    ["mailbox", () => maildrop.getMailbox()],
    ["mailbox", () => maildrop.getMailbox({ mailbox: " " })],
    ["mailbox", () => maildrop.getMailbox({ mailbox: " test" })],
    ["message id", () => maildrop.getMessage({ mailbox: "test", id: "" })],
  ])("rejects an empty %s before making a request", async (_name, request) => {
    await expect(request()).rejects.toThrow(/must be a non-empty string/);
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it("rejects missing message variables", async () => {
    await expect(maildrop.getMessage()).rejects.toThrow("message variables are required");
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it("supports endpoint, fetch, and timeout options", async () => {
    const customFetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ data: { status: "operational" } }), {
        headers: { "content-type": "application/json" },
      }),
    );
    const client = Maildrop({
      endpoint: "https://example.test/graphql",
      fetch: customFetch,
      timeout: 250,
    });

    await expect(client.getStatus()).resolves.toEqual({ status: "operational" });
    expect(customFetch).toHaveBeenCalledWith(
      "https://example.test/graphql",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("reports request timeouts", async () => {
    const customFetch = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const error = await runTimedRequest(customFetch);
    expect(error).toMatchObject({ timeout: 25 });
  });

  it("reports a body timeout without waiting for a stalled legacy iterator", async () => {
    let failRead: ((error: Error) => void) | undefined;
    const next = vi.fn(
      () =>
        new Promise<never>((_resolve, reject) => {
          failRead = reject;
        }),
    );
    const stop = vi.fn(() => new Promise<never>(() => {}));
    const destroy = vi.fn(() => failRead?.(new Error("stream destroyed")));
    const body = Object.assign(new EventEmitter(), {
      [Symbol.asyncIterator]: () => ({ next, return: stop }),
      destroy,
    });
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(async (_input, init) => {
      const reportAbort = () => {
        body.emit("close");
        body.emit("error", new Error("fetch aborted"));
      };
      init?.signal?.addEventListener("abort", reportAbort);
      return { ok: true, status: 200, body } as unknown as Response;
    });

    const error = await runTimedRequest(fetch);

    expect(error).toMatchObject({ timeout: 25 });
    expect(error).toHaveProperty("cause.message", "fetch aborted");
    expect(next).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("releases a pending Node read when cancellation destroys the stream silently", async () => {
    let finishDestroy: (() => void) | undefined;
    const read = vi.fn();
    const body = new Readable({
      emitClose: false,
      read,
      destroy(_error, callback) {
        finishDestroy = () => callback(null);
      },
    });
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    await expect(Maildrop({ fetch, timeout: 25 }).getStatus()).rejects.toBeInstanceOf(
      MaildropTimeoutError,
    );

    expect(read).toHaveBeenCalledOnce();
    expect(body.listenerCount("readable")).toBe(0);
    expect(body.listenerCount("end")).toBe(0);
    finishDestroy?.();
    await vi.waitFor(() => {
      expect(body.closed).toBe(true);
      expect(body.eventNames()).toEqual([]);
    });
  });

  it("lets the request deadline run during immediately available reads", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let clockAdvanced: Promise<void> | undefined;
    const empty = new Uint8Array(0);
    const body = {
      async *[Symbol.asyncIterator]() {
        clockAdvanced = new Promise<void>((resolve) => {
          setImmediate(() => {
            vi.advanceTimersByTime(25);
            resolve();
          });
        });
        for (let count = 0; count < 1_024; count += 1) yield empty;
        yield Buffer.from('{"data":{"status":"operational"}}');
      },
    };
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    try {
      await expect(Maildrop({ fetch, timeout: 25 }).getStatus()).rejects.toBeInstanceOf(
        MaildropTimeoutError,
      );
    } finally {
      await clockAdvanced;
      vi.useRealTimers();
    }
  });

  it("accepts EOF on the last read before an event-loop yield", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let clockAdvanced: Promise<void> | undefined;
    const empty = new Uint8Array(0);
    const body = {
      async *[Symbol.asyncIterator]() {
        clockAdvanced = new Promise<void>((resolve) => {
          setImmediate(() => {
            vi.advanceTimersByTime(25);
            resolve();
          });
        });
        yield Buffer.from('{"data":{"status":"operational"}}');
        for (let count = 0; count < 254; count += 1) yield empty;
      },
    };
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    try {
      await expect(Maildrop({ fetch, timeout: 25 }).getStatus()).resolves.toEqual({
        status: "operational",
      });
    } finally {
      await clockAdvanced;
      vi.useRealTimers();
    }
  });

  it("reports timeouts while streaming the response body", async () => {
    let readingAtAbort = false;
    const customFetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async (_input, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener(
              "abort",
              () => {
                readingAtAbort = response.bodyUsed;
                controller.error(new DOMException("aborted", "AbortError"));
              },
              { once: true },
            );
          },
        });
        const response = new Response(stream);
        return response;
      });
    await runTimedRequest(customFetch);
    expect(readingAtAbort).toBe(true);
  });

  it.each([0, 2_147_483_648, Number.POSITIVE_INFINITY])("rejects invalid timeout %s", (timeout) => {
    expect(() => Maildrop({ timeout })).toThrow("timeout must be a positive finite number");
  });

  it("accepts Node's largest supported timeout", () => {
    expect(() => Maildrop({ timeout: 2_147_483_647 })).not.toThrow();
  });

  it("reports GraphQL errors", async () => {
    const error = await requestWithPayload({
      errors: [{ message: "invalid query", code: "GRAPHQL_VALIDATION_FAILED" }],
    });

    expect(error).toBeInstanceOf(MaildropApiError);
    expect(error).toMatchObject({
      message: "invalid query",
      errors: [{ message: "invalid query", code: "GRAPHQL_VALIDATION_FAILED" }],
    });
  });

  it("preserves partial GraphQL data on errors", async () => {
    const error = await requestWithPayload({
      data: { status: "degraded" },
      errors: [{ message: "partial failure" }],
    });

    expect(error).toBeInstanceOf(MaildropApiError);
    expect(error).toMatchObject({ data: { status: "degraded" } });
  });

  it("reports invalid JSON responses", async () => {
    mockedFetch.mockResolvedValueOnce(
      new Response("<!doctype html>", {
        headers: { "content-type": "text/html" },
      }),
    );

    await expect(maildrop.getStatus({})).rejects.toBeInstanceOf(MaildropResponseError);
  });

  it("reports responses without data", async () => {
    mockedFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({}), {
        headers: { "content-type": "application/json" },
      }),
    );

    await expect(maildrop.getStatus({})).rejects.toThrow("Maildrop API returned no data");
  });
});
