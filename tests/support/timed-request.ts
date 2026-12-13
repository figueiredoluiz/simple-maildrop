import { expect, vi } from "vitest";
import Maildrop, { MaildropTimeoutError } from "../../src/index.js";
import type { MaildropOptions } from "../../src/index.js";

export const runTimedRequest = async (customFetch: NonNullable<MaildropOptions["fetch"]>) => {
  vi.useFakeTimers();
  try {
    const client = Maildrop({ fetch: customFetch, timeout: 25 });
    const request = client.getStatus().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(25);
    const error = await request;
    expect(error).toBeInstanceOf(MaildropTimeoutError);
    return error;
  } finally {
    vi.useRealTimers();
  }
};
