import { MaildropResponseError } from "./errors.js";

export type ByteIterator = AsyncIterator<Uint8Array<ArrayBuffer>>;
export type ErrorListener = (...[,]: [unknown]) => void;

export const maxErrorBodyBytes = 64 * 1024;

export const ignoreCleanupError = (): void => undefined;

export const tryRemoveListener = (remove: () => unknown): void => {
  try {
    remove();
  } catch {
    // A listener hook can throw. Continue removing other listeners and closing the body.
  }
};

export const prematureBodyClose = () => {
  const cause = new Error("Maildrop API response body closed before reaching EOF");
  return new MaildropResponseError(cause.message, cause);
};
