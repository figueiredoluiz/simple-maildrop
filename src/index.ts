import {
  baseUrl,
  createOperations,
  decodeGraphQLData,
  defaultTimeout,
  maxErrorBodyBytes,
  maxResponseBytes,
  redirectStatuses,
  validateTimeout,
} from "./client-core.js";
import { MaildropHttpError, MaildropResponseError, MaildropTimeoutError } from "./errors.js";
import { nodeBodyClosedEarly } from "./node-response-body.js";
import { ignoreCleanupError, prematureBodyClose } from "./response-body-shared.js";
import { readResponseBody } from "./response-body.js";
import type { ResponseDeadline } from "./response-body.js";
import { cancelResponseBody } from "./response-stream.js";
export {
  MaildropApiError,
  MaildropError,
  MaildropHttpError,
  MaildropResponseError,
  MaildropTimeoutError,
} from "./errors.js";
export type {
  AltInboxResponse,
  DeleteMessageResponse,
  EmptyVariables,
  GraphQLError,
  GraphQLPayload,
  MailboxResponse,
  MailboxVariables,
  Message,
  MessageResponse,
  MessageVariables,
  PingResponse,
  PingVariables,
  StatisticsResponse,
  StatusResponse,
} from "./types.js";

export type MaildropOptions = {
  endpoint?: string;
  fetch?: typeof globalThis.fetch;
  timeout?: number;
};

type ResolvedMaildropOptions = {
  endpoint: string;
  fetch: typeof globalThis.fetch;
  timeout: number;
};

const isAbortError = (error: unknown): boolean =>
  error instanceof Error && error.name === "AbortError";

const readGraphQLData = async <R>(
  response: Response,
  deadline: ResponseDeadline,
  timeoutReason: DOMException,
): Promise<R> => {
  let text: string;
  try {
    text = await readResponseBody(response, maxResponseBytes, false, deadline);
  } catch (error) {
    if (
      error instanceof MaildropResponseError ||
      isAbortError(error) ||
      deadline.request.signal.reason === timeoutReason
    ) {
      throw error;
    }

    throw new MaildropResponseError("Maildrop API returned invalid JSON", error);
  }

  return decodeGraphQLData<R>(text);
};

const graphQLRequest = async <V, R>(
  query: string,
  variables: V,
  options: ResolvedMaildropOptions,
): Promise<R> => {
  const controller = new AbortController();
  const deadline: ResponseDeadline = { request: controller };
  const timeoutReason = new DOMException("The Maildrop request reached its deadline", "AbortError");
  const timeoutId = setTimeout(() => {
    const { nativeBody, legacyClosed } = deadline;
    deadline.closedBeforeTimeout = legacyClosed === true || nodeBodyClosedEarly(nativeBody);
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

    return await readGraphQLData<R>(response, deadline, timeoutReason);
  } catch (error) {
    if (controller.signal.reason === timeoutReason) {
      if (deadline.closedBeforeTimeout) throw prematureBodyClose();
      throw new MaildropTimeoutError(options.timeout, error);
    }

    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
};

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

  validateTimeout(options.timeout);
  return createOperations(<V, R>(query: string, variables: V) =>
    graphQLRequest<V, R>(query, variables, options),
  );
};

export type MaildropClient = ReturnType<typeof Maildrop>;

export { Maildrop };
export default Maildrop;
