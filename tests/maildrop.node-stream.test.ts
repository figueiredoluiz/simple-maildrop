import { Duplex, Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import Maildrop, {
  MaildropHttpError,
  MaildropResponseError,
  MaildropTimeoutError,
} from "../src/index.js";
import { watchNativeBody } from "../src/node-response-body.js";

describe("Maildrop Node response streams", () => {
  it.each(["error", "close"])(
    "rolls back failed native %s listener registration",
    async (event) => {
      const body = new Readable({ read: () => undefined });
      const setupError = new Error("listener registration failed");
      const rejectRegistration = (name: string | symbol) => {
        if (name !== event) return;
        body.off("newListener", rejectRegistration);
        throw setupError;
      };
      body.on("newListener", rejectRegistration);

      expect(() => watchNativeBody(body)).toThrow(setupError);
      expect(body.eventNames()).toEqual([]);

      const observer = watchNativeBody(body);
      expect(watchNativeBody(body)).toBe(observer);
      expect(body.listenerCount("error")).toBe(1);
      expect(body.listenerCount("close")).toBe(1);
      observer.release();
      await vi.waitFor(() => {
        expect(body.eventNames()).toEqual([]);
      });
    },
  );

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
    const body = new Readable({ read: () => undefined });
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
    const body = new Readable({ read: () => undefined });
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

  it("reports an unread Node body aborted while destruction is still pending", async () => {
    let finishDestroy: (() => void) | undefined;
    const body = new Readable({
      emitClose: false,
      read: vi.fn(),
      destroy(_error, callback) {
        finishDestroy = () => {
          callback(null);
        };
      },
    });
    body.destroy();
    expect(body.readableDidRead).toBe(false);
    expect(body.closed).toBe(false);
    const fetch = vi.fn().mockResolvedValueOnce({ ok: false, status: 503, body });

    try {
      const request = Maildrop({ fetch }).getStatus();
      await expect(request).rejects.toBeInstanceOf(MaildropResponseError);
      await expect(request).rejects.toHaveProperty(
        "cause.message",
        "Maildrop API response body closed before reaching EOF",
      );
    } finally {
      finishDestroy?.();
    }
    await vi.waitFor(() => {
      expect(body.eventNames()).toEqual([]);
    });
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
    const body = new Readable({ read: () => undefined });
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
      read: () => undefined,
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
    const body = new Readable({ read: () => undefined });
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
      read: () => undefined,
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
});
