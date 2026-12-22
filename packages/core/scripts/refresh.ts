// `pnpm spec:refresh`: brings the vendored OpenAPI document up to tipee's
// newest stable version, regenerates the client and the plugin bundle, and
// prints what changed (change.ts). It only rewrites files of this checkout, so it is safe
// to run locally; review the diff, or throw it away. The summary says which
// release it calls for (major when an operation disappeared, minor when one
// was added, patch otherwise); with --bump it also moves the version to it,
// and --report <file> writes the summary as JSON for the spec-refresh workflow.

import { runMain } from '@effect/platform-node/NodeRuntime';
import { layer as nodeServices } from '@effect/platform-node/NodeServices';
import {
  Array as Arr,
  Console,
  Effect,
  FileSystem,
  Option,
  Order,
  Path,
  Schema as Codec,
  Stdio,
  Stream,
  String as Str,
} from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import { DOCS, bumped, compare, describe } from './change.ts';
import type { Level } from './change.ts';
import { SpecError, decodeDocument, specDirectory, vendored } from './spec.ts';

const repository = Path.Path.useSync((path) => path.join(import.meta.dirname, '..', '..', '..'));
const json = Codec.encodeEffect(Codec.fromJsonString(Codec.Unknown));

// Fails on any HTTP error.
const download = Effect.fn('download')(
  function* (url: string) {
    const client = yield* HttpClient.HttpClient;
    const response = yield* HttpClient.filterStatusOk(client).get(url);
    return yield* response.text;
  },
  (effect, url) =>
    Effect.mapError(effect, (cause) =>
      SpecError.make({ message: `could not download ${url}: ${cause.message}` }),
    ),
);

// Replaces a passage that must be there.
const rewrite = Effect.fn('rewrite')(function* (file: string, from: string, to: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fs.readFileString(file);
  if (Str.includes(from)(text)) {
    return yield* fs.writeFileString(file, Str.replace(from, to)(text));
  }
  const directory = yield* repository;
  return yield* SpecError.make({
    message: `"${from}" is not in ${path.relative(directory, file)}`,
  });
});

// The tools' own output goes to stderr; stdout carries the summary.
const run = Effect.fn('run')(function* (command: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const stdio = yield* Stdio.Stdio;
  const cwd = yield* repository;
  const handle = yield* spawner.spawn(
    ChildProcess.make(command, args, { cwd, stderr: 'inherit', stdin: 'ignore' }),
  );
  yield* Effect.all([Stream.run(handle.stdout, stdio.stderr()), handle.exitCode], {
    concurrency: 'unbounded',
  }).pipe(
    Effect.filterOrFail(
      ([, exitCode]) => exitCode === ChildProcessSpawner.ExitCode(0),
      () => SpecError.make({ message: `${command} ${Arr.join(args, ' ')} failed` }),
    ),
  );
}, Effect.scoped);

// The docs index links every page of each version as versions/<YY.MM.DD>/…
// (`preview` is not a stable version); the dates sort as text.
const latestVersion = Effect.fn('latestVersion')(function* (pinned: string) {
  const index = yield* download(`${DOCS}/llms.txt`);
  const latest = Arr.last(
    Arr.sort(
      Arr.map(
        Arr.fromIterable(Str.matchAll(/\/versions\/(?<version>\d{2}\.\d{2}\.\d{2})\//gu)(index)),
        (match) => match.groups?.version ?? '',
      ),
      Order.String,
    ),
  );
  if (Option.isNone(latest) || latest.value < pinned) {
    return yield* SpecError.make({
      message: `no stable version at or after ${pinned} in ${DOCS}/llms.txt`,
    });
  }
  return latest.value;
});

// The version lives in plugin.json, SERVER_VERSION and the marketplace ref (see version.test.ts).
const manifest = Path.Path.useSync((path) =>
  path.join(import.meta.dirname, '../../../plugins/tipee/.claude-plugin/plugin.json'),
);
const pluginVersion = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* manifest;
  const text = yield* fs.readFileString(file);
  const { version } = yield* Codec.decodeEffect(
    Codec.fromJsonString(Codec.Struct({ version: Codec.String })),
  )(text);
  return version;
});
const bump = Effect.fn('bump')(function* (level: Level) {
  const path = yield* Path.Path;
  const directory = yield* repository;
  const current = yield* pluginVersion;
  const file = yield* manifest;
  const next = bumped(current, level);
  yield* rewrite(file, `"version": "${current}"`, `"version": "${next}"`);
  yield* rewrite(
    path.join(directory, 'packages', 'mcp', 'src', 'Server.ts'),
    `SERVER_VERSION = '${current}'`,
    `SERVER_VERSION = '${next}'`,
  );
  yield* rewrite(
    path.join(directory, '.claude-plugin', 'marketplace.json'),
    `"ref": "v${current}"`,
    `"ref": "v${next}"`,
  );
  return `${current} → ${next}`;
});

