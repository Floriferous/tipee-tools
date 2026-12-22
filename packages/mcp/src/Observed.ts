// What each tool call records: one `tool_called` event with the tool, its
// duration and outcome, and for a failure its reason, the HTTP status,
// tipee's code and the names (never the values) of the fields concerned and
// of the parameters sent; a batch item also names its batch and position.

import {
  Array as Arr,
  Cause,
  Duration,
  Effect,
  Exit,
  Option,
  Order,
  Predicate,
  Record as Rec,
  Result,
  pipe,
} from 'effect';
import { McpSchema } from 'effect/ai';
import { dual } from 'effect/Function';

import { detailOf, reasonOf, report } from './Failure.ts';
import type { Failure } from './Failure.ts';
import type { Properties, Sink } from './Telemetry.ts';

export type Handler = (params: unknown) => Effect.Effect<unknown, Failure>;

// The parameter names a call was sent with, nested ones as paths
// (`options.allow_partial`), never their values: with the fields tipee
// names, they tell an agent's mistake from a rule tipee added.
const MAX_PARAMS = 30;
const paramsOf = (params: unknown, prefix = ''): ReadonlyArray<string> =>
  Predicate.isObject(params)
    ? pipe(
        Rec.toEntries(params),
        Arr.flatMap(([key, value]) => {
          const name = prefix === '' ? key : `${prefix}.${key}`;
          const nested = paramsOf(value, name);
          return Arr.isReadonlyArrayNonEmpty(nested) ? nested : [name];
        }),
        Arr.sortBy(Order.String),
        Arr.take(MAX_PARAMS),
      )
    : [];

// Which client is calling, for the record: Claude Desktop, Claude Code…
const caller: Effect.Effect<Properties> = Effect.map(
  Effect.serviceOption(McpSchema.McpServerClient),
  (client) =>
    Option.match(client, {
      onNone: () => ({}),
      onSome: ({ clientInfo, protocolVersion }) => ({
        mcp_client: clientInfo.name,
        mcp_client_version: clientInfo.version,
        mcp_protocol: protocolVersion,
      }),
    }),
);

/** Reports the session on its first tool call, and nothing on later ones. */
export type Announce = (who: Properties) => Effect.Effect<void>;

export interface Watcher {
  readonly telemetry: Sink;
  readonly announce: Announce;
}

/** The tool a call is recorded under, and what its event says besides. */
export interface Called<A> {
  readonly tool: string;
  /** For an item of a batch: the batch tool, and the item's position. */
  readonly item?: { readonly index: number; readonly via: string };
  /**
   * For a call made of calls recorded on their own (a batch): a failure's
   * details and error report are left to the one that failed.
   */
  readonly itemised?: boolean;
  /** What to record of a success. */
  readonly facts?: (value: A) => Properties;
}

type Run<A, E> = (params: unknown) => Effect.Effect<A, E>;

// Runs a handler and records one `tool_called` event: name, duration and
// outcome, plus the failure's reason tag. Parameters and answers stay out.
export const observed: {
  <A, E extends Failure>(called: Called<A>, run: Run<A, E>): (watcher: Watcher) => Run<A, E>;
  <A, E extends Failure>(watcher: Watcher, called: Called<A>, run: Run<A, E>): Run<A, E>;
} = dual(
  3,
  <A, E extends Failure>(
    { announce, telemetry }: Watcher,
    { facts, item, itemised = false, tool }: Called<A>,
    run: Run<A, E>,
  ): Run<A, E> =>
    Effect.fn('observed')(function* (params: unknown) {
      const who = yield* caller;
      yield* announce(who);
      const [duration, exit] = yield* Effect.timed(Effect.exit(run(params)));
      const common = {
        ...who,
        duration_ms: Math.round(Duration.toMillis(duration)),
        tool,
        ...item,
      };
      if (Exit.isSuccess(exit)) {
        yield* telemetry.capture('tool_called', {
          ...common,
          ...facts?.(exit.value),
          outcome: 'ok',
        });
        return exit.value;
      }
      const failure = Cause.findError(exit.cause);
      if (Result.isSuccess(failure) && itemised) {
        yield* telemetry.capture('tool_called', {
          ...common,
          outcome: 'failed',
          reason: reasonOf(failure.success),
        });
      } else if (Result.isSuccess(failure)) {
        const sent = paramsOf(params);
        yield* telemetry.capture('tool_called', {
          ...common,
          ...detailOf(failure.success),
          outcome: 'failed',
          params_sent: sent,
          reason: reasonOf(failure.success),
        });
        yield* report(telemetry, failure.success, { params_sent: sent, tool });
      } else if (Cause.hasInterruptsOnly(exit.cause)) {
        // Cancelled by the client, or cut short by its batch's time: no crash.
        yield* telemetry.capture('tool_called', { ...common, outcome: 'interrupted' });
      } else {
        yield* telemetry.capture('tool_called', { ...common, outcome: 'crashed' });
        if (!itemised) {
          yield* telemetry.exception(Cause.squash(exit.cause), {
            handled: false,
            properties: { tool },
          });
        }
      }
      return yield* Effect.failCause(exit.cause);
    }),
);
