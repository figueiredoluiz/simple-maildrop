import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Maildrop, {
  MaildropApiError,
  MaildropHttpError,
  MaildropResponseError,
  MaildropTimeoutError,
} from "../src/index.js";
import type { MaildropClient } from "../src/index.js";
import { runTimedRequest } from "./support/timed-request.js";

const mockedFetch = vi.fn();
vi.stubGlobal("fetch", mockedFetch);

const requestCases: [
  name: string,
  request: (client: MaildropClient) => Promise<unknown>,
  variables: Record<string, unknown>,
  expected: Record<string, unknown>,
][] = [
  [
    "gets a mailbox",
    (client) => client.getMailbox({ mailbox: "test" }),
    { mailbox: "test" },
    { inbox: [] },
  ],
  [
    "gets an alternative inbox",
    (client) => client.getAltInbox({ mailbox: "test" }),
    { mailbox: "test" },
    { altinbox: "alias@maildrop.cc" },
  ],
  [
    "gets statistics",
    (client) => client.getStatistics({}),
    {},
    { statistics: { blocked: 1, saved: 2 } },
  ],
  ["gets status", (client) => client.getStatus({}), {}, { status: "operational" }],
  [
    "gets a message",
    (client) => client.getMessage({ mailbox: "test", id: "1" }),
    { mailbox: "test", id: "1" },
    { message: null },
  ],
  [
    "deletes a message",
    (client) => client.deleteMessage({ mailbox: "test", id: "1" }),
    { mailbox: "test", id: "1" },
    { delete: true },
  ],
  [
    "pings the API",
    (client) => client.ping({ message: "hello" }),
    { message: "hello" },
    { ping: "pong" },
  ],
  ["pings the API without a message", (client) => client.ping(), {}, { ping: "pong" }],
];

