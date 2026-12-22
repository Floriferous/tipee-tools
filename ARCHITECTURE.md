# Architecture

**Status:** describes the code on `main`: an Effect 4 client generated from
tipee's OpenAPI document, an MCP server with one tool per operation, and one
bundle of it shipped as a Claude Code plugin and a Claude Desktop extension.
The [README](README.md) tells the user's side; change both together.

## Shape

```
tipee-tools/
├── packages/
│   ├── core/                      # generated HttpApi, TipeeClient, operation catalogue, errors, test kit
│   │   ├── spec/                  # tipee's OpenAPI document, one pinned version
│   │   └── scripts/               # generate.ts (patch + generate), refresh.ts (pnpm spec:refresh), change.ts, spec.ts
│   └── mcp/                       # toolkit, handlers, check, updates, telemetry, stdio server
├── plugins/
│   └── tipee/                     # the plugin, also workspace package @tipee-tools/plugin
│       ├── .claude-plugin/plugin.json, .mcp.json, skills/tipee/
│       ├── src/main.ts, tsdown.config.ts  # bundled into server/tipee-mcp.mjs, committed
│       └── scripts/pack-mcpb.ts         # Claude Desktop manifest and .mcpb
├── .claude-plugin/marketplace.json      # lists ./plugins/tipee: the repo is the marketplace
├── .claude/skills/                      # contributor skills: tipee, effect-v4
└── .github/workflows/                   # verify.yml (checks, then releases), spec-refresh.yml
```

## Why Effect 4

One library covers what would otherwise be five: `HttpApi` and `Schema` for
the generated API, its client and the tools' JSON Schemas; `HttpClient` for
timeouts, retries and typed failures; `Config` for settings, the key kept
`Redacted`; `McpServer`, `Tool` and `Toolkit` for the server; `@effect/vitest`
for tests on a controllable clock. [Effect 4.0][effect-40] is stable, but
`http`, `http-api` and `ai` are marked unstable and may change in a minor
release: the version is pinned exactly, Renovate moves the Effect packages
together, and `.claude/skills/effect-v4` keeps agents from writing v3.

## Why MCP

Both Claude apps launch an MCP server as a declared command with a declared
environment, so the key they collected reaches it without touching a file,
and Claude Desktop runs it with its own Node. Claude Code keeps plugin secrets
out of Bash commands, so a CLI would need key storage of its own for no gain.

## Generated, and patched in one place

`@effect/openapi-generator` turns the vendored document into
`packages/core/src/generated/TipeeApi.ts`, committed and never edited.
`HttpApi.reflect` yields the operation catalogue, and each operation becomes a
strict `Tool.dynamic`, plus `check_setup` and `update_plugin`, read-only or
destructive by its verb. The few operations agents edit in bulk also get a
`<name>_many` tool (`Batch.ts`): up to 50 items applied one after another in
one call, stopped at the first failure or after 30 s, with a report of what
was applied, what failed and what was not sent. tipee has no batch endpoint
or transaction, but each request is atomic, so that report is exact; an item
whose answer was lost or cannot be read is reported as `unknown`, to read
back. Wherever the
document disagrees with tipee or with what Claude needs, the fix is a JSON
Patch in `packages/core/scripts/generate.ts`,
nowhere else; granting and revoking roles, forcing a password change and
deleting a shift template are left out (`EXCLUDED` in `scripts/spec.ts`).
Every Monday a workflow runs `pnpm spec:refresh`, which fetches tipee's
newest stable document and regenerates, and opens one PR with what moved and
the release it calls for (a `needs-major` label when an operation
disappears); merging it ships nothing until the next release.

## One bundle, two channels

The plugin's only build bundles `@tipee-tools/mcp` and Effect into
`plugins/tipee/server/tipee-mcp.mjs` with tsdown, for Node 22.19 and without
JSDoc. The file is committed and `pnpm verify` fails when it is stale, so
installing the plugin installs nothing: Claude Code clones the marketplace and
runs it with `node`. `pnpm pack` wraps the same file in `tipee-<version>.mcpb`
with a manifest generated from the toolkit, so tool names and descriptions
cannot drift. Claude Desktop reads no skills, so the server's instructions,
the tool descriptions (every write asks Claude to confirm first) and the error
messages, each naming its fix, carry the guidance.

## Settings

The instance and the key come from the client: the plugin's `userConfig` in
Claude Code (through `.mcp.json`), the manifest's `user_config` in Claude
Desktop; both keep the key as a secret. The server reads `TIPEE_INSTANCE` and
`TIPEE_API_KEY` with `Config`. The instance is normalized (`ACME` and
`https://acme.tipee.net/` give `acme`) and refused unless it is one DNS label,
so no value sends the key to another host; the key is trimmed and `Redacted`.
A missing, blank or invalid setting does not stop the server, since Claude
keeps stderr in logs users never open: every tipee call, `check_setup`'s
included, fails with what to fix, nothing is sent, and the start writes it on
stderr and records `server_failed`. An unknown instance or a refused key is a
tool error naming the setting to fix. `TIPEE_POSTHOG_HOST`, `TIPEE_POSTHOG_KEY`, `TIPEE_RELEASES_URL`,
`TIPEE_DOWNLOAD_BASE`, `TIPEE_UPDATE_CHANNEL` and `TIPEE_OPENER` exist for
tests and forks, not users.

