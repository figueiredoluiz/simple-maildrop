import { EventEmitter } from "node:events";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import Maildrop, {
  MaildropHttpError,
  MaildropResponseError,
  MaildropTimeoutError,
} from "../src/index.js";
import { runTimedRequest } from "./support/timed-request.js";

const iteratorShapes = ["body iterator", "existing separate iterator", "new iterator"] as const;
const stages = [
  "register error listener",
  "register close listener",
  "open iterator",
  "read chunk",
  "register teardown guard",
  "deadline",
  "redirect",
  "EOF",
] as const;
const destroyModes = ["absent", "synchronous close", "wait for return"] as const;
type IteratorShape = (typeof iteratorShapes)[number];
type Stage = (typeof stages)[number];
type DestroyMode = (typeof destroyModes)[number];

const cases = iteratorShapes.flatMap((shape) =>
  stages.flatMap((stage) => destroyModes.map((destroyMode) => ({ shape, stage, destroyMode }))),
);

const completion = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
};

const reportErrorDuringRegistration = (
  body: EventEmitter,
  expectedEvent: "error" | "close",
  existingListeners: number,
  error: Error,
) => {
  const onNewListener = (event: string | symbol) => {
    if (event !== expectedEvent || body.listenerCount(event) !== existingListeners) return;
    body.off("newListener", onNewListener);
    body.emit("error", error);
  };
  body.on("newListener", onNewListener);
};

const interruptRegistration = (body: EventEmitter, stage: Stage, error: Error) => {
  switch (stage) {
    case "register error listener":
      reportErrorDuringRegistration(body, "error", 0, error);
      break;
    case "register close listener":
      reportErrorDuringRegistration(body, "close", 0, error);
      break;
    case "register teardown guard":
      reportErrorDuringRegistration(body, "close", 1, new Error("teardown reported another error"));
      break;
  }
};

const startsReading = (stage: Stage) =>
  stage === "read chunk" || stage === "register teardown guard" || stage === "deadline";

const makeLifecycle = (shape: IteratorShape, stage: Stage, destroyMode: DestroyMode) => {
  const body = new EventEmitter();
  const failure = new Error("transport failed");
  const allowReturn = completion();
  const iteratorReturned = completion();
  const order: string[] = [];
  const stop = vi.fn(async () => {
    await allowReturn.promise;
    body.emit("close");
    iteratorReturned.resolve();
    return { done: true, value: undefined };
  });
  const next = vi.fn<() => IteratorResult<Buffer> | Promise<IteratorResult<Buffer>>>(() => ({
    done: true,
    value: undefined,
  }));
  if (stage === "EOF") {
    next.mockReturnValueOnce({
      done: false,
      value: Buffer.from('{"data":{"status":"operational"}}'),
    });
  } else if (stage === "read chunk" || stage === "register teardown guard") {
    next.mockImplementationOnce(() => {
      body.emit("error", failure);
      return { done: true, value: undefined };
    });
  }
  if (stage === "deadline") {
    // Keep the read pending until the request deadline cancels the bridge.
    next.mockImplementationOnce(() => new Promise<never>(() => undefined));
  }

  const methods = { next, return: stop };
  const existingIterator =
    shape === "body iterator" ? Object.assign(body, methods) : { ...methods };
  const open = vi.fn(() => {
    order.push("open");
    if (stage === "open iterator") body.emit("error", failure);
    return shape === "new iterator" ? { ...methods } : existingIterator;
  });
  const destroy = vi.fn(() => {
    order.push("destroy");
    if (destroyMode === "wait for return") return iteratorReturned.promise;
    body.emit("close");
    return undefined;
  });
  Object.assign(body, { [Symbol.asyncIterator]: open });
  if (destroyMode !== "absent") Object.assign(body, { destroy });
  interruptRegistration(body, stage, failure);

  const redirect = stage === "redirect";
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue({
    ok: !redirect,
    status: redirect ? 307 : 200,
    body,
  } as unknown as Response);
  return { body, failure, allowReturn, order, open, destroy, next, stop, fetch };
};

const checkResponse = async (stage: Stage, fixture: ReturnType<typeof makeLifecycle>) => {
  if (stage === "deadline") {
    expect(await runTimedRequest(fixture.fetch)).toBeInstanceOf(MaildropTimeoutError);
    return;
  }

  const request = Maildrop({ fetch: fixture.fetch }).getStatus();
  if (stage === "EOF") {
    await expect(request).resolves.toEqual({ status: "operational" });
  } else if (stage === "redirect") {
    await expect(request).rejects.toBeInstanceOf(MaildropHttpError);
    await expect(request).rejects.toHaveProperty("status", 307);
  } else {
    await expect(request).rejects.toBeInstanceOf(MaildropResponseError);
    await expect(request).rejects.toHaveProperty("cause", fixture.failure);
  }
};

describe("legacy response lifecycle", () => {
  it.each(["removeListener", "off"])(
    "continues legacy stream teardown when %s throws",
    async (removalMethod) => {
      const events = new EventEmitter();
      const remove = vi.fn((event: string | symbol, listener: () => void) => {
        events.removeListener(event, listener);
        if (event === "error") throw new Error("listener removal reported an error");
      });
      const stop = vi.fn().mockReturnValue({ done: true });
      const next = vi.fn();
      const destroy = vi.fn(() => {
        events.emit("close");
      });
      const body = {
        on: events.on.bind(events),
        [removalMethod]: remove,
        [Symbol.asyncIterator]: () => ({ next, return: stop }),
        destroy,
      };
      const fetch = vi.fn().mockResolvedValueOnce({ ok: false, status: 307, body });

      await expect(Maildrop({ fetch }).getStatus()).rejects.toMatchObject({ status: 307 });
      expect(next).not.toHaveBeenCalled();
      expect(stop).toHaveBeenCalledOnce();
      expect(destroy).toHaveBeenCalledOnce();
      await vi.waitFor(() => {
        expect(events.eventNames()).toEqual([]);
      });
      expect(remove.mock.calls.map(([event]) => event)).toEqual([
        "error",
        "close",
        "error",
        "close",
      ]);
    },
  );

  it.each(cases)("$stage with $shape and destroy mode $destroyMode", async (scenario) => {
    const { shape, stage, destroyMode } = scenario;
    const fixture = makeLifecycle(shape, stage, destroyMode);
    const { body, allowReturn, order, open, destroy, next, stop, fetch } = fixture;
    const reachedEnd = stage === "EOF";
    const destroyRuns = !reachedEnd && destroyMode !== "absent";

    try {
      await checkResponse(stage, fixture);
      await yieldToEventLoop();
      expect(open.mock.contexts).toEqual([body]);
      expect(order).toEqual(destroyRuns ? ["open", "destroy"] : ["open"]);
      const reads = reachedEnd ? 2 : Number(startsReading(stage));
      expect(next).toHaveBeenCalledTimes(reads);
      expect(stop.mock.contexts).toEqual(reachedEnd ? [] : [open.mock.results[0].value]);
      expect(destroy).toHaveBeenCalledTimes(destroyRuns ? 1 : 0);
      expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(!reachedEnd);
      expect(body.listenerCount("error")).toBe(1);
      expect(body.listenerCount("close")).toBe(1);
      expect(() => body.emit("error", new Error("late transport error"))).not.toThrow();
    } finally {
      allowReturn.resolve();
      if (reachedEnd) body.emit("close");
    }

    await vi.waitFor(() => {
      expect(body.eventNames()).toEqual([]);
    });
  });
});
