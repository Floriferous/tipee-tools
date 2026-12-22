// What moved between two versions of tipee's document, and the release it
// calls for: tool names are the public surface, so one that disappeared or was
// renamed breaks users (major), a new one is a feature (minor), and anything
// else is a patch. The summary, the workflow's label and `--bump` all read it.

import {
  Array as Arr,
  Effect,
  Option,
  Record as Rec,
  Schema as Codec,
  String as Str,
} from 'effect';
import { dual } from 'effect/Function';

import { toolName, toolRoutes } from './spec.ts';
import type { Document } from './spec.ts';

export const DOCS = 'https://api.tipee.ch';
const json = Codec.encodeEffect(Codec.fromJsonString(Codec.Unknown));

export type Level = 'major' | 'minor' | 'patch';

interface Names {
  readonly added: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
}
export interface Change {
  /** The API versions of the two documents. */
  readonly from: string;
  readonly to: string;
  /** Whether tipee released a new version, rather than editing the document in place. */
  readonly moved: boolean;
  readonly changed: boolean;
  /** Operations, by tool name. */
  readonly operations: Names;
  readonly schemas: Names & { readonly changed: ReadonlyArray<string> };
  /** The release it calls for. */
  readonly level: Level;
}

const levelOf = ({ added, removed }: Names): Level => {
  if (removed.length > 0) {
    return 'major';
  }
  return added.length > 0 ? 'minor' : 'patch';
};

const namesIn = (before: ReadonlyArray<string>, after: ReadonlyArray<string>): Names => ({
  added: Arr.difference(after, before),
  removed: Arr.difference(before, after),
});

export const compare: {
  (after: Document): (before: Document) => Effect.Effect<Change, Codec.SchemaError>;
  (before: Document, after: Document): Effect.Effect<Change, Codec.SchemaError>;
} = dual(
  2,
  Effect.fn('compare')(function* (before: Document, after: Document) {
    const tools = (document: Document) => Arr.map(toolRoutes(document), toolName);
    const operations = namesIn(tools(before), tools(after));
    const old = before.components.schemas;
    const changed: Array<string> = [];
    for (const [name, schema] of Rec.toEntries(after.components.schemas)) {
      const previous = old[name];
      if (previous !== undefined && (yield* json(previous)) !== (yield* json(schema))) {
        changed.push(name);
      }
    }
    const moved = before.info.version !== after.info.version;
    return {
      changed: moved || (yield* json(after)) !== (yield* json(before)),
      from: before.info.version,
      level: levelOf(operations),
      moved,
      operations,
      schemas: { ...namesIn(Rec.keys(old), Rec.keys(after.components.schemas)), changed },
      to: after.info.version,
    };
  }),
);

/** The version a release of this level gives. */
export const bumped: {
  (level: Level): (version: string) => string;
  (version: string, level: Level): string;
} = dual(2, (version: string, level: Level): string => {
  const [major, minor = 0, patch = 0] = Arr.map(Str.split('.')(version), Number);
  if (level === 'major') {
    return `${major + 1}.0.0`;
  }
  return level === 'minor' ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`;
});

const list = (names: ReadonlyArray<string>): string =>
  names.length === 0
    ? 'none'
    : Arr.join(
        Arr.map(names, (name) => `\`${name}\``),
        ', ',
      );

export interface Summary {
  readonly body: string;
  readonly branch: string;
  readonly title: string;
}

/** The pull request of a change; `version` says how the plugin's version moved, if it did. */
export const describe: {
  (version: Option.Option<string>): (change: Change) => Summary;
  (change: Change, version: Option.Option<string>): Summary;
} = dual(2, (change: Change, version: Option.Option<string>): Summary => {
  const { from, level, moved, operations, schemas, to } = change;
  return {
    body: Arr.join(
      [
        moved
          ? `tipee released API ${to}; this moves the tools from ${from}. tipee supports ` +
            `${from} for at least 6 months after ${to}'s release: merge within that window.`
          : `tipee changed its ${to} document in place.`,
        `Changelog: ${DOCS}/changelog/${to}/changelog.md`,
        ...(level === 'major'
          ? [
              '> [!WARNING]\n> Operations disappeared or were renamed. Tool names are the public ' +
                'surface: this needs a major version, chosen by a person before merging.',
            ]
          : []),
        `### Operations\n\n- Added: ${list(operations.added)}\n- Removed: ${list(operations.removed)}`,
        `### Schemas\n\n- Added: ${list(schemas.added)}\n- Removed: ${list(schemas.removed)}\n` +
          `- Changed: ${list(schemas.changed)}`,
        Option.match(version, {
          onNone: () =>
            `### Release\n\nMerging this ships nothing: it goes out with the next release, ` +
            `which it makes at least a ${level} version.`,
          onSome: (move) => `### Version\n\n${move}`,
        }),
        'Read the diff of `packages/core/src/generated/TipeeApi.ts`: a patch in ' +
          '`packages/core/scripts/generate.ts` may need to follow, or to go once tipee fixed what it worked around.',
      ],
      '\n\n',
    ),
    branch: moved ? `spec-move-${to}` : 'spec-refresh',
    title: moved ? `Move to tipee API ${to}` : `Refresh the tipee API ${to} document`,
  };
});
