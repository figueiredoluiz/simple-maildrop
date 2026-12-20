import type { GraphQLError } from "./types.js";

// Preserve the standard Error.cause descriptor on runtimes predating ErrorOptions.
const setCause = (error: Error, cause: unknown): void => {
  Object.defineProperty(error, "cause", { value: cause, configurable: true, writable: true });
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
    super(message);
    setCause(this, cause);
    this.name = "MaildropResponseError";
  }
}

export class MaildropTimeoutError extends MaildropError {
  readonly timeout: number;

  constructor(timeout: number, cause: unknown) {
    super(`Maildrop API request timed out after ${timeout}ms`);
    setCause(this, cause);
    this.name = "MaildropTimeoutError";
    this.timeout = timeout;
  }
}
