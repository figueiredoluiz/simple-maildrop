# Changelog

## 1.1.0

- Added the CommonJS `simple-maildrop/compat` entry point for Node.js 6.17.1 and newer.
- Added packed-package compatibility tests across Node.js 6 through 26.
- Updated development dependencies and moved the release workflow to Node.js 24.24.0.

## 1.0.0

- Declared the existing Maildrop client methods, request options, response types, and error classes stable.
- Refused HTTP redirects and limited successful responses to 8 MiB and retained HTTP error bodies to 64 KiB.
- Enforced request deadlines during response streaming and improved cleanup for Web streams, Node streams, and legacy async iterables.
- Added property-based tests, stream lifecycle coverage, and dependency audits in CI.

## 0.4.0

- Added typed results for every Maildrop GraphQL operation.
- Added the `ping` operation and complete message fields.
- Added `MaildropApiError` for GraphQL errors.
- Added configurable endpoint, fetch implementation, and request timeout options.
- Added validation for required mailbox and message identifiers.
- Added typed HTTP, response, and timeout errors.
- Added the shared `MaildropError` base class for programmatic error handling.
- Added request cancellation safety and optional variables for status/statistics/ping.
- Added opt-in live API contract tests.
- Added the public `MaildropClient` type and published source files for declaration maps.
- Added a `User-Agent` header and documented delete semantics and GraphQL compatibility.
- Preserved the existing `Maildrop()` factory and method variable shapes.

## 0.3.0

- Modernized the development toolchain and moved package management to pnpm.
