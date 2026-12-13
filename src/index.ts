import {
  MaildropApiError,
  MaildropHttpError,
  MaildropResponseError,
  MaildropTimeoutError,
} from "./errors.js";
import { nodeBodyClosedEarly } from "./node-response-body.js";
import {
  ignoreCleanupError,
  maxErrorBodyBytes,
  prematureBodyClose,
} from "./response-body-shared.js";
import { readResponseBody } from "./response-body.js";
import type { ResponseDeadline } from "./response-body.js";
import { cancelResponseBody } from "./response-stream.js";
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
  MaildropOptions,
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

const baseUrl = "https://api.maildrop.cc/graphql";
const defaultTimeout = 10_000;
const maxTimeout = 2_147_483_647;
const maxResponseBytes = 8 * 1024 * 1024;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

type ResolvedMaildropOptions = {
  endpoint: string;
  fetch: typeof globalThis.fetch;
  timeout: number;
};

type Validator<V> = {
  (...[,]: [V | undefined]): V;
};

const isAbortError = (error: unknown): boolean =>
  error instanceof Error && error.name === "AbortError";

const readGraphQLData = async <R>(
  response: Response,
  deadline: ResponseDeadline,
  timeoutReason: DOMException,
): Promise<R> => {
  let payload: GraphQLPayload<R>;
  try {
    const text = await readResponseBody(response, maxResponseBytes, false, deadline);
    payload = JSON.parse(text) as GraphQLPayload<R>;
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

  if (payload.errors?.length) {
    throw new MaildropApiError(payload.errors, payload.data);
  }

  if (payload.data === undefined) {
    throw new MaildropApiError([{ message: "Maildrop API returned no data" }]);
  }

  return payload.data;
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
