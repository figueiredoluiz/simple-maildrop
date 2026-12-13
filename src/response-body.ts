import { Readable } from "node:stream";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { types } from "node:util";
import { MaildropResponseError } from "./errors.js";
import { ignoreCleanupError, prematureBodyClose } from "./response-body-shared.js";
import { cancelResponseBody, toWebBody } from "./response-stream.js";

const chunksPerTurn = 256;

export type ResponseDeadline = {
  request: AbortController;
  nativeBody?: Readable;
  legacyClosed?: boolean;
  closedBeforeTimeout?: boolean;
};

type BodyLimit = {
  byteLimit: number;
  truncateAtLimit: boolean;
};

type BufferedResponse = {
  bytes: Uint8Array<ArrayBuffer>;
  length: number;
};

const responseLimit = (response: Response, limit: number, truncate: boolean): BodyLimit => {
  const { size } = response as Response & { size?: unknown };
  if (typeof size === "number" && size > 0 && size < limit) {
    return { byteLimit: Math.floor(size), truncateAtLimit: false };
  }
  return { byteLimit: limit, truncateAtLimit: truncate };
};

const openResponseBody = (response: Response, deadline: ResponseDeadline): Response["body"] => {
  const source = response.body;
  if (source instanceof Readable) {
    deadline.nativeBody = source;
    if (source.readableAborted) throw prematureBodyClose();
  }
  // Node's isDisturbed also accepts Web streams, which its type declaration omits.
  if (response.bodyUsed || Readable.isDisturbed(source as unknown as NodeJS.ReadableStream)) {
    throw new TypeError("Maildrop API response body has already been consumed");
  }

  return toWebBody(source, () => {
    // A legacy iterator can still have buffered bytes or a pending EOF after close.
    deadline.legacyClosed = true;
  });
};

const appendResponseChunk = (
  buffer: BufferedResponse,
  value: Uint8Array<ArrayBuffer>,
  { byteLimit, truncateAtLimit }: BodyLimit,
): void => {
  if (!types.isUint8Array(value)) {
    throw new TypeError("Maildrop API response body must contain Uint8Array chunks");
  }

  const remaining = byteLimit - buffer.length;
  if (value.byteLength > remaining && !truncateAtLimit) {
    throw new MaildropResponseError(`Maildrop API response exceeded ${byteLimit} bytes`, undefined);
  }

  const count = Math.min(value.byteLength, remaining);
  const end = buffer.length + count;
  if (end > buffer.bytes.byteLength) {
    const capacity = Math.min(byteLimit, Math.max(4096, buffer.bytes.byteLength * 2, end));
    const expanded = new Uint8Array(capacity);
    expanded.set(buffer.bytes);
    buffer.bytes = expanded;
  }
  buffer.bytes.set(value.subarray(0, count), buffer.length);
  buffer.length = end;
};

const readResponseBytes = async (
  reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>,
  signal: AbortSignal,
  limit: BodyLimit,
) => {
  const buffer: BufferedResponse = { bytes: new Uint8Array(0), length: 0 };
  for (let chunksRead = 1; ; chunksRead += 1) {
    const { done, value } = await reader.read();
    signal.throwIfAborted();
    if (done) return { buffer, complete: true };

    appendResponseChunk(buffer, value, limit);
    if (limit.truncateAtLimit && buffer.length === limit.byteLimit) {
      return { buffer, complete: false };
    }
    if (chunksRead % chunksPerTurn === 0) {
      await yieldToEventLoop();
      signal.throwIfAborted();
    }
  }
};

export const readResponseBody = async (
  response: Response,
  limit: number,
  truncate: boolean,
  deadline: ResponseDeadline,
): Promise<string> => {
  const { request } = deadline;
  const { signal } = request;
  let reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> | undefined;
  let complete = false;
  const cancel = () => {
    void reader?.cancel().catch(ignoreCleanupError);
  };

  try {
    const limits = responseLimit(response, limit, truncate);
    const body = openResponseBody(response, deadline);
    if (body === null) {
      complete = true;
      return "";
    }

    reader = body.getReader();
    signal.addEventListener("abort", cancel, { once: true });
    signal.throwIfAborted();
    const result = await readResponseBytes(reader, signal, limits);
    complete = result.complete;
    return new TextDecoder().decode(result.buffer.bytes.subarray(0, result.buffer.length));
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
