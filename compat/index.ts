import { request as httpsRequest } from "https";
import type { IncomingMessage } from "http";
import { URL } from "url";
import {
  baseUrl,
  createOperations,
  decodeGraphQLData,
  defaultTimeout,
  maxErrorBodyBytes,
  maxResponseBytes,
  redirectStatuses,
  validateTimeout,
} from "../src/client-core.js";
import { MaildropHttpError, MaildropResponseError, MaildropTimeoutError } from "../src/errors.js";

export {
  MaildropApiError,
  MaildropError,
  MaildropHttpError,
  MaildropResponseError,
  MaildropTimeoutError,
} from "../src/errors.js";
export type {
  AltInboxResponse,
  DeleteMessageResponse,
  EmptyVariables,
  GraphQLError,
  MailboxResponse,
  MailboxVariables,
  Message,
  MessageResponse,
  MessageVariables,
  PingResponse,
  PingVariables,
  StatisticsResponse,
  StatusResponse,
} from "../src/types.js";

export type MaildropOptions = {
  endpoint?: string;
  timeout?: number;
};

type CompleteResponse = (
  ...[,]: [error: Error | undefined, body?: string, cancel?: boolean]
) => void;

const incompleteBody = () =>
  new MaildropResponseError("Maildrop API response body closed before reaching EOF", undefined);

function collectResponse(response: IncomingMessage, complete: CompleteResponse): void {
  const status = response.statusCode;
  if (status === undefined) {
    complete(
      new MaildropResponseError("Maildrop API response has no HTTP status", undefined),
      "",
      true,
    );
    return;
  }

  const httpError = status < 200 || status >= 300;
  if (redirectStatuses.has(status)) {
    complete(new MaildropHttpError(status, ""), "", true);
    return;
  }

  const encoding = response.headers["content-encoding"];
  const hasEncodedBody = encoding?.split(",").some((value) => {
    const coding = value.trim().toLowerCase();
    return coding !== "" && coding !== "identity";
  });
  if (hasEncodedBody) {
    complete(
      new MaildropResponseError("Maildrop API response requires identity encoding", undefined),
      "",
      true,
    );
    return;
  }

  const limit = httpError ? maxErrorBodyBytes : maxResponseBytes;
  let bytes: Buffer = Buffer.alloc(0);
  let length = 0;
  const unreadableBody = () => {
    complete(incompleteBody(), "", true);
  };
  const responseText = () => bytes.toString("utf8", 0, length).replace(/^\uFEFF/, "");

  response.on("aborted", unreadableBody);
  response.on("close", () => {
    if (!response.complete) unreadableBody();
  });
  response.on("data", (chunk: Buffer) => {
    const available = limit - length;
    if (!httpError && chunk.length > available) {
      response.pause();
      complete(
        new MaildropResponseError(`Maildrop API response exceeded ${limit} bytes`, undefined),
        "",
        true,
      );
      return;
    }

    const count = Math.min(available, chunk.length);
    const required = length + count;
    if (required > bytes.length) {
      const expanded = Buffer.alloc(Math.min(limit, Math.max(4096, bytes.length * 2, required)));
      bytes.copy(expanded, 0, 0, length);
      bytes = expanded;
    }
    chunk.copy(bytes, length, 0, count);
    length = required;

    if (httpError && length === limit) {
      response.pause();
      complete(new MaildropHttpError(status, responseText()), "", true);
    }
  });
  response.once("end", () => {
    if (!response.complete) {
      unreadableBody();
      return;
    }
    const text = responseText();
    complete(httpError ? new MaildropHttpError(status, text) : undefined, text);
  });
}

function readResponse(endpoint: URL, body: string, timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const major = Number.parseInt(process.versions.node, 10);
    const tlsOptions =
      major < 12
        ? { secureProtocol: "TLSv1_2_method" as const }
        : { minVersion: "TLSv1.2" as const };
    const request = httpsRequest({
      ...tlsOptions,
      protocol: "https:",
      hostname: endpoint.hostname.replace(/^\[|\]$/g, ""),
      port: endpoint.port,
      path: endpoint.pathname + endpoint.search,
      method: "POST",
      rejectUnauthorized: true,
      headers: {
        accept: "application/json",
        "accept-encoding": "identity",
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
        "user-agent": "simple-maildrop",
      },
    });

    let finished = false;
    const complete: CompleteResponse = (error, text = "", cancel = false) => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      if (error) reject(error);
      else resolve(text);
      if (cancel) request.destroy();
    };
    const deadline = setTimeout(() => {
      complete(new MaildropTimeoutError(timeout, undefined), "", true);
    }, timeout);

    request.on("error", (error: Error) => {
      complete(error);
    });
    request.once("response", (response) => {
      if (finished) {
        response.on("error", () => undefined);
        request.destroy();
        return;
      }
      // Keep an error listener even when we cancel as soon as headers arrive.
      response.on("error", (error: Error) => {
        complete(
          new MaildropResponseError("Maildrop API response body closed before reaching EOF", error),
          "",
          true,
        );
      });
      collectResponse(response, complete);
    });
    request.end(body);
  });
}

/** Create a Maildrop client using the legacy Node.js HTTPS transport. */
export const Maildrop = (options: MaildropOptions = {}) => {
  const endpoint = new URL(options.endpoint ?? baseUrl);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.hash) {
    throw new TypeError("Maildrop endpoint must be an HTTPS URL without credentials or a fragment");
  }
  const timeout = options.timeout ?? defaultTimeout;
  validateTimeout(timeout);

  return createOperations(<V, R>(query: string, variables: V) =>
    readResponse(endpoint, JSON.stringify({ query, variables }), timeout).then((text) =>
      decodeGraphQLData<R>(text),
    ),
  );
};

export type MaildropClient = ReturnType<typeof Maildrop>;
export default Maildrop;