const refresh = Effect.fn('refresh')(function* (options: {
  readonly bump: boolean;
  readonly report: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const checkout = yield* repository;
  const specs = yield* specDirectory;
  const { document: before, file: vendoredFile } = yield* vendored();
  const pinned = before.info.version;
  const latest = yield* latestVersion(pinned);
  // Written as downloaded: parsing would move numeric keys (response codes) first.
  const source = `${DOCS}/openapi/${latest}.json`;
  const downloaded = yield* download(source);
  const after = yield* decodeDocument(downloaded, source).pipe(
    Effect.filterOrFail(
      (document) => document.info.version === latest,
      (document) =>
        SpecError.make({ message: `${source} declares version ${document.info.version}` }),
    ),
  );
  const change = yield* compare(before, after);

  // Writes the new document, moves the version when asked, then regenerates
  // the client and rebuilds the bundle; returns the version change, if any.
  const update = Effect.gen(function* () {
    yield* fs.writeFileString(path.join(specs, `tipee-${latest}.json`), downloaded);
    if (change.moved) {
      yield* fs.remove(vendoredFile);
      yield* rewrite(
        path.join(checkout, 'packages', 'core', 'src', 'TipeeClient.ts'),
        `TIPEE_API_VERSION = '${pinned}'`,
        `TIPEE_API_VERSION = '${latest}'`,
      );
      // The README's compatibility section names the version too.
      yield* rewrite(
        path.join(checkout, 'README.md'),
        `tipee API ${pinned}`,
        `tipee API ${latest}`,
      );
    }
    const version = yield* options.bump ? Effect.asSome(bump(change.level)) : Effect.succeedNone;
    yield* run('pnpm', ['exec', 'oxfmt', specs]);
    yield* run('pnpm', ['generate']);
    yield* run('pnpm', ['build']);
    return version;
  });
  const version = change.changed ? yield* update : Option.none<string>();

  const { body, branch, title } = describe(change, version);
  yield* Console.log(change.changed ? `# ${title}\n\n${body}` : `tipee API ${pinned} is current.`);
  if (Option.isSome(options.report)) {
    const report = yield* json({
      body,
      branch,
      changed: change.changed,
      needs_major: change.level === 'major',
      title,
    });
    yield* fs.writeFileString(options.report.value, report);
  }
});

const command = Command.make(
  'spec:refresh',
  {
    bump: Flag.Boolean('bump').pipe(
      Flag.withDescription('Also move the plugin version to the release the change calls for'),
      Flag.withDefault(false),
    ),
    report: Flag.String('report').pipe(
      Flag.withDescription('Write the summary as JSON to this file, for the spec-refresh workflow'),
      Flag.optional,
    ),
  },
  refresh,
);

const main = Effect.gen(function* () {
  const version = yield* pluginVersion;
  yield* command.pipe(Command.run({ version }));
});

runMain(Effect.provide(main, [nodeServices, FetchHttpClient.layer]));
