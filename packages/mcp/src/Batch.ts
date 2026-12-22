// The `*_many` tools, whole: from an operation, its batch tool's definition,
// how a call runs, and what is recorded of it. A batch applies one operation
// to a list of items, one after another, in one tool call. tipee has no batch endpoint and no transaction
// across requests, but each request is atomic (an error status changed
// nothing), so stopping at the first failure leaves an exact state: the
// items before it were applied, the failed one was not or may have been
// (`outcome`), and the rest were not sent. In order, never in parallel:
// writes to the same data at once make tipee interrupt one (508), and
// timelines depend on order.

import { CALL_TIMEOUT_SECONDS, TipeeError, Unreachable, operation } from '@tipee-tools/core';
import type { Answer, Operation, Outcome } from '@tipee-tools/core';
import { Array as Arr, Cause, Clock, Duration, Effect, Exit, Result, Schema } from 'effect';
import { Tool } from 'effect/ai';

import { said, titleOf } from './OperationTool.ts';
import type { Properties } from './Telemetry.ts';

// The operations with a `*_many` tool: those agents edit in bulk.
const BATCHED: ReadonlyArray<string> = [
  'schedules_create',
  'schedules_update',
  'resources_update',
  'absences_update',
  'timechecks_propose',
  'timechecks_validate',
];

// At most this many items per call: about 15 s of writes at today's latency.
const MAX_ITEMS = 50;

// No item starts after this many seconds…
const START_DEADLINE_SECONDS = 30;
// …and none runs past what a single call may take, retries and Retry-After
// waits included: an item still running then is cut short, its outcome unknown, so the call ends
// within the minute MCP clients wait.
const BUDGET_SECONDS = CALL_TIMEOUT_SECONDS;
const MILLIS_PER_SECOND = 1000;

// What a batch did, in item order; indices are 0-based positions in `items`.
const Report = Schema.Struct({
  applied: Schema.Int.annotate({
    description: 'How many items were applied: items[0] up to items[applied - 1].',
  }),
  failed: Schema.optionalKey(
    Schema.Struct({
      error: Schema.String,
      index: Schema.Int.annotate({
        description: '0-based position in items of the item that stopped the batch.',
      }),
      outcome: Schema.Literals(['not_applied', 'unknown']).annotate({
        description:
          'not_applied: tipee changed nothing for this item. unknown: it may have been ' +
          'applied; read it back before sending it again.',
      }),
    }),
  ),
  message: Schema.String,
  not_sent: Schema.Int.annotate({ description: 'How many items after those were never sent.' }),
});
/**
 * The report, plus each applied item's answer in order when the operation
 * answers with a body: results[i] is the answer to items[i].
 */
export type BatchReport = typeof Report.Type & { readonly results?: ReadonlyArray<unknown> };

// Applies one item; its index is for the record.
type Send = (item: unknown, index: number) => Effect.Effect<Answer, TipeeError>;

const plural = (count: number): string => (count === 1 ? '1 item' : `${count} items`);

const SUFFIXES: Record<string, string> = { few: 'rd', one: 'st', two: 'nd' };
const ordinals = new Intl.PluralRules('en', { type: 'ordinal' });
// `items[3] (the 4th)`: the index Claude sends, and the position people say.
const nth = (index: number): string =>
  `items[${index}] (the ${index + 1}${SUFFIXES[ordinals.select(index + 1)] ?? 'th'})`;

const appliedPart = (count: number): string =>
  count === 1
    ? '1 item applied (items[0])'
    : `${count} items applied (items[0] to items[${count - 1}])`;

// What an item that ran out of the batch's time says: it may have been sent.
const cutShort = (): TipeeError =>
  TipeeError.make({
    fix: 'This write may have been applied: read it back before sending it again.',
    reason: Unreachable.make({
      description: `no answer before the batch's ${BUDGET_SECONDS} s ran out`,
    }),
  });

// Why an item failed, or undefined for an interruption from outside, which
// is not the item's doing and goes on.
const failureOf = (
  cause: Cause.Cause<TipeeError>,
): { readonly error: string; readonly outcome: Outcome } | undefined => {
  const found = Cause.findError(cause);
  if (Result.isSuccess(found)) {
    const error = found.success;
    return { error: error.message, outcome: error.outcome };
  }
  if (Cause.hasInterruptsOnly(cause)) {
    return undefined;
  }
  const crash = Cause.squash(cause);
  return {
    error: `it failed unexpectedly: ${crash instanceof Error ? crash.message : String(crash)}`,
    outcome: 'unknown',
  };
};

// The first item's error, saying the batch stopped there.
const stoppedAtFirst = (error: TipeeError, count: number): TipeeError =>
  count === 1
    ? error
    : TipeeError.make({
        fix: Arr.join(
          Arr.filter(
            [
              error.fix,
              `The batch stopped at its first item: the other ${plural(count - 1)} were not sent.`,
            ],
            (part) => part !== undefined,
          ),
          ' ',
        ),
        reason: error.reason,
      });

