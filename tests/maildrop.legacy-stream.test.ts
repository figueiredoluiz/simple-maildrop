import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import Maildrop, { MaildropHttpError, MaildropResponseError } from "../src/index.js";
import { runTimedRequest } from "./support/timed-request.js";

describe("Maildrop legacy response streams", () => {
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

  it.each([{ shadowCall: false }, { shadowCall: true }])(
    "accepts a legacy iterator that returns chunks synchronously (shadowed call: $shadowCall)",
    async ({ shadowCall }) => {
      const chunks = [Buffer.from('{"data":{"status":"operational"}}')].values();
      const open = vi.fn(() => chunks);
      if (shadowCall) Object.defineProperty(open, "call", { value: undefined });
      const body = { [Symbol.asyncIterator]: open };
      const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

      await expect(Maildrop({ fetch }).getStatus()).resolves.toEqual({ status: "operational" });
      expect(open.mock.contexts).toEqual([body]);
    },
  );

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

  it("cleans up when the iterator factory throws after a listener registration error", async () => {
    const cause = new Error("transport closed during listener registration");
    const open = vi.fn(() => {
      throw new Error("iterator setup failed after listener registration");
    });
    const destroy = vi.fn().mockResolvedValue(undefined);
    const body = Object.assign(new EventEmitter(), { [Symbol.asyncIterator]: open, destroy });
    const onNewListener = (event: string | symbol) => {
      if (event !== "close") return;
      body.removeListener("newListener", onNewListener);
      body.emit("error", cause);
    };
    body.on("newListener", onNewListener);
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    await expect(Maildrop({ fetch }).getStatus()).rejects.toHaveProperty("cause", cause);
    expect(open).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      expect(body.eventNames()).toEqual([]);
    });
  });

  it.each([{ hasReturn: true }, { hasReturn: false }])(
    "cleans up a legacy body that is already an iterator (return: $hasReturn)",
    async ({ hasReturn }) => {
      const cause = new Error("transport closed during listener registration");
      const body = new EventEmitter();
      const open = vi.fn(() => body);
      const next = vi.fn();
      const stop = vi.fn(() => {
        body.emit("close");
        return { done: true, value: undefined };
      });
      Object.assign(body, {
        [Symbol.asyncIterator]: open,
        next,
        return: hasReturn ? stop : undefined,
      });
      const onNewListener = (event: string | symbol) => {
        if (event !== "close") return;
        body.removeListener("newListener", onNewListener);
        body.emit("error", cause);
      };
      body.on("newListener", onNewListener);
      const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

      await expect(Maildrop({ fetch }).getStatus()).rejects.toHaveProperty("cause", cause);
      expect(open).toHaveBeenCalledOnce();
      expect(next).not.toHaveBeenCalled();
      expect(stop.mock.contexts).toEqual(hasReturn ? [body] : []);
      if (!hasReturn) body.emit("close");
      await vi.waitFor(() => {
        expect(body.eventNames()).toEqual([]);
      });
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

  it("reports a body timeout without waiting for a stalled legacy iterator", async () => {
    let failRead: ((error: Error) => void) | undefined;
    const next = vi.fn(
      () =>
        new Promise<never>((_resolve, reject) => {
          failRead = reject;
        }),
    );
    // Iterator teardown never finishes, so the request deadline must settle independently.
    const stop = vi.fn(() => new Promise<never>(() => undefined));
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
});