## Updates and telemetry

**Updates.** `check_setup` looks up GitHub's latest release each time, keeping
nothing on disk, and offers it on a failed check too; a failed lookup means
nothing to report there, but fails `update_plugin`. A launch's first tool
call also starts a lookup, and the first answer after it ends with a note
for Claude to offer the update, in a text block of its own so the structured
answer still matches its schema (`Notice.ts`): once per launch, and never
after `check_setup` or `update_plugin`, which say it themselves. `update_plugin` acts
by the channel the server's path reveals. In Claude Desktop it downloads
`tipee-<version>.mcpb` to a temporary directory and checks it against the
release's `SHA256SUMS`; on macOS it opens the file, so Claude Desktop asks to
update and keeps the settings, and elsewhere it says where the file is. In
Claude Code it gives the update commands: marketplace auto-update is off by
default.

**Telemetry** is always on and disclosed in the README. Events go to PostHog's
EU cloud in batches that never delay a tool: a session at a launch's first
tool call, each call's tool, duration and outcome, an update offered, and
the failures that point at a bug, at tipee drifting from its document or at a
request tipee refused as invalid, by reason, status, the names of the fields
concerned and of the parameters sent, never with tipee's text or a value. An installation is a hash of the machine and
account names, grouped under its tipee instance.

## Platforms and Node

Claude Desktop runs the extension with its own Node on macOS and Windows; on
Windows the update only downloads, and the user opens the file. The Linux beta
is untested. Claude Code needs `node` 22.19 or newer on its PATH, the first
22.x with `tls.setDefaultCACertificates`, which lets the server trust the
system's certificates where a network inspects HTTPS. Contributors use Node
26, which runs the TypeScript sources directly.

## Development

- `pnpm mcp` runs the server from source; `claude --plugin-dir ./plugins/tipee`
  loads the plugin after `pnpm build`.
- Turborepo runs `check`, `test`, `build` and `pack` per package, cached;
  transit nodes carry a dependency's change to its dependents.
- The pre-commit hook runs `pnpm fix` (fixers, regeneration), then `check` and
  `test`; `pnpm verify`, what CI runs, only checks (generate, lint, format,
  types, tests, bundle, pack, freshness of committed files, and the smoke
  test of the bundle, which CI also runs on Node 22.19).
- `.claude/skills/tipee` and `.claude/skills/effect-v4` brief contributors;
  `plugins/tipee/skills/tipee` explains the _product_ to Claude Code users.
- Every package is tested against the MSW fake of tipee in
  `@tipee-tools/core/testing`, which enforces tipee's real rules.
- `@effect/tsgo` adds Effect diagnostics to `tsc`, oxlint and the editor;
  Renovate proposes weekly npm and Actions updates, and pnpm refuses versions
  younger than a day, trust downgrades and exotic transitive sources.

## Releases

Users only ever get a tag. The marketplace on `main` lists the plugin as
`plugins/tipee` at tag `v<version>` (a `git-subdir` source), so Claude Code
installs and updates from that tag, never from `main`; Claude Desktop gets
the `.mcpb` of a release. Merging work releases nothing, and `main` may run
ahead of the latest release.

A release is a PR that bumps the version in its three places: `plugin.json`,
`SERVER_VERSION` and the marketplace's `ref` (`version.test.ts` keeps them
together; `pnpm spec:refresh --bump` moves all three). Merging it publishes
the release: `verify.yml` tags `v<version>` on that commit and uploads the
`.mcpb` it tested as `tipee-<version>.mcpb` and `tipee.mcpb` with
`SHA256SUMS`, names every installed update tool relies on. Claude Code sees
the new version once its marketplace refreshes; for the minute between the
merge and the tag, an install of the new version fails and succeeds on a
retry. A broken release is fixed by a new patch; [SECURITY.md](SECURITY.md)
covers reporting.

## Not planned, and what would change that

- **A CLI or npm packages**: a user who wants tipee in a terminal or another
  agent; a CLI on `effect/cli` would share the core.
- **A hosted connector** (remote MCP with OAuth): a company that wants a
  zero-install rollout, and someone to run the service and hold its keys.
- **Signing the `.mcpb`**: a signature that removes Claude Desktop's "not
  verified" warning, or an organization that requires one.
- **The MCP registry**: a Claude app or an allowlist that installs from it.
- **Anthropic's directory**: demand beyond those who find this repository.

[effect-40]: https://effect.website/blog/releases/effect/40
