import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import Maildrop, {
  MaildropApiError,
  MaildropHttpError,
  MaildropTimeoutError,
} from "../src/index.js";

const text = fc.string({ unit: "grapheme" });
const nonBlankText = text.map((value) => value.trim()).filter((value) => value.length > 0);
const whitespace = fc.string({ unit: fc.constantFrom(" ", "\t", "\n", "\r", "\u00a0", "\ufeff") });
const padding = whitespace.filter((value) => value.length > 0);

describe("Maildrop properties", () => {
  it("sends mailbox and message variables unchanged to the matching operation", async () => {
    await fc.assert(
      fc.asyncProperty(nonBlankText, nonBlankText, fc.boolean(), async (mailbox, id, deleted) => {
        const fetch = vi.fn<typeof globalThis.fetch>();
        const client = Maildrop({ fetch });
        const mailboxVariables = { mailbox };
        const messageVariables = { mailbox, id };
        const operations = [
          [
            () => client.getMailbox(mailboxVariables),
            mailboxVariables,
            /\binbox\(mailbox: \$mailbox\)/,
            { inbox: [] },
          ],
          [
            () => client.getAltInbox(mailboxVariables),
            mailboxVariables,
            /\baltinbox\(mailbox: \$mailbox\)/,
            { altinbox: mailbox },
          ],
          [
            () => client.getMessage(messageVariables),
            messageVariables,
            /\bmessage\(mailbox: \$mailbox, id: \$id\)/,
            { message: null },
          ],
          [
            () => client.deleteMessage(messageVariables),
            messageVariables,
            /\bdelete\(mailbox: \$mailbox, id: \$id\)/,
            { delete: deleted },
          ],
        ] as const;

        for (const [request, variables, query, data] of operations) {
          fetch.mockClear();
          fetch.mockResolvedValueOnce(Response.json({ data }));

          await expect(request()).resolves.toEqual(data);
          expect(fetch).toHaveBeenCalledExactlyOnceWith(
            "https://api.maildrop.cc/graphql",
            expect.objectContaining({ method: "POST" }),
          );
          const body = fetch.mock.calls[0]?.[1]?.body;
          expect(body).toBeTypeOf("string");
          expect(JSON.parse(String(body))).toEqual({
            query: expect.stringMatching(query),
            variables,
          });
        }
      }),
    );
  });

  it("serializes optional ping messages and returns the echoed data", async () => {
    await fc.assert(
      fc.asyncProperty(fc.option(text, { nil: undefined }), async (message) => {
        const data = { ping: message ?? "pong" };
        const fetch = vi
          .fn<typeof globalThis.fetch>()
          .mockResolvedValueOnce(Response.json({ data }));
        const client = Maildrop({ fetch });

        await expect(client.ping({ message })).resolves.toEqual(data);

        const body = fetch.mock.calls[0]?.[1]?.body;
        expect(JSON.parse(String(body))).toEqual({
          query: expect.stringMatching(/query\s+Ping\b/),
          variables: message === undefined ? {} : { message },
        });
      }),
    );
  });

  it("rejects blank and padded mailboxes before calling the transport", async () => {
    const invalidMailbox = fc.oneof(
      whitespace,
      fc.tuple(padding, nonBlankText).map(([space, value]) => space + value),
      fc.tuple(nonBlankText, padding).map(([value, space]) => value + space),
    );

    await fc.assert(
      fc.asyncProperty(invalidMailbox, nonBlankText, async (mailbox, id) => {
        const fetch = vi.fn<typeof globalThis.fetch>();
        const client = Maildrop({ fetch });
        const requests = [
          client.getMailbox({ mailbox }),
          client.getAltInbox({ mailbox }),
          client.getMessage({ mailbox, id }),
          client.deleteMessage({ mailbox, id }),
        ];

        await Promise.all(requests.map((request) => expect(request).rejects.toThrow(TypeError)));
        expect(fetch).not.toHaveBeenCalled();
      }),
    );
  });

  it("rejects blank message IDs for both reads and deletes before calling the transport", async () => {
    await fc.assert(
      fc.asyncProperty(nonBlankText, whitespace, async (mailbox, id) => {
        const fetch = vi.fn<typeof globalThis.fetch>();
        const client = Maildrop({ fetch });

        await expect(client.getMessage({ mailbox, id })).rejects.toThrow(TypeError);
        await expect(client.deleteMessage({ mailbox, id })).rejects.toThrow(TypeError);
        expect(fetch).not.toHaveBeenCalled();
      }),
    );
  });

  it("preserves GraphQL error order, metadata, and partial data", async () => {
    const graphqlErrors = fc.array(
      fc.record({ message: text, extensions: fc.record({ code: text }) }),
      {
        minLength: 1,
        maxLength: 5,
      },
    );
    const partialData = fc.record({ status: fc.option(text) });

    await fc.assert(
      fc.asyncProperty(graphqlErrors, partialData, async (errors, data) => {
        const fetch = vi
          .fn<typeof globalThis.fetch>()
          .mockResolvedValueOnce(Response.json({ errors, data }));
        const client = Maildrop({ fetch });

        const request = client.getStatus();
        await expect(request).rejects.toBeInstanceOf(MaildropApiError);
        await expect(request).rejects.toMatchObject({
          errors,
          data,
          message: errors.map(({ message }) => message).join("; "),
        });
      }),
    );
  });

  it("preserves the status and body of HTTP failures", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 400, max: 599 }), text, async (status, detail) => {
        const body = `Error: ${detail}`;
        const fetch = vi
          .fn<typeof globalThis.fetch>()
          .mockResolvedValueOnce(new Response(body, { status }));
        const client = Maildrop({ fetch });

        const request = client.getStatus();
        await expect(request).rejects.toBeInstanceOf(MaildropHttpError);
        await expect(request).rejects.toMatchObject({ status, body });
      }),
    );
  });

  it("isolates overlapping deadlines and clears timers for settled requests", async () => {
    vi.useFakeTimers();
    try {
      await fc.assert(
        fc.asyncProperty(fc.nat(100), fc.nat(100), async (headStart, timeTogether) => {
          const startDelay = headStart + 2;
          const timeout = startDelay + timeTogether + 1;
          const data = { status: "operational" };
          const fetch = vi
            .fn<typeof globalThis.fetch>()
            .mockImplementationOnce(
              (_input, init) =>
                new Promise<Response>((_resolve, reject) => {
                  const signal = init?.signal;
                  signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
                }),
            )
            .mockImplementationOnce(
              () =>
                new Promise<Response>((resolve) => {
                  setTimeout(() => resolve(Response.json({ data })), timeTogether + 2);
                }),
            );
          const client = Maildrop({ fetch, timeout });
          const first = client.getStatus().catch((error: unknown) => error);
          await vi.advanceTimersByTimeAsync(startDelay);
          const second = client.getStatus();
          const firstSignal = fetch.mock.calls[0]?.[1]?.signal;
          const secondSignal = fetch.mock.calls[1]?.[1]?.signal;

          await vi.advanceTimersByTimeAsync(timeTogether);
          expect(firstSignal?.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          expect(firstSignal?.aborted).toBe(true);
          expect(secondSignal?.aborted).toBe(false);
          const error = await first;
          expect(error).toBeInstanceOf(MaildropTimeoutError);
          expect(error).toMatchObject({ timeout });

          await vi.advanceTimersByTimeAsync(1);
          await expect(second).resolves.toEqual(data);
          expect(vi.getTimerCount()).toBe(0);
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
