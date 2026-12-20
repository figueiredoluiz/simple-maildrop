# Simple Maildrop

[![License: MIT](https://img.shields.io/github/license/figueiredoluiz/simple-maildrop)](LICENSE)
[![CI status on main](https://github.com/figueiredoluiz/simple-maildrop/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/figueiredoluiz/simple-maildrop/actions/workflows/ci.yml)
[![Coverage gate: 100%](https://img.shields.io/badge/coverage%20gate-100%25-brightgreen)](vitest.config.ts)
[![npm version](https://img.shields.io/npm/v/simple-maildrop)](https://www.npmjs.com/package/simple-maildrop)
[![Monthly npm downloads](https://img.shields.io/npm/dm/simple-maildrop)](https://www.npmjs.com/package/simple-maildrop)

A simple TypeScript library for interacting with the Maildrop API.
Get more information about the Maildrop service at [maildrop.cc](https://maildrop.cc/).

This package is a small, dependency-free client for Maildrop's GraphQL API. It
uses the platform `fetch` implementation and exposes typed results for every
operation in the public schema.

## Requirements

- Node.js 24 or newer for the main entry point
- Node.js 6.17.1 or newer for the [compatibility entry point](#legacy-nodejs)
- pnpm 11 or newer for local development

## Installation

Install with pnpm:

```bash
pnpm add simple-maildrop
```

## Legacy Node.js

The same npm package contains a CommonJS build for legacy applications.

```bash
npm install simple-maildrop
```

```js
const { Maildrop } = require("simple-maildrop/compat");
const maildrop = Maildrop();
```

The compatibility entry point uses the same Maildrop operations and result
types. Its HTTPS transport verifies certificates, requires TLS 1.2 or later,
rejects redirects and compressed responses, and enforces the same request
deadline and body size limits. Its client options are `endpoint` and `timeout`.
Node.js versions past [end-of-life](https://nodejs.org/en/about/eol) lack
upstream security updates.

## API

The query and mutation documents mirror the official
[Maildrop GraphQL API schema](https://docs.maildrop.cc/api-reference/graphql-api-schema).

| Function | Variables | Result |
| --- | --- | --- |
| `getMailbox` | `{ mailbox }` | `{ inbox }` with message metadata |
| `getMessage` | `{ mailbox, id }` | `{ message }` with full content |
| `deleteMessage` | `{ mailbox, id }` | `{ delete }` — accepted for deletion, not proof the message existed |
| `getAltInbox` | `{ mailbox }` | `{ altinbox }` |
| `getStatistics` | none | `{ statistics }` |
| `getStatus` | none | `{ status }` |
| `ping` | `{ message? }` | `{ ping }` |

All response and variable types are exported from the package entry point.
GraphQL failures throw `MaildropApiError` (including any partial data), HTTP
failures throw `MaildropHttpError`, invalid responses throw
`MaildropResponseError`, and timeouts throw `MaildropTimeoutError`.

```typescript
import Maildrop, { MaildropError, type Message } from 'simple-maildrop';

const { inbox }: { inbox: Message[] | null } =
  await Maildrop().getMailbox({ mailbox: 'test' });

try {
  await Maildrop().getMessage({ mailbox: 'test', id: 'missing' });
} catch (error) {
  if (error instanceof MaildropError) {
    console.error('Maildrop request failed', error.name);
  }
}
```

`MaildropError` is the common base class for `MaildropApiError`,
`MaildropHttpError`, `MaildropResponseError`, and `MaildropTimeoutError`. Use it
when handling any error produced by this client.

## Compatibility

Existing method names and variable shapes are kept stable. New operations and
response fields are added without removing existing fields. Breaking changes
will be introduced only with an explicit deprecation period and migration
notes. Since `0.4.0`, GraphQL responses containing an `errors` array throw
`MaildropApiError`, even when partial data is also present; inspect the error's
`data` property when handling partial responses.

Historical `simple-maildrop` package contracts are maintained in the
[package compatibility test matrix](docs/compatibility.md). The current matrix
covers the `0.2.0` and `0.3.0` package methods, parameters, requests, and
outputs. Live Maildrop API validation is maintained separately in the
integration test suite.

## Client options

The existing `Maildrop()` call needs no changes. Optional client settings can
be supplied when needed:

```typescript
const maildrop = Maildrop({
  endpoint: 'https://api.maildrop.cc/graphql',
  timeout: 10_000,
});
```

The client uses the global `fetch` by default. Supplying `fetch` is useful for
tests or applications with a custom transport. The transport must return an
unconsumed response with a readable byte stream or a `null` body. JavaScript
adapters can also supply an async iterable byte stream. Requests time out after
ten seconds by default. The maximum supported timeout is 2,147,483,647 ms.
An asynchronous `destroy()` hook on a legacy byte stream should return a promise
that settles when teardown finishes. An evented adapter must pair `on()` with
`off()` or `removeListener()` and can signal completion with a terminal `close`
event. After cancellation or EOF, the client leaves a single passive error
listener on an evented body until teardown is signaled and the iterator has
finished closing. A legacy iterator can still deliver buffered bytes or reach
EOF after `close`, within the request deadline. The client calls `destroy()`
when it stops reading before EOF.
Use the final endpoint URL because the client rejects HTTP redirects.

The client rejects successful response bodies larger than 8 MiB with
`MaildropResponseError`. For HTTP errors, the client retains the first 64 KiB
of the response in `MaildropHttpError.body`, decoded as text. Redirect errors
report the status with an empty body.
Responses that exceed a smaller byte limit declared by a custom transport's
`size` option are rejected with `MaildropResponseError`.

`html` and `data` contain message content supplied by email senders. Treat both
fields as untrusted input and sanitize them before rendering.
Use synthetic data in Maildrop. Its inboxes and aliases are publicly
accessible. Log selected diagnostic fields, since full error objects can
contain partial email contents. [Maildrop privacy policy](https://maildrop.cc/privacy/)

## Usage

First, import the `Maildrop` function from the `simple-maildrop` package:

```typescript
import Maildrop from 'simple-maildrop';
```

Then, create a new `Maildrop` instance:

```typescript
const maildrop = Maildrop();
```

You can now use the `Maildrop` instance to interact with the Maildrop API:

```typescript
// Get a mailbox
const mailbox = await maildrop.getMailbox({ mailbox: 'test' });

// Get a message
const message = await maildrop.getMessage({ mailbox: 'test', id: '1' });

// Delete a message
const deleteResult = await maildrop.deleteMessage({ mailbox: 'test', id: '1' });

// Get an alternative inbox
const altInbox = await maildrop.getAltInbox({ mailbox: 'test' });

// Get statistics
const statistics = await maildrop.getStatistics();

// Get status
const status = await maildrop.getStatus();

// Check API connectivity
const ping = await maildrop.ping({ message: "hello" });
```

## Development

Install the development dependencies and run the validation suite with pnpm:

```bash
pnpm install
pnpm test
pnpm run typecheck
pnpm run lint
pnpm run format:check
```

Install the local Git hooks once per clone. The installer also sets up Codacy's
ESLint 9, Lizard (requires Python 3), and Opengrep analyzers.

```bash
pnpm run hooks:install
```

Pre-commit checks the staged snapshot. Pre-push checks the commit at each
outgoing branch or tag tip and requires the offline test suite to pass. Both
hooks run typecheck and Oxlint. The local Codacy rules scan TypeScript in
`src/` and `tests/` and JavaScript modules in `scripts/`. The included rules
cover the ESLint, complexity, and security findings tracked in this project.
Codacy's hosted rules are configured separately.

Run `pnpm run codacy:check` to scan the staged snapshot on demand. Rerun the
installer after updating the hooks.

Build the package with:

```bash
pnpm run build
```

Run the live contract checks manually when network access is available:

```bash
MAILDROP_LIVE_TEST=1 pnpm exec vitest run tests/maildrop.integration.test.ts
```

These tests call the non-mutating API operations only; the destructive delete
mutation is intentionally excluded. The normal test suite remains
deterministic and does not contact the Maildrop service.
