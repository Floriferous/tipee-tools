// The tool of one operation: its name, description, schemas and annotations,
// all from tipee's document, and what it says for tipee's answer.

import { TipeeError, operations } from '@tipee-tools/core';
import type { Answer, Operation } from '@tipee-tools/core';
import { Array as Arr, Option, Schema, String as Str, pipe } from 'effect';
import { Tool } from 'effect/ai';

/** What a tool returns when tipee answers with no content (201/204). */
export const Done = Schema.Struct({ done: Schema.Literal(true) });

// What a tool returns for tipee's answer: its body, or `done` without one.
export const said = ({ body }: Answer): unknown => Option.getOrElse(body, () => ({ done: true }));

// Claude Desktop never loads the plugin's skill: what a write must do first
// has to travel with the tool itself.
const CONFIRM =
  'Changes tipee: first tell the user exactly what will change and for whom, and wait for ' +
  'their yes, unless they asked for this precise change.';

const describe = (operation: Operation): string => {
  if (operation.readOnly) {
    return operation.description;
  }
  // Some tipee descriptions lack a final period; CONFIRM must not run into them.
  const text = Str.trimEnd(operation.description);
  const base = /[.!?]$/u.test(text) ? text : `${text}.`;
  const final = /\.delete/u.test(operation.path) ? ' It cannot be undone.' : '';
  return `${base} ${CONFIRM}${final}`;
};

const words = (part: string): string => Str.replaceAll('-', ' ')(part);

// `/api/schedule/day-tasks.submit-for-contributor` → "Day tasks: submit for contributor".
export const titleOf = (path: string): string => {
  const [resource, verb = ''] = pipe(path, Str.replace(/^\/api\/[^/]+\//u, ''), Str.split('.'));
  return `${Str.capitalize(words(resource))}: ${words(verb)}`;
};

const toolFor = (operation: Operation) =>
  Tool.dynamic(operation.name, {
    description: describe(operation),
    failure: TipeeError,
    parameters: operation.parameters,
    success: operation.success ?? Done,
  })
    .annotate(Tool.Title, titleOf(operation.path))
    .annotate(Tool.Strict, true)
    .annotate(Tool.Readonly, operation.readOnly)
    .annotate(Tool.Destructive, operation.destructive)
    .annotate(Tool.Idempotent, operation.readOnly);

/** One tool per operation of the catalogue, in document order. */
export const operationTools = Arr.map(operations, (operation) => toolFor(operation));
