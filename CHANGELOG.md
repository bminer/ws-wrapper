# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [4.4.0] - 2026-12-15

### Added

- `DisconnectedError`, the reason given when an anonymous channel or inbound
  request ends because the connection did.
- `server` constructor option. **Set this to `true` for every WebSocket accepted
  by a server** so that anonymous channels opened by each end never share an ID.

### Changed

- Wire protocol: clients now send odd request IDs, and servers send even ones.
  This is compatible with older versions, but both ends must be upgraded to rule
  out anonymous channel ID collisions.
- Anonymous channels are now closed, and requests pending on them are rejected,
  when the WebSocket disconnects or is replaced using `bind()`. Previously, they
  stayed open forever, and async iterators waiting on them would hang.
- `this.signal` is now aborted in event handlers that are still processing a
  request when the WebSocket disconnects or is replaced.

### Fixed

- Handlers that return `null` (or a Promise resolving to `null`) now resolve the
  request with `null` instead of opening a bogus anonymous channel. Plain event
  handlers that return `null` no longer send a message to the remote end.
- A cancellation received for an **inbound** request that has already finished
  is now ignored. Previously, if an **outbound** request with the same request
  ID was pending, the cancellation would incorrectly resolve it with
  `undefined`.
- Requests rejected by middleware or because they have no handler are no longer
  counted in `activeRequestCount` forever.
- Responses to requests received on an old connection are no longer sent on a
  new one after `bind()`, where they could settle an unrelated request.
- An anonymous channel that is closed before its handler returns it, e.g.
  because the request was cancelled, is no longer registered as open forever. If
  the requestor is still waiting, the request is rejected.
- If both ends open an anonymous channel with the same ID, the request is now
  rejected instead of delivering messages to the wrong channel.

## [4.3.2] - 2026-09-08

### Changed

- Updated dependencies.

## [4.3.1] - 2026-05-03

### Changed

- Request IDs must now be positive integers (0 is no longer allowed).
- Removed unneeded processing of event handler arguments.

### Fixed

- `RequestAbortedError` and `RequestTimeoutError` are now properly exported.
- For anonymous channels inheriting the `AbortSignal` from the initial request,
  the abort reason is now correctly forwarded to the remote and to
  `closeSignal`.

## [4.3.0] - 2026-04-30

### Added

- TypeScript support for typed requests. (EXPERIMENTAL)
- CI workflow to run linter and tests.
- Optional `error` parameter to `WebSocketWrapper.abort`.
- Missing JSDoc comments.
- README library comparison table.

### Changed

- Wire protocol: `h` field is now numeric (numeric strings still accepted for
  backward compatibility).
- `package.json` `files` whitelist to reduce npm package size.
- Improved browser detection for `options.errorToJSON`.
- Clarified `bind()` documentation for pending outbound requests.
- Documented event handler error behavior.

### Fixed

- Package exports bug.
- `channel.of("")` now throws as expected.
- `iterableHandler` now works for handlers that return Promises.

## [4.2.0] - 2026-04-16

### Added

- Anonymous (request-scoped) channels.
- `WebSocketChannel[Symbol.asyncIterator]`.
- `iterableHandler(fn)` handler wrapper.
- Custom `messageEncode` / `messageDecode` options.
- Additional integration test coverage.

### Changed

- Split API and wire protocol documentation into dedicated documents.
- Updated README and TypeScript definitions.
- Updated lint configuration and upgraded ESLint to v10.

### Fixed

- Request cancellation when a request resolves to an anonymous channel.
- Async iterator behavior in edge cases.
- Channel abort/close handling, including close reason support.
- Example/test lint issues and compatibility with Node 14 lint target.

## [4.1.0] - 2026-03-29

### Added

- See 4.0.0 below for further details.

### Changed

- Redesigned encoding of rejection and cancellation payloads.

### Fixed

- `package.json` example-app bundling configuration.

## [4.0.0] - 2026-03-28 [YANKED]

### Added

- TypeScript declarations file.
- Initial automated test suite.
- Request cancellation support and error classes.

### Changed

- Updated dependencies.
- Node.js 14+ is now explicitly required.
- README cleanup and linter configuration updates.

### Fixed

- Validation for `options.requestTimeout`.
- Validation for sockets passed to `wrapper.bind()`.
- Pending-message send behavior.

## [3.0.3] - 2025-05-18

### Changed

- Updated dependencies.

## [3.0.2] - 2025-01-27

### Changed

- Added `"connect"` to `NO_WRAP_EVENTS`.
- Added Go server-wrapper reference in the README.
- Ran Prettier formatting on Markdown.

### Fixed

- Convert string `msg.e` values into `Error` instances.
- README typo fixes.

## [3.0.1] - 2025-01-18

### Added

- Added `index.mjs` entrypoint.

## [3.0.0] - 2025-01-17

### Changed

- Migrated package to ES Modules.
- Migrated example app build to Parcel.
- Improved ESLint configuration.
- Code formatting updates.

### Fixed

- Example app bug fixes.

[unreleased]: https://github.com/bminer/ws-wrapper/compare/v4.4.0...HEAD
[4.4.0]: https://github.com/bminer/ws-wrapper/compare/v4.3.2...v4.4.0
[4.3.2]: https://github.com/bminer/ws-wrapper/compare/v4.3.1...v4.3.2
[4.3.1]: https://github.com/bminer/ws-wrapper/compare/v4.3.0...v4.3.1
[4.3.0]: https://github.com/bminer/ws-wrapper/compare/v4.2.0...v4.3.0
[4.2.0]: https://github.com/bminer/ws-wrapper/compare/v4.1.0...v4.2.0
[4.1.0]: https://github.com/bminer/ws-wrapper/compare/v4.0.0...v4.1.0
[4.0.0]: https://github.com/bminer/ws-wrapper/compare/v3.0.3...v4.0.0
[3.0.3]: https://github.com/bminer/ws-wrapper/compare/v3.0.2...v3.0.3
[3.0.2]: https://github.com/bminer/ws-wrapper/compare/v3.0.1...v3.0.2
[3.0.1]: https://github.com/bminer/ws-wrapper/compare/v3.0.0...v3.0.1
[3.0.0]: https://github.com/bminer/ws-wrapper/releases/tag/v3.0.0
