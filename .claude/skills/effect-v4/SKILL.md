---
name: effect-v4
description: Writing idiomatic Effect 4 code in this repo — services, layers, schemas, errors, HttpClient, McpServer, testing — and the API renames that differ from Effect 3 and from most training data. Use whenever editing TypeScript under packages/.
---

# Effect 4 in tipee-tools

This repo pins `effect` exactly (and `@effect/platform-node`,
`@effect/vitest`, `@effect/openapi-generator` with it; see
`packages/core/package.json`). v4 renamed and merged a lot; most
model training data describes v3. **Read the installed sources, not memory**:
`packages/core/node_modules/effect/src/<Module>.ts` (JSDoc with examples on
every export; pnpm links `effect` into each package, not the root), and
Effect's own agent docs shipped beside them:
`packages/core/node_modules/effect/AGENTS.md` and
`packages/core/node_modules/effect/ai-docs/`.

## Conventions (from Effect's AGENTS.md, applied here)

- `Effect.gen(function* () { … })` inline; `Effect.fn("Name.method")(function* (…) { … })`
  for reusable functions worth a span (`invoke`, `runBatch`, `observed`),
  `Effect.fnUntraced(function* (…) { … })` for internal helpers. Never wrap
  a bare `Effect.gen` in a function. Trailing arguments pipe the result:
  `Effect.fnUntraced(body, Effect.timeout(…), Effect.mapError(…))`; wrap an
  operator whose second parameter is not the function's arguments
  (`(effect) => Effect.ignore(effect)`). A generic function keeps
  `Effect.gen`, since `Effect.fn` would lose its type parameters
  (`check` in `Check.ts`, `settled` in tests).
- State shared across calls lives in Effect primitives, not `let`: `Ref`
  (`Ref.getAndSet` for check-and-set), `Deferred` for a result some calls
  wait on or look at (`Deferred.isDone`, `Deferred.await`), `Effect.cached`
  for something to start once (see `Notice.ts`).
- Checks go through tags and the `Predicate` module, not `instanceof` or
  hand-written object tests: `failure._tag === 'TipeeError'`,
  `Predicate.isTagged(x, 'UpdateFailed')`, `Predicate.hasProperty`,
  `Predicate.isObject`, and `Schema.is(TipeeError)` where the value is
  `unknown` and the class must be narrowed. What an answer says besides its
  body is a typed field (`Answer` in `Invoke.ts`), never a marker value.
- Services: `class X extends Context.Service<X, { … }>()("@tipee-tools/core/X") {}`
  with `static readonly layer = Layer.effect(X, Effect.gen(…))` returning
  `X.of({ … })`. Config-driven layers use `Layer.unwrap` (see `TipeeClient.layerConfig`).
- Errors: `class E extends Schema.TaggedError<E, { readonly brand: unique symbol }>()("E", { fields })`
  (every schema class carries a brand) with an `override get message()`
  that says what to do. One umbrella error with a tagged `reason` field
  (`TipeeError`) so callers use `Effect.catchReason`. Construct with
  `E.make(…)` and fail with `return yield* E.make(…)`, never `throw`.
- Native array, string and record methods go through Effect's modules:
  `import { Array as Arr, Record as Rec, String as Str } from 'effect'`.
- No Node built-ins and no globals for effects: files, paths, child
  processes, hashing and random ids come from Effect's services
  (`FileSystem`, `Path`, `ChildProcess`, `Digest`, `SecureRandom`), provided
  by the platform layer (`packages/mcp/src/Platform.ts`, NodeServices in
  scripts and tests); JSON goes through `Schema.fromJsonString`; time
  through `Clock`/`DateTime`; timers through `Effect.sleep`.
- Exported functions with two or more arguments are `dual`, so both the
  data-first call and the pipeable form work.
- Schemas: `Schema.Struct`, `Schema.Class<T>("id")({ … })` for named entities,
  `Schema.String.check(Schema.isPattern(re))`, `Schema.NullOr`,
  `Schema.optionalKey` for optional JSON keys, `Schema.Literals([…])`,
  `Schema.Union([…])`. Decoding strips unknown keys by default. Types:
  `typeof S.Type`. Descriptions via `.annotate({ description })` (they reach
  the MCP JSON Schema).
- HttpClient (`effect/http`): take `yield* HttpClient.HttpClient`,
  shape it with `HttpClient.mapRequest(flow(acceptJson, bearerToken, setHeader))`,
  timeouts and retries with `HttpClient.transformResponse` (`Effect.repeat` on
  transient responses, `Effect.retry` on errors; not `retryTransient`, which
  would resend writes; see `retried` in `TipeeClient.ts`), and hand it to
  `HttpApiClient.makeWith(api, { baseUrl, httpClient })`; decode a plain
  response with `HttpClientResponse.schemaJson(schema)`. Provide
  `FetchHttpClient.layer` (MSW intercepts it in tests). Effect 4.1 added
  `HttpClient.timeout`, `isTransientResponse`/`isTransientError` and
  Retry-After in `retryTransient`; none fits here: no 508, no read/write
  split, and `HttpClient.timeout` turns a timeout into a `TransportError`
  that `retried` would resend.
