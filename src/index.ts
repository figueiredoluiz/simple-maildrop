import type { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { types } from "node:util";
import {
  GET_MAILBOX,
  GET_MESSAGE,
  GET_PING,
  DELETE_MESSAGE,
  GET_ALT_INBOX,
  GET_STATISTICS,
  GET_STATUS,
} from "./queries.js";
import type {
  AltInboxResponse,
  DeleteMessageResponse,
  EmptyVariables,
  GraphQLError,
  GraphQLPayload,
  MaildropOptions,
  MailboxResponse,
  MailboxVariables,
  MessageResponse,
  MessageVariables,
  PingResponse,
  PingVariables,
  StatisticsResponse,
  StatusResponse,
} from "./types.js";
export type * from "./types.js";

const baseUrl = "https://api.maildrop.cc/graphql";
const defaultTimeout = 10_000;
const maxTimeout = 2_147_483_647;
const maxResponseBytes = 8 * 1024 * 1024;
const maxErrorBodyBytes = 64 * 1024;
const chunksPerTurn = 256;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

type ResolvedMaildropOptions = {
  endpoint: string;
  fetch: typeof globalThis.fetch;
  timeout: number;
};

type LegacyByteStream = AsyncIterable<Uint8Array<ArrayBuffer>> &
  Partial<Pick<EventEmitter, "on" | "off" | "removeListener">> & { destroy?: () => unknown };

type Validator<V> = {
  (...[,]: [V | undefined]): V;
};

export abstract class MaildropError extends Error {}

export class MaildropApiError extends MaildropError {
  readonly errors: readonly GraphQLError[];
  readonly data: unknown;

  constructor(errors: readonly GraphQLError[], data?: unknown) {
    super(errors.map(({ message }) => message).join("; "));
    this.name = "MaildropApiError";
    this.errors = errors;
    this.data = data;
  }
}

export class MaildropHttpError extends MaildropError {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string) {
    super(`Maildrop API request failed with status ${status}`);
    this.name = "MaildropHttpError";
    this.status = status;
    this.body = body;
  }
}

export class MaildropResponseError extends MaildropError {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "MaildropResponseError";
  }
}

export class MaildropTimeoutError extends MaildropError {
  readonly timeout: number;

  constructor(timeout: number, cause: unknown) {
    super(`Maildrop API request timed out after ${timeout}ms`, { cause });
    this.name = "MaildropTimeoutError";
    this.timeout = timeout;
  }
}

const isAbortError = (error: unknown): boolean =>
  error instanceof Error && error.name === "AbortError";

const ignoreCleanupError = () => {};

const getListenerRemoval = (body: LegacyByteStream): EventEmitter["removeListener"] | undefined =>
  typeof body.removeListener === "function"
    ? body.removeListener
    : typeof body.off === "function"
      ? body.off
      : undefined;

