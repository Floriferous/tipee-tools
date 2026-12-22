// Shared by the telemetry tests: the toolkit over the fake tipee, with a
// telemetry that keeps what it is given.

import { Array as Arr, Effect, Layer } from 'effect';
import type { Scope } from 'effect';

import { Telemetry } from '../src/index.ts';
import { wired } from './toolkit.ts';

export interface Recorded {
  readonly event: string;
  readonly properties: Record<string, unknown>;
}

// Runs a test on a toolkit of its own, so its first call is the session's
// first, with the events recorded so far.
export const recording = <A, E, R>(
  test: (recorded: ReadonlyArray<Recorded>) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, Exclude<R, Layer.Success<ReturnType<typeof wired>>> | Scope.Scope> =>
  Effect.gen(function* () {
    const recorded: Array<Recorded> = [];
    const telemetry = Layer.succeed(Telemetry, {
      capture: (event, properties) =>
        Effect.sync(() => {
          recorded.push({ event, properties: { ...properties } });
        }),
      exception: (error, { handled, properties }) =>
        Effect.sync(() => {
          recorded.push({
            event: '$exception',
            properties: { ...properties, handled, message: String(error) },
          });
        }),
      flush: Effect.void,
    });
    const services = yield* Layer.build(wired({ telemetry }));
    return yield* Effect.provideContext(test(recorded), services);
  });

// The events about calls, without the session's.
export const callsIn = (recorded: ReadonlyArray<Recorded>): ReadonlyArray<Recorded> =>
  Arr.filter(recorded, (entry) => entry.event !== 'session_started');
// The events of these entries, in order.
export const eventsOf = (entries: ReadonlyArray<Recorded>): ReadonlyArray<string> =>
  Arr.map(entries, (entry) => entry.event);
