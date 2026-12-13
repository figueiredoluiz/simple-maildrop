import type { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { nativeBodyIterator, watchNativeBody } from "./node-response-body.js";
import type { NativeBodyObservation } from "./node-response-body.js";
import { ignoreCleanupError, tryRemoveListener } from "./response-body-shared.js";
import type { ByteIterator, ErrorListener } from "./response-body-shared.js";

type LegacyByteStream = Partial<AsyncIterable<Uint8Array<ArrayBuffer>>> &
  Partial<Pick<EventEmitter, "on" | "off" | "removeListener">> & { destroy?: () => unknown };

type BodyFailure = { error: unknown };
type LegacySetup = { failure?: BodyFailure };

const getListenerRemoval = (body: LegacyByteStream): EventEmitter["removeListener"] | undefined =>
  typeof body.removeListener === "function"
    ? body.removeListener
    : typeof body.off === "function"
      ? body.off
      : undefined;

const unsubscribe = (
  body: LegacyByteStream,
  event: "close" | "error",
  listener: ErrorListener,
): void => {
  tryRemoveListener(() => getListenerRemoval(body)?.call(body, event, listener));
};

type LegacyTeardowns = {
  pending: number;
  closeCount: number;
  awaitingClose: boolean;
  release: () => void;
};

const pendingLegacyTeardowns = new WeakMap<LegacyByteStream, LegacyTeardowns>();
const incompleteLegacyEmitters = new WeakSet<LegacyByteStream>();

const watchLegacyTeardowns = (body: LegacyByteStream): LegacyTeardowns => {
  const existing = pendingLegacyTeardowns.get(body);
  if (existing) return existing;

  const guard: LegacyTeardowns = { pending: 0, closeCount: 0, awaitingClose: false, release };
  function release() {
    if (guard.pending || guard.awaitingClose) return;
    void yieldToEventLoop()
      .then(() => {
        if (guard.pending || guard.awaitingClose || pendingLegacyTeardowns.get(body) !== guard) {
          return;
        }
        pendingLegacyTeardowns.delete(body);
        unsubscribe(body, "error", ignoreCleanupError);
        unsubscribe(body, "close", onClose);
      })
      .catch(ignoreCleanupError);
  }
  const onClose = () => {
    guard.closeCount += 1;
    guard.awaitingClose = false;
    guard.release();
  };
  pendingLegacyTeardowns.set(body, guard);
  body.on?.("error", ignoreCleanupError);
  body.on?.("close", onClose);
  return guard;
};

const invalidResponseBody = () =>
  new TypeError("Maildrop API response body must be a readable byte stream or null");

const openLegacyIterator = (body: LegacyByteStream): ByteIterator => {
  const { [Symbol.asyncIterator]: open } = body;
  if (typeof open !== "function") throw invalidResponseBody();
  return Reflect.apply(open, body, []);
};

const toWebBody = (
  body: Response["body"] | LegacyByteStream | undefined,
  reportLegacyClose?: () => void,
): Response["body"] => {
  if (body === null) return body;
  if (!body) throw invalidResponseBody();
  if ("getReader" in body) return body;

  let iterator: ByteIterator | undefined;
  let streamController: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>;
  let reachedEnd = false;
  let cleanedUp = false;
  let legacyClosed = false;
  let legacySetup: LegacySetup | undefined;
  let interruptRead: (() => void) | undefined;
  let nativeObservation: NativeBodyObservation | undefined;
  const native = body instanceof Readable ? body : undefined;
  const lacksListenerRemoval = typeof body.on === "function" && !getListenerRemoval(body);
  const onBodyError = (error: unknown) => {
    if (legacySetup) {
      legacySetup.failure ??= { error };
      return;
    }
    void cleanup({ error }).catch(ignoreCleanupError);
  };
  const stopLegacyObservation = () => {
    unsubscribe(body, "error", onBodyError);
    unsubscribe(body, "close", onLegacyClose);
  };
  const onLegacyClose = () => {
    legacyClosed = true;
    reportLegacyClose?.();
  };
  const runLegacySetupStep = (step: () => void) => {
    try {
      step();
    } catch (error) {
      onBodyError(error);
    }
  };
  const startLegacyBody = () => {
    // Register both listeners and acquire the adapter's iterator before teardown.
    // A setup error can arrive synchronously, and destroy may wait for return().
    const setup: LegacySetup = {};
    legacySetup = setup;
    runLegacySetupStep(() => {
      body.on?.("error", onBodyError);
    });
    runLegacySetupStep(() => {
      body.on?.("close", onLegacyClose);
    });
    runLegacySetupStep(() => {
      iterator = openLegacyIterator(body);
    });
    legacySetup = undefined;
    if (setup.failure) onBodyError(setup.failure.error);
  };
  const cleanup = async (failure?: BodyFailure) => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (failure) streamController.error(failure.error);
    interruptRead?.();
    const closeIterator = async () => {
      // Install the teardown observer before the adapter's return() can emit.
      await Promise.resolve();
      if (!reachedEnd || native) await iterator?.return?.();
    };
    const iteratorClosed = closeIterator();
    const destroyBody = async () => {
      if (native) {
        nativeObservation?.readers.delete(onBodyError);
        if (reachedEnd) {
          nativeObservation?.release();
        } else {
          native.destroy(new DOMException("Maildrop stopped reading the response", "AbortError"));
        }
        return;
      }
      if (lacksListenerRemoval) {
        await body.destroy?.();
        return;
      }
      // An evented adapter can report teardown errors after cancellation or EOF.
      // Keep a passive guard without keeping the iterator or bridge alive.
      const guard = watchLegacyTeardowns(body);
      guard.pending += 1;
      const initialCloseCount = guard.closeCount;
      stopLegacyObservation();
      let waitsForDestroy = false;
      try {
        const destroy = reachedEnd ? undefined : body.destroy;
        const completion = destroy?.call(body) as PromiseLike<unknown> | undefined;
        waitsForDestroy = typeof completion?.then === "function";
        await completion;
      } finally {
        await iteratorClosed.catch(ignoreCleanupError);
        guard.awaitingClose ||=
          !legacyClosed && guard.closeCount === initialCloseCount && !waitsForDestroy;
        guard.pending -= 1;
        guard.release();
      }
    };
    await Promise.allSettled([destroyBody(), iteratorClosed]);
  };
  return new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      start(controller) {
        streamController = controller;
        if (lacksListenerRemoval) {
          // The adapter cannot unsubscribe. Protect abort without retaining
          // the request or adding another listener if it returns this body again.
          if (!incompleteLegacyEmitters.has(body)) {
            body.on?.("error", ignoreCleanupError);
            incompleteLegacyEmitters.add(body);
          }
          onBodyError(
            new TypeError("Evented Maildrop response bodies must support listener removal"),
          );
          return;
        }
        if (native) {
          nativeObservation = watchNativeBody(native);
          nativeObservation.readers.add(onBodyError);
          iterator = nativeBodyIterator(native);
        } else {
          startLegacyBody();
        }
      },
      async pull(controller) {
        try {
          const result = await new Promise<IteratorResult<Uint8Array<ArrayBuffer>>>(
            (resolve, reject) => {
              interruptRead = () => {
                resolve({ done: true, value: undefined });
              };
              // The stream calls pull only after start has opened the iterator.
              void Promise.resolve((iterator as ByteIterator).next()).then(resolve, reject);
            },
          );
          if (cleanedUp) return;
          if (result.done) {
            reachedEnd = true;
            controller.close();
            void cleanup().catch(ignoreCleanupError);
          } else {
            controller.enqueue(result.value);
          }
        } catch (error) {
          void cleanup().catch(ignoreCleanupError);
          throw error;
        } finally {
          interruptRead = undefined;
        }
      },
      cancel: () => cleanup(),
    },
    { highWaterMark: 0 },
  );
};

export const cancelResponseBody = async (response: Response): Promise<void> => {
  await toWebBody(response.body)?.cancel();
};

export { toWebBody };