- MCP (`effect/ai`): `Tool.make(name, { description, parameters, success, failure })`
  `.annotate(Tool.Readonly, true)`, `Toolkit.make(...)`, handlers with
  `toolkit.toLayer(Effect.gen(…))`, server with `McpServer.toolkit(toolkit)`
  (here `McpServer.registerToolkit` under a wrapped `addTool`, to append a
  text block to answers: `Notice.ts`; `McpServer.middleware` cannot, its
  success being opaque) provided
  `McpServer.layerStdio({ name, version, protocols: [McpProtocol.v2025_11_25, …] })`
  and `NodeStdio.layer`. Entry point: `NodeRuntime.runMain(Layer.launch(layer))`,
  the effect wrapped in `Effect.provideService(Logger.LogToStderr, true)` and
  logging its own failure, with `{ disableErrorReporting: true }`: stdout is
  the protocol channel, and a failed start must not land there (see `start`
  in `packages/mcp/src/Start.ts`).
  A declared `failure` schema makes the MCP result carry `error.message`.
- Tests: `import { it, layer } from "@effect/vitest"`; `layer(L)("suite", (it) => …)`
  shares a layer; `it.effect` runs on the `TestClock` (fork with
  `Effect.forkChild`, `TestClock.adjust`, `Fiber.join` to drive retries;
  when the effect also waits on real I/O such as MSW, step the clock in a
  loop instead, as `settled` in `packages/core/test/answers.ts` does);
  `Effect.flip` to get the error. `TestClock` comes from `effect/testing`.
  To test what the MCP server itself does with tools (registrations,
  encoding, the `addTool` wrapper), use `McpTest.makeClient(layer, { protocols })`
  from `effect/ai`, in memory (see `test/notice.test.ts`); keep spawned
  stdio tests for the handshake and stderr.

## v4 renames and gotchas met in this repo

| Looking for (v3 / memory)                                | In v4                                                                                |
| :------------------------------------------------------- | :----------------------------------------------------------------------------------- |
| `Context.Tag`, `Effect.Service`, `ServiceMap.Service`    | `Context.Service<Self, Shape>()("id")`                                               |
| `Effect.fork`, `forkDaemon`                              | `Effect.forkChild`, `Effect.forkDetach`                                              |
| `Config.string`, `Config.redacted`                       | `Config.String`, `Config.Redacted` (capitalised)                                     |
| `Schema.filter`, `Schema.pattern`                        | `Schema.String.check(Schema.isPattern(re))`                                          |
| `Schema.optional` (key may be absent)                    | `Schema.optionalKey` (`optional` also allows `undefined`)                            |
| `Schema.Schema.Any` as a generic bound                   | `Schema.Constraint`; for `decodeUnknownSync` use `Schema.ConstraintDecoder<unknown>` |
| `ParseResult.TreeFormatter`                              | `error.message` on `SchemaError` already formats the issue                           |
| `HttpClientResponse.isOk`                                | compare `response.status` yourself, or `HttpClient.filterStatusOk`                   |
| `@effect/platform` imports                               | `effect/http`, `effect/ai`; Node bits from `@effect/platform-node`                   |
| `Effect.fork` in `it.effect` without adjusting the clock | nothing happens: `TestClock` starts at the epoch and never advances on its own       |

Since 4.0.0-rc.118 the former `effect/unstable/*` modules live at the top level
(`effect/http`, `effect/http-api`, `effect/ai`, `effect/cli`, …) but are still
marked `@stability unstable` and may break in a minor release; `Schema`,
`Config`, `Layer`, `Effect` are stable. The tsconfigs turn off the
`unstableApiUsage` diagnostic because depending on them is deliberate.
Renovate moves `effect` and the `@effect/*` packages (except `@effect/tsgo`)
together as one group; read that PR's diff and rerun `pnpm verify` before
merging.

## Type-checking and diagnostics

TypeScript 7 is the native compiler. `@effect/tsgo` is installed at the root
and patched into `typescript` and `oxlint-tsgolint` by the `prepare` script,
so `pnpm check`, `pnpm lint` and the editor (VS Code with the TypeScript 7
extension, see `.vscode/settings.json`) all surface Effect diagnostics.
`pnpm exec effect-tsgo diagnostics --project <tsconfig> --strict` prints them
on their own. Do not add `@effect/language-service`: it is the pre-7 plugin
(the `plugins` entries in the tsconfigs carry that name only because it is
the name `@effect/tsgo` reads).

## Lint

`oxlint.config.ts` documents every rule relaxed for Effect (capitalised
constructors, anonymous generators, `_tag`, one-letter type parameters,
`Array<T>`, PascalCase module files). Don't fight the rules with disable
comments; add a commented entry there instead.

Effect's own lint rules run in oxlint too: `@effect/tsgo` patches the
`effecttsgo` plugin into it (`pnpm install` runs the patch), and the
categories turn every rule on, newer ones included, for source, tests and
build scripts alike. Only `unstable-api-usage` and `api-stability-leak` are
off: the server and the client are built on effect/ai, effect/http and
effect/http-api. The build scripts are Effect programs run with
`NodeRuntime.runMain`; tests wrap MSW handlers in an Effect `resolver` and
read request bodies through `HttpServerRequest`. A new `@effect/tsgo`
release supports only some oxlint versions (`pnpm install` names them);
move the two together, as Renovate's toolchain group does.