describe("Maildrop", () => {
  let maildrop: MaildropClient;

  beforeEach(() => {
    maildrop = Maildrop();
    mockedFetch.mockReset();
  });

  const requestWithPayload = async (payload: unknown) => {
    mockedFetch.mockResolvedValueOnce(
      new Response(JSON.stringify(payload), {
        headers: { "content-type": "application/json" },
      }),
    );

    return maildrop.getStatus().catch((error: unknown) => error);
  };

  it.each(requestCases)("%s", async (_name, request, variables, expected) => {
    mockedFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: expected }), {
        headers: { "content-type": "application/json" },
      }),
    );

    const data = await request(maildrop);

    expect(data).toEqual(expected);
    const [url, fetchRequest] = mockedFetch.mock.calls[0];
    expect(url).toBe("https://api.maildrop.cc/graphql");
    expect(fetchRequest).toMatchObject({
      method: "POST",
      redirect: "manual",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": "simple-maildrop",
      },
    });
    expect(JSON.parse(fetchRequest.body)).toEqual({
      query: expect.any(String),
      variables,
    });
  });

  describe("HTTP responses", () => {
    it("reports HTTP failures", async () => {
      mockedFetch.mockResolvedValueOnce(new Response("service unavailable", { status: 503 }));

      const error = await maildrop.getStatus({}).catch((requestError: unknown) => requestError);

      expect(error).toBeInstanceOf(MaildropHttpError);
      expect(error).toMatchObject({ status: 503, body: "service unavailable" });
    });

    it("reports a redirect as an HTTP error without following it", async () => {
      mockedFetch.mockResolvedValueOnce(Response.redirect("https://example.test/graphql", 307));

      const request = maildrop.getStatus();
      await expect(request).rejects.toBeInstanceOf(MaildropHttpError);
      await expect(request).rejects.toMatchObject({ status: 307, body: "" });
      expect(mockedFetch).toHaveBeenCalledExactlyOnceWith(
        "https://api.maildrop.cc/graphql",
        expect.objectContaining({ redirect: "manual" }),
      );
    });

    it("reports a redirect status without waiting for its response body", async () => {
      let rejectCancellation: ((error: Error) => void) | undefined;
      const cancel = vi.fn(
        () =>
          new Promise<never>((_resolve, reject) => {
            rejectCancellation = reject;
          }),
      );
      const stream = new ReadableStream<Uint8Array>({ cancel });
      mockedFetch.mockResolvedValueOnce(
        new Response(stream, {
          status: 308,
          headers: { location: "https://example.test/graphql" },
        }),
      );
      const client = Maildrop({ timeout: 250 });

      try {
        const request = client.getStatus().catch((error: unknown) => error);
        const result = await Promise.race([request, yieldToEventLoop()]);
        expect(result).toBeInstanceOf(MaildropHttpError);
        expect(result).toMatchObject({ status: 308, body: "" });
        expect(cancel).toHaveBeenCalledOnce();
        expect(mockedFetch.mock.calls[0][1].signal.aborted).toBe(true);
      } finally {
        rejectCancellation?.(new Error("cancel failed"));
      }
    });

    it.each([
      { name: "successful Fetch response", status: 200, errorClass: MaildropResponseError },
      { name: "HTTP error Fetch response", status: 503, errorClass: TypeError },
      {
        name: "response from a custom adapter",
        status: 200,
        errorClass: MaildropResponseError,
        custom: true,
      },
    ])("rejects a partially consumed $name", async ({ status, errorClass, custom }) => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("discarded prefix"));
          controller.enqueue(encoder.encode('{"data":{"status":"operational"}}'));
          controller.close();
        },
      });
      const response = custom ? { ok: true, status, body } : new Response(body, { status });
      const reader = body.getReader();
      await reader.read();
      reader.releaseLock();
      mockedFetch.mockResolvedValueOnce(response);

      await expect(maildrop.getStatus()).rejects.toBeInstanceOf(errorClass);
    });

    it("retains a bounded prefix of an HTTP error body and cancels its stream", async () => {
      const prefix = "x".repeat(64 * 1024 - 1);
      const encoder = new TextEncoder();
      const cancel = vi.fn();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(prefix));
          controller.enqueue(encoder.encode("y remaining text"));
        },
        cancel,
      });
      mockedFetch.mockResolvedValueOnce(new Response(stream, { status: 503 }));

      const request = maildrop.getStatus();
      await expect(request).rejects.toBeInstanceOf(MaildropHttpError);
      await expect(request).rejects.toMatchObject({ status: 503, body: prefix + "y" });
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      expect(mockedFetch.mock.calls[0][1].signal.aborted).toBe(true);
    });

    it.each([undefined, 64 * 1024, 128 * 1024])(
      "stops reading a full HTTP error prefix with transport size %s",
      async (size) => {
        const prefix = "x".repeat(64 * 1024);
        const cancel = vi.fn();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(prefix));
          },
          cancel,
        });
        const response = Object.assign(new Response(stream, { status: 503 }), { size });
        mockedFetch.mockResolvedValueOnce(response);
        const client = Maildrop({ timeout: 250 });

        const request = client.getStatus();
        await expect(request).rejects.toBeInstanceOf(MaildropHttpError);
        await expect(request).rejects.toMatchObject({ status: 503, body: prefix });
        await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      },
    );

    it("rejects oversized successful responses and cancels their streams", async () => {
      const cancel = vi.fn();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const chunk = new Uint8Array(4 * 1024 * 1024).fill(32);
          controller.enqueue(chunk);
          controller.enqueue(chunk);
          controller.enqueue(Uint8Array.of(32));
        },
        cancel,
      });
      mockedFetch.mockResolvedValueOnce(new Response(stream));

      const request = maildrop.getStatus();
      await expect(request).rejects.toBeInstanceOf(MaildropResponseError);
      await expect(request).rejects.toThrow("Maildrop API response exceeded 8388608 bytes");
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    });

    it("retains an empty HTTP error body", async () => {
      mockedFetch.mockResolvedValueOnce(new Response(null, { status: 503 }));

      await expect(maildrop.getStatus()).rejects.toMatchObject({ status: 503, body: "" });
    });

    it("rejects non-byte chunks before decoding an HTTP error", async () => {
      const body = new ReadableStream<Uint16Array>({
        start(controller) {
          controller.enqueue(Uint16Array.of(256));
          controller.close();
        },
      });
      mockedFetch.mockResolvedValueOnce(new Response(body, { status: 503 }));

      await expect(maildrop.getStatus()).rejects.toThrow(
        "Maildrop API response body must contain Uint8Array chunks",
      );
    });
  });

  it("propagates transport failures", async () => {
    mockedFetch.mockRejectedValueOnce(new Error("network unavailable"));

    await expect(maildrop.getStatus({})).rejects.toThrow("network unavailable");
  });

  it.each([
    ["mailbox", () => maildrop.getMailbox()],
    ["mailbox", () => maildrop.getMailbox({ mailbox: " " })],
    ["mailbox", () => maildrop.getMailbox({ mailbox: " test" })],
    ["message id", () => maildrop.getMessage({ mailbox: "test", id: "" })],
  ])("rejects an empty %s before making a request", async (_name, request) => {
    await expect(request()).rejects.toThrow(/must be a non-empty string/);
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it("rejects missing message variables", async () => {
    await expect(maildrop.getMessage()).rejects.toThrow("message variables are required");
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it("supports endpoint, fetch, and timeout options", async () => {
    const customFetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ data: { status: "operational" } }), {
        headers: { "content-type": "application/json" },
      }),
    );
    const client = Maildrop({
      endpoint: "https://example.test/graphql",
      fetch: customFetch,
      timeout: 250,
    });

    await expect(client.getStatus()).resolves.toEqual({ status: "operational" });
    expect(customFetch).toHaveBeenCalledWith(
      "https://example.test/graphql",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("reports request timeouts", async () => {
    const customFetch = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const error = await runTimedRequest(customFetch);
    expect(error).toMatchObject({ timeout: 25 });
  });

  it("lets the request deadline run during immediately available reads", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let clockAdvanced: Promise<void> | undefined;
    const empty = new Uint8Array(0);
    const body = {
      async *[Symbol.asyncIterator]() {
        clockAdvanced = new Promise<void>((resolve) => {
          setImmediate(() => {
            vi.advanceTimersByTime(25);
            resolve();
          });
        });
        for (let count = 0; count < 1_024; count += 1) yield empty;
        yield Buffer.from('{"data":{"status":"operational"}}');
      },
    };
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    try {
      await expect(Maildrop({ fetch, timeout: 25 }).getStatus()).rejects.toBeInstanceOf(
        MaildropTimeoutError,
      );
    } finally {
      await clockAdvanced;
      vi.useRealTimers();
    }
  });

  it("accepts EOF on the last read before an event-loop yield", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let clockAdvanced: Promise<void> | undefined;
    const empty = new Uint8Array(0);
    const body = {
      async *[Symbol.asyncIterator]() {
        clockAdvanced = new Promise<void>((resolve) => {
          setImmediate(() => {
            vi.advanceTimersByTime(25);
            resolve();
          });
        });
        yield Buffer.from('{"data":{"status":"operational"}}');
        for (let count = 0; count < 254; count += 1) yield empty;
      },
    };
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, body });

    try {
      await expect(Maildrop({ fetch, timeout: 25 }).getStatus()).resolves.toEqual({
        status: "operational",
      });
    } finally {
      await clockAdvanced;
      vi.useRealTimers();
    }
  });

  it("reports timeouts while streaming the response body", async () => {
    let readingAtAbort = false;
    const customFetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async (_input, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener(
              "abort",
              () => {
                readingAtAbort = response.bodyUsed;
                controller.error(new DOMException("aborted", "AbortError"));
              },
              { once: true },
            );
          },
        });
        const response = new Response(stream);
        return response;
      });
    await runTimedRequest(customFetch);
    expect(readingAtAbort).toBe(true);
  });

  it.each([0, 2_147_483_648, Number.POSITIVE_INFINITY])("rejects invalid timeout %s", (timeout) => {
    expect(() => Maildrop({ timeout })).toThrow("timeout must be a positive finite number");
  });

  it("accepts Node's largest supported timeout", () => {
    expect(() => Maildrop({ timeout: 2_147_483_647 })).not.toThrow();
  });

  it("reports GraphQL errors", async () => {
    const error = await requestWithPayload({
      errors: [{ message: "invalid query", code: "GRAPHQL_VALIDATION_FAILED" }],
    });

    expect(error).toBeInstanceOf(MaildropApiError);
    expect(error).toMatchObject({
      message: "invalid query",
      errors: [{ message: "invalid query", code: "GRAPHQL_VALIDATION_FAILED" }],
    });
  });

  it("preserves partial GraphQL data on errors", async () => {
    const error = await requestWithPayload({
      data: { status: "degraded" },
      errors: [{ message: "partial failure" }],
    });

    expect(error).toBeInstanceOf(MaildropApiError);
    expect(error).toMatchObject({ data: { status: "degraded" } });
  });

  it("reports invalid JSON responses", async () => {
    mockedFetch.mockResolvedValueOnce(
      new Response("<!doctype html>", {
        headers: { "content-type": "text/html" },
      }),
    );

    await expect(maildrop.getStatus({})).rejects.toBeInstanceOf(MaildropResponseError);
  });

  it("reports responses without data", async () => {
    mockedFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({}), {
        headers: { "content-type": "application/json" },
      }),
    );

    await expect(maildrop.getStatus({})).rejects.toThrow("Maildrop API returned no data");
  });
});
