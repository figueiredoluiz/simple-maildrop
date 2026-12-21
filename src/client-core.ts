import { MaildropApiError, MaildropResponseError } from "./errors.js";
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
  MailboxResponse,
  MailboxVariables,
  MessageResponse,
  MessageVariables,
  PingResponse,
  PingVariables,
  StatisticsResponse,
  StatusResponse,
} from "./types.js";

export const baseUrl = "https://api.maildrop.cc/graphql";
export const defaultTimeout = 10_000;
const maxTimeout = 2_147_483_647;
export const maxResponseBytes = 8 * 1024 * 1024;
export const redirectStatuses = new Set([301, 302, 303, 307, 308]);

export const maxErrorBodyBytes = 64 * 1024;

export const validateTimeout = (timeout: number): void => {
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > maxTimeout) {
    throw new RangeError(
      `Maildrop timeout must be a positive finite number at most ${maxTimeout}ms`,
    );
  }
};

export const decodeGraphQLData = <R>(text: string): R => {
  let payload: GraphQLPayload<R>;
  try {
    payload = JSON.parse(text) as GraphQLPayload<R>;
  } catch (error) {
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

type GraphQLRequest = <V, R>(...[,]: [query: string, variables: V]) => Promise<R>;
type Validator<V> = (...[,]: [V | undefined]) => V;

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

export const createOperations = (request: GraphQLRequest) => {
  const apiCall =
    <V, R>(query: string, validate: Validator<V>) =>
    async (variables?: V): Promise<R> =>
      request<V, R>(query, validate(variables));

  return {
    /** Return message metadata for a mailbox. */
    getMailbox: apiCall<MailboxVariables, MailboxResponse>(GET_MAILBOX, validateMailboxVariables),
    /** Return the complete message, including raw and HTML content. */
    getMessage: apiCall<MessageVariables, MessageResponse>(GET_MESSAGE, validateMessageVariables),
    /** Delete a message from a mailbox. */
    deleteMessage: apiCall<MessageVariables, DeleteMessageResponse>(
      DELETE_MESSAGE,
      validateMessageVariables,
    ),
    /** Return the alternate inbox address for a mailbox. */
    getAltInbox: apiCall<MailboxVariables, AltInboxResponse>(
      GET_ALT_INBOX,
      validateMailboxVariables,
    ),
    /** Return Maildrop delivery statistics. */
    getStatistics: apiCall<EmptyVariables, StatisticsResponse>(
      GET_STATISTICS,
      validateEmptyVariables,
    ),
    /** Return the current Maildrop service status. */
    getStatus: apiCall<EmptyVariables, StatusResponse>(GET_STATUS, validateEmptyVariables),
    /** Check API connectivity and optionally echo a message. */
    ping: apiCall<PingVariables, PingResponse>(GET_PING, validatePingVariables),
  };
};