// Sends each item in order, each within what is left of the batch's time,
// and stops at the first failure or once the start deadline has passed. When
// the very first item fails, the batch fails with its error (a crash
// propagates), so the client shows an error: nothing else was sent. The
// report carries the applied items' answers when the operation has any.
const runBatch = Effect.fn('runBatch')(function* (
  target: Operation,
  items: ReadonlyArray<unknown>,
  send: Send,
) {
  const started = yield* Clock.currentTimeMillis;
  const answers: Array<unknown> = [];
  const answered = (report: BatchReport): BatchReport =>
    target.success === undefined ? report : { ...report, results: answers };
  for (const [index, item] of items.entries()) {
    const elapsed = (yield* Clock.currentTimeMillis) - started;
    if (index > 0 && elapsed >= START_DEADLINE_SECONDS * MILLIS_PER_SECOND) {
      const left = items.length - index;
      return answered({
        applied: index,
        message:
          `${appliedPart(index)}, then the batch stopped after ${START_DEADLINE_SECONDS} s to ` +
          `stay within the tool call's time: send the remaining ${plural(left)}, from ` +
          `${nth(index)}, in a new call.`,
        not_sent: left,
      });
    }
    const exit = yield* Effect.exit(
      send(item, index).pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(BUDGET_SECONDS * MILLIS_PER_SECOND - elapsed),
          orElse: () => Effect.fail(cutShort()),
        }),
      ),
    );
    if (Exit.isSuccess(exit)) {
      answers.push(said(exit.value));
    } else {
      const failure = failureOf(exit.cause);
      if (failure === undefined) {
        return yield* Effect.failCause(exit.cause);
      }
      if (index === 0) {
        const error = Cause.findError(exit.cause);
        return yield* Result.isSuccess(error)
          ? Effect.fail(stoppedAtFirst(error.success, items.length))
          : Effect.failCause(exit.cause);
      }
      const left = items.length - index - 1;
      const what =
        failure.outcome === 'unknown'
          ? `${nth(index)} may or may not have been applied: read it back before sending it again`
          : `${nth(index)} failed and changed nothing: fix it and send it again with the rest`;
      return answered({
        applied: index,
        failed: { error: failure.error, index, outcome: failure.outcome },
        message:
          `${appliedPart(index)}. ${what}; the ${plural(left)} after it were not sent. ` +
          'Nothing is rolled back.',
        not_sent: left,
      });
    }
  }
  return answered({
    applied: items.length,
    message: `All ${plural(items.length)} applied.`,
    not_sent: 0,
  });
});

// The batch tool says what the single one does, then how a batch behaves.
const describe = (target: Operation): string =>
  `Applies ${target.name} to each item in order, one after another, up to ${MAX_ITEMS} in ` +
  `one call: for changes that differ per item (use ${target.name} for a single change). ` +
  'Changes tipee: first tell the user every change and for whom, and wait for one yes, ' +
  'unless they asked for these precise changes. It stops at the first failure: the items ' +
  'before it were applied, the failed one was not or may have been (its outcome says which; ' +
  'read it back when unknown), and the rest were not sent; nothing is rolled back. It also ' +
  `stops after ${START_DEADLINE_SECONDS} s and says which items to send again. Indices are ` +
  `0-based. Each item is one ${target.name} call: ${target.description}`;

const toolFor = (target: Operation) =>
  Tool.dynamic(`${target.name}_many`, {
    description: describe(target),
    failure: TipeeError,
    parameters: Schema.Struct({
      items: Schema.Array(target.parameters).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(MAX_ITEMS),
      ),
    }),
    success:
      target.success === undefined
        ? Report
        : Schema.Struct({
            ...Report.fields,
            results: Schema.Array(target.success).annotate({
              description:
                "Each applied item's answer, in order: results[i] is the answer to items[i], " +
                '{ done: true } when tipee answered without a body.',
            }),
          }),
  })
    .annotate(Tool.Title, `${titleOf(target.path)} many`)
    .annotate(Tool.Strict, true)
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, target.destructive)
    .annotate(Tool.Idempotent, false);

// How a batch ended: by a failed item (outcome known or not), at its
// deadline, or not at all.
const stoppedBy = (report: BatchReport): string | undefined => {
  if (report.failed !== undefined) {
    return `failure_${report.failed.outcome}`;
  }
  return report.not_sent === 0 ? undefined : 'deadline';
};

// What is recorded of a batch that ended: its counts, numbers only.
export const countsOf = (report: BatchReport): Properties => ({
  applied: report.applied,
  items: report.applied + (report.failed === undefined ? 0 : 1) + report.not_sent,
  not_sent: report.not_sent,
  stopped_by: stoppedBy(report),
});

/** The `*_many` tools: the operation each applies, its definition, and a call of it. */
export const batchTools = Arr.map(BATCHED, (name) => {
  const target = operation(name);
  return {
    operation: target,
    // Runs a call with decoded parameters, applying each item with `send`.
    run: (params: unknown, send: Send): Effect.Effect<BatchReport, TipeeError> =>
      runBatch(target, (params as { readonly items: ReadonlyArray<unknown> }).items, send),
    tool: toolFor(target),
  };
});
