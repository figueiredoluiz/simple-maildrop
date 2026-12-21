import type { Readable } from "node:stream";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { maxErrorBodyBytes } from "./client-core.js";
import {
  ignoreCleanupError,
  prematureBodyClose,
  tryRemoveListener,
} from "./response-body-shared.js";
import type { ByteIterator, ErrorListener } from "./response-body-shared.js";

export const nodeBodyClosedEarly = (body: Readable | undefined): boolean =>
  body?.closed === true && !body.readableEnded;

export const nativeBodyIterator = (body: Readable): ByteIterator => {
  let listening = false;
  let stopped = false;
  let notified = false;
  let wake: (() => void) | undefined;
  const notify = () => {
    notified = true;
    wake?.();
    wake = undefined;
  };
  const canRead = () => !stopped && !body.readableEnded && !body.closed;
  const readChunk = () => {
    notified = false;
    const size = body.readableObjectMode
      ? undefined
      : Math.max(1, Math.min(body.readableLength, maxErrorBodyBytes));
    return body.read(size) as Uint8Array<ArrayBuffer> | null;
  };
  const waitUntilReadable = (): Promise<void> => {
    if (notified) return yieldToEventLoop();
    return new Promise((resolve) => {
      wake = resolve;
    });
  };
  return {
    async next() {
      if (!listening) {
        listening = true;
        body.on("readable", notify);
        body.on("end", notify);
      }
      while (canRead()) {
        const chunk = readChunk();
        if (chunk !== null) return { done: false, value: chunk };
        if (!canRead()) break;
        await waitUntilReadable();
      }
      if (!stopped && !body.readableEnded) throw prematureBodyClose();
      return { done: true, value: undefined };
    },
    return() {
      return new Promise<IteratorReturnResult<undefined>>((resolve) => {
        stopped = true;
        body.removeListener("readable", notify);
        body.removeListener("end", notify);
        notify();
        resolve({ done: true, value: undefined });
      });
    },
  };
};

const observeNativeClose = (
  body: WeakRef<Readable>,
  onClose: WeakRef<() => void>,
  signal: AbortSignal,
  delay = 20,
): void => {
  // Node can close without emitting an event. Keep the stream and callback weak
  // so a stream abandoned during destruction can be collected.
  setTimeout(() => {
    if (signal.aborted) return;
    if (body.deref()?.closed === false) {
      observeNativeClose(body, onClose, signal, Math.min(delay * 2, 1_000));
    } else {
      onClose.deref()?.();
    }
  }, delay).unref();
};

export type NativeBodyObservation = {
  readers: Set<ErrorListener>;
  release: () => void;
};

const nativeBodyObservers = new WeakMap<Readable, NativeBodyObservation>();

export const watchNativeBody = (body: Readable): NativeBodyObservation => {
  const existing = nativeBodyObservers.get(body);
  if (existing) return existing;

  const observation = new AbortController();
  const readers = new Set<ErrorListener>();
  const stop = () => {
    if (observation.signal.aborted) return;
    observation.abort();
    nativeBodyObservers.delete(body);
    tryRemoveListener(() => body.removeListener("error", onError));
    tryRemoveListener(() => body.removeListener("close", onClose));
  };
  const reportError = (error: unknown) => {
    for (const reader of readers) reader(error);
  };
  const onError = (error: unknown) => {
    if (!body.readableEnded) reportError(error);
    // Node queues its terminal error after marking the stream closed.
    if (body.closed) void yieldToEventLoop().then(stop).catch(ignoreCleanupError);
  };
  const onClose = () => {
    if (!body.readableEnded) reportError(prematureBodyClose());
    void yieldToEventLoop().then(stop).catch(ignoreCleanupError);
  };
  const release = () => {
    void yieldToEventLoop()
      .then(() => {
        // If the last reader completed, a half-open stream stays with the adapter.
        // If Node is destroying the stream, keep the guard through its last event.
        if (readers.size === 0 && !body.destroyed) stop();
      })
      .catch(ignoreCleanupError);
  };
  const observer = { readers, release };
  try {
    body.on("error", onError);
    body.once("close", onClose);
  } catch (error) {
    stop();
    throw error;
  }
  nativeBodyObservers.set(body, observer);
  observeNativeClose(new WeakRef(body), new WeakRef(onClose), observation.signal);
  return observer;
};
