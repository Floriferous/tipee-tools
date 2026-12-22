// What a failure may reveal outside this machine: its reason, the HTTP
// status, tipee's own constant (such as OVERLAPPING) and the names of the
// fields concerned, never what tipee answered or anyone wrote. Every event
// and every error report about a failure is built from here.

import type { TipeeError, TipeeErrorReason } from '@tipee-tools/core';
import { Array as Arr, Effect, Option, String as Str, pipe } from 'effect';
import { dual } from 'effect/Function';

import type { Properties, Sink } from './Telemetry.ts';
import type { UpdateFailed } from './Updates.ts';

export type Failure = TipeeError | UpdateFailed;

// Where a schema mismatch is: field paths such as [0]["id"], never the values
// found there.
const pathsIn = (details: string): ReadonlyArray<string> =>
  pipe(
    details,
    Str.match(/(?<=at )(?:\[[^\]\n]*\])+/gu),
    Option.getOrElse((): ReadonlyArray<string> => []),
    Arr.dedupe,
  );

interface Facts {
  readonly status?: number | undefined;
  readonly code?: string | undefined;
  readonly fields?: ReadonlyArray<string> | undefined;
}

const factsOf = (reason: TipeeErrorReason): Facts => {
  if (reason._tag === 'Rejected') {
    return { code: reason.code, fields: reason.fields, status: reason.status };
  }
  if (reason._tag === 'UnexpectedShape') {
    return { fields: pathsIn(reason.details), status: reason.status };
  }
  if (reason._tag === 'InvalidRequest') {
    return { fields: pathsIn(reason.details) };
  }
  return reason._tag === 'UnexpectedStatus' ? { status: reason.status } : {};
};

// The tag a failure is filed under.
export const reasonOf = (failure: Failure): string =>
  failure._tag === 'TipeeError' ? failure.reason._tag : failure._tag;

// What a failed call's event says about its cause.
export const detailOf = (failure: Failure): Properties => {
  if (failure._tag !== 'TipeeError') {
    return {};
  }
  const { code, fields, status } = factsOf(failure.reason);
  return {
    error_code: code,
    // A mismatch's paths go to its error report, which groups on them.
    error_fields: failure.reason._tag === 'Rejected' ? fields : undefined,
    http_status: status,
  };
};

// The same in one line, for an error report: `Rejected (HTTP 422) at when`.
export const summaryOf = ({ reason }: TipeeError): string => {
  // Our own words, not tipee's.
  if (reason._tag === 'Internal') {
    return reason.message;
  }
  const { code, fields = [], status } = factsOf(reason);
  const said =
    status === undefined ? '' : ` (HTTP ${status}${code === undefined ? '' : `, ${code}`})`;
  return `${reason._tag}${said}${fields.length === 0 ? '' : ` at ${Arr.join(fields, ', ')}`}`;
};

// Failures that may mean a bug here or a change at tipee rather than a user's
// mistake, each worth an error-tracking issue of its own.
const REPORTED = new Set(['UnexpectedShape', 'UnexpectedStatus', 'InvalidRequest', 'Internal']);
// Refused as invalid: an agent's mistake, or a rule tipee added.
const INVALID_STATUSES = new Set([400, 422]);
const worthReporting = (failure: Failure): boolean =>
  failure._tag === 'TipeeError' &&
  (REPORTED.has(failure.reason._tag) ||
    (failure.reason._tag === 'Rejected' && INVALID_STATUSES.has(failure.reason.status)));

// Sends an error report for a failure that deserves one, and nothing otherwise.
export const report: {
  (failure: Failure, properties: Properties): (telemetry: Sink) => Effect.Effect<void>;
  (telemetry: Sink, failure: Failure, properties: Properties): Effect.Effect<void>;
} = dual(3, (telemetry: Sink, failure: Failure, properties: Properties): Effect.Effect<void> =>
  worthReporting(failure)
    ? telemetry.exception(failure, { handled: true, properties })
    : Effect.void,
);