const unsubscribe = (
  body: LegacyByteStream,
  event: "close" | "error",
  listener: (error: unknown) => void,
): void => {
  getListenerRemoval(body)?.call(body, event, listener);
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

const prematureBodyClose = () => {
  const cause = new Error("Maildrop API response body closed before reaching EOF");
  return new MaildropResponseError(cause.message, cause);
};

const nodeBodyClosedEarly = (body: Readable | undefined): boolean =>
  body?.closed === true && !body.readableEnded;

const nativeBodyIterator = (body: Readable): AsyncIterator<Uint8Array<ArrayBuffer>> => {
  let listening = false;
  let stopped = false;
  let notified = false;
  let wake: (() => void) | undefined;
  const notify = () => {
    notified = true;
    wake?.();
    wake = undefined;
  };
  return {
    async next() {
      if (!listening) {
        listening = true;
        body.on("readable", notify);
        body.on("end", notify);
      }
      while (!stopped && !body.readableEnded && !body.closed) {
        notified = false;
        const size = body.readableObjectMode
          ? undefined
          : Math.max(1, Math.min(body.readableLength, maxErrorBodyBytes));
        const chunk = body.read(size) as Uint8Array<ArrayBuffer> | null;
        if (chunk !== null) return { done: false, value: chunk };
        if (body.closed) break;
        if (notified) {
          await yieldToEventLoop();
        } else {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      }
      if (!stopped && !body.readableEnded) throw prematureBodyClose();
      return { done: true, value: undefined };
    },
    async return() {
      stopped = true;
      body.removeListener("readable", notify);
      body.removeListener("end", notify);
      notify();
      return { done: true, value: undefined };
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

type NativeBodyObservation = {
  readers: Set<(error: unknown) => void>;
  release: () => void;
};

const nativeBodyObservers = new WeakMap<Readable, NativeBodyObservation>();

const watchNativeBody = (body: Readable): NativeBodyObservation => {
  const existing = nativeBodyObservers.get(body);
  if (existing) return existing;

  const observation = new AbortController();
  const readers = new Set<(error: unknown) => void>();
  const stop = () => {
    if (observation.signal.aborted) return;
    observation.abort();
    nativeBodyObservers.delete(body);
    body.removeListener("error", onError);
    body.removeListener("close", onClose);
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
  nativeBodyObservers.set(body, observer);
  body.on("error", onError);
  body.once("close", onClose);
  observeNativeClose(new WeakRef(body), new WeakRef(onClose), observation.signal);
  return observer;
};

const toWebBody = (
  body: Response["body"] | LegacyByteStream,
  reportLegacyClose?: () => void,
): Response["body"] => {
  if (body === null || (body && "getReader" in body)) return body;
  if (!body) {
    throw new TypeError("Maildrop API response body must be a readable byte stream or null");
  }

  let iterator: AsyncIterator<Uint8Array<ArrayBuffer>>;
  let streamController: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>;
  let reachedEnd = false;
  let cleanedUp = false;
  let legacyClosed = false;
  let interruptRead: (() => void) | undefined;
  let nativeObservation: NativeBodyObservation | undefined;
  const native = body instanceof Readable ? body : undefined;
  const lacksListenerRemoval = typeof body.on === "function" && !getListenerRemoval(body);
  const onBodyError = (error: unknown) => {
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
  const cleanup = async (failure?: { error: unknown }) => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (failure) streamController.error(failure.error);
    interruptRead?.();
    const closeIterator = async () => {
      // An error can be emitted synchronously while the iterator is opening.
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
        } else {
          body.on?.("error", onBodyError);
          body.on?.("close", onLegacyClose);
        }
        try {
          if (native) {
            iterator = nativeBodyIterator(native);
          } else if (typeof body[Symbol.asyncIterator] === "function") {
            iterator = body[Symbol.asyncIterator]();
          } else {
            throw new TypeError(
              "Maildrop API response body must be a readable byte stream or null",
            );
          }
        } catch (error) {
          onBodyError(error);
        }
      },
      async pull(controller) {
        try {
          const result = await new Promise<IteratorResult<Uint8Array<ArrayBuffer>>>(
            (resolve, reject) => {
              interruptRead = () => resolve({ done: true, value: undefined });
              void Promise.resolve(iterator.next()).then(resolve, reject);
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

const cancelResponseBody = async (response: Response): Promise<void> => {
  await toWebBody(response.body)?.cancel();
};

type ResponseDeadline = {
  request: AbortController;
  nativeBody?: Readable;
  legacyClosed?: boolean;
};

const readResponseBody = async (
  response: Response,
  limit: number,
  truncate: boolean,
  deadline: ResponseDeadline,
): Promise<string> => {
  const { request } = deadline;
  const { signal } = request;
  let reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> | undefined;
  const cancel = () => {
    void reader?.cancel().catch(ignoreCleanupError);
  };

  let bytes = new Uint8Array(0);
  let length = 0;
  let chunksRead = 0;
  let complete = false;
  try {
    const { size } = response as Response & { size?: unknown };
    const transportLimitsSize = typeof size === "number" && size > 0 && size < limit;
    const byteLimit = transportLimitsSize ? Math.floor(size) : limit;
    const truncateAtLimit = truncate && !transportLimitsSize;
    const source = response.body;
    if (source instanceof Readable) {
      deadline.nativeBody = source;
      if (nodeBodyClosedEarly(source)) throw prematureBodyClose();
    }
    // Node's isDisturbed also accepts Web streams, which its type declaration omits.
    if (response.bodyUsed || Readable.isDisturbed(source as unknown as NodeJS.ReadableStream)) {
      throw new TypeError("Maildrop API response body has already been consumed");
    }

    const body = toWebBody(source, () => {
      // A legacy iterator can still have buffered bytes or a pending EOF after close.
      deadline.legacyClosed = true;
    });
    if (body === null) {
      complete = true;
      return "";
    }

    reader = body.getReader();
    signal.addEventListener("abort", cancel, { once: true });
    signal.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        complete = true;
        break;
      }
      if (!types.isUint8Array(value)) {
        throw new TypeError("Maildrop API response body must contain Uint8Array chunks");
      }

      const remaining = byteLimit - length;
      if (value.byteLength > remaining && !truncateAtLimit) {
        throw new MaildropResponseError(
          `Maildrop API response exceeded ${byteLimit} bytes`,
          undefined,
        );
      }

      const count = Math.min(value.byteLength, remaining);
      const end = length + count;
      if (end > bytes.byteLength) {
        const capacity = Math.min(byteLimit, Math.max(4096, bytes.byteLength * 2, end));
        const expanded = new Uint8Array(capacity);
        expanded.set(bytes);
        bytes = expanded;
      }
      bytes.set(value.subarray(0, count), length);
      length = end;
      if (truncateAtLimit && length === byteLimit) break;
      chunksRead += 1;
      if (chunksRead % chunksPerTurn === 0) {
        await yieldToEventLoop();
        signal.throwIfAborted();
      }
    }
    return new TextDecoder().decode(bytes.subarray(0, length));
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!complete) {
      if (reader) cancel();
      else void cancelResponseBody(response).catch(ignoreCleanupError);
      request.abort();
    }
    reader?.releaseLock();
  }
};

const graphQLRequest = async <V, R>(
  query: string,
  variables: V,
  options: ResolvedMaildropOptions,
): Promise<R> => {
  const controller = new AbortController();
  const deadline: ResponseDeadline = { request: controller };
  let bodyClosedBeforeTimeout = false;
  const timeoutReason = new DOMException("The Maildrop request reached its deadline", "AbortError");
  const timeoutId = setTimeout(() => {
    const { nativeBody, legacyClosed } = deadline;
    bodyClosedBeforeTimeout = legacyClosed === true || nodeBodyClosedEarly(nativeBody);
    controller.abort(timeoutReason);
  }, options.timeout);

  try {
    const response = await options.fetch(options.endpoint, {
      method: "POST",
      redirect: "manual",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": "simple-maildrop",
      },
      body: JSON.stringify({ query, variables }),
      signal: controller.signal,
    });

    if (redirectStatuses.has(response.status)) {
      // The status is already available even if canceling the body fails.
      void cancelResponseBody(response).catch(ignoreCleanupError);
      controller.abort();
      throw new MaildropHttpError(response.status, "");
    }

    if (!response.ok) {
      const prefix = await readResponseBody(response, maxErrorBodyBytes, true, deadline);
      throw new MaildropHttpError(response.status, prefix);
    }

    let payload: GraphQLPayload<R>;
    try {
      const text = await readResponseBody(response, maxResponseBytes, false, deadline);
      payload = JSON.parse(text) as GraphQLPayload<R>;
    } catch (error) {
      if (
        error instanceof MaildropResponseError ||
        isAbortError(error) ||
        controller.signal.reason === timeoutReason
      ) {
        throw error;
      }

      throw new MaildropResponseError("Maildrop API returned invalid JSON", error);
    }

    if (payload.errors?.length) {
      throw new MaildropApiError(payload.errors, payload.data);
    }

    if (payload.data === undefined) {
      throw new MaildropApiError([{ message: "Maildrop API returned no data" }]);
    }

    return payload.data;
  } catch (error) {
    if (controller.signal.reason === timeoutReason) {
      if (bodyClosedBeforeTimeout) throw prematureBodyClose();
      throw new MaildropTimeoutError(options.timeout, error);
    }

    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
};

const apiCall =
  <V, R>(query: string, validate: Validator<V>, options: ResolvedMaildropOptions) =>
  async (variables?: V): Promise<R> => {
    return graphQLRequest<V, R>(query, validate(variables), options);
  };

const validateMailboxVariables = (variables: MailboxVariables | undefined): MailboxVariables => {
  if (!variables) {
    throw new TypeError("Maildrop mailbox must be a non-empty string");
  }

  const mailbox = variables.mailbox;

  if (typeof mailbox !== "string" || mailbox.trim() === "" || mailbox !== mailbox.trim()) {
    throw new TypeError("Maildrop mailbox must be a non-empty string");
  }

  return variables;
};

const validateMessageVariables = (variables: MessageVariables | undefined): MessageVariables => {
  if (!variables) {
    throw new TypeError("Maildrop message variables are required");
  }

  validateMailboxVariables(variables);

  if (typeof variables.id !== "string" || variables.id.trim() === "") {
    throw new TypeError("Maildrop message id must be a non-empty string");
  }

  return variables;
};

const validateEmptyVariables = (variables?: EmptyVariables): EmptyVariables => variables ?? {};
const validatePingVariables = (variables?: PingVariables): PingVariables => variables ?? {};

/** Create a client for the Maildrop GraphQL API. */
const Maildrop = (clientOptions: MaildropOptions = {}) => {
  const injectedFetch = clientOptions.fetch;
  const options = {
    endpoint: clientOptions.endpoint ?? baseUrl,
    fetch: injectedFetch
      ? (...args: Parameters<typeof globalThis.fetch>) => injectedFetch(...args)
      : (...args: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...args),
    timeout: clientOptions.timeout ?? defaultTimeout,
  };

  if (!Number.isFinite(options.timeout) || options.timeout <= 0 || options.timeout > maxTimeout) {
    throw new RangeError(
      `Maildrop timeout must be a positive finite number at most ${maxTimeout}ms`,
    );
  }

  return {
    /** Return message metadata for a mailbox. */
    getMailbox: apiCall<MailboxVariables, MailboxResponse>(
      GET_MAILBOX,
      validateMailboxVariables,
      options,
    ),
    /** Return the complete message, including raw and HTML content. */
    getMessage: apiCall<MessageVariables, MessageResponse>(
      GET_MESSAGE,
      validateMessageVariables,
      options,
    ),
    /** Delete a message from a mailbox. */
    deleteMessage: apiCall<MessageVariables, DeleteMessageResponse>(
      DELETE_MESSAGE,
      validateMessageVariables,
      options,
    ),
    /** Return the alternate inbox address for a mailbox. */
    getAltInbox: apiCall<MailboxVariables, AltInboxResponse>(
      GET_ALT_INBOX,
      validateMailboxVariables,
      options,
    ),
    /** Return Maildrop delivery statistics. */
    getStatistics: apiCall<EmptyVariables, StatisticsResponse>(
      GET_STATISTICS,
      validateEmptyVariables,
      options,
    ),
    /** Return the current Maildrop service status. */
    getStatus: apiCall<EmptyVariables, StatusResponse>(GET_STATUS, validateEmptyVariables, options),
    /** Check API connectivity and optionally echo a message. */
    ping: apiCall<PingVariables, PingResponse>(GET_PING, validatePingVariables, options),
  };
};

export type MaildropClient = ReturnType<typeof Maildrop>;

export { Maildrop };
export default Maildrop;
