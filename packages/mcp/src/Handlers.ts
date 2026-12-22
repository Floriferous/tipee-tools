// Tool handlers: every operation tool forwards its decoded parameters to
// `invoke`, and a batch tool each of its items (Batch.ts);
// `check_setup` runs the probes in Check.ts. Each call is timed and its
// outcome recorded (Observed.ts); the telemetry never sees the parameters'
// values or the answer. Without a usable setting every tipee call fails with what
// to fix.

import { NotConfigured, TipeeClient, TipeeError, invoke, operations } from '@tipee-tools/core';
import type { Answer, ConfigurationMissing, Operation } from '@tipee-tools/core';
import { Effect, Layer, Option, Ref, Result } from 'effect';

import { batchTools, countsOf } from './Batch.ts';
import { check, probes } from './Check.ts';
import { observed } from './Observed.ts';
import type { Announce, Handler, Watcher } from './Observed.ts';
import { said } from './OperationTool.ts';
import { Telemetry } from './Telemetry.ts';
import type { Properties } from './Telemetry.ts';
import { TipeeToolkit } from './Tools.ts';
import { Updates } from './Updates.ts';
import type { Installed } from './Updates.ts';

// What the user hears after an update attempt.
const updated = (outcome: Installed): string => {
  if (outcome.status === 'opened') {
    return `Version ${outcome.version} is downloaded and Claude Desktop is asking you to confirm the update: click Update in its dialog. Your instance and key are kept.`;
  }
  if (outcome.status === 'downloaded') {
    return `Version ${outcome.version} is downloaded to ${outcome.path}: open that file and confirm the update in Claude Desktop.`;
  }
  if (outcome.status === 'instructions') {
    return (
      `Version ${outcome.version} is available. In a terminal run \`claude plugin update tipee@tipee-tools\` ` +
      '(Claude Code can run it for you), then /reload-plugins, or use /plugin → Installed → tipee → ' +
      `Update now. Release notes: ${outcome.url}`
    );
  }
  return 'tipee for Claude is already the latest version.';
};

const update = Effect.map(
  Effect.flatMap(Updates, (updates) => updates.install),
  (outcome) => ({ message: updated(outcome), outcome }),
);

type Handlers = Parameters<typeof TipeeToolkit.of>[0];
// A write tipee applied with a success status its document does not declare.
const driftOf = ({ undeclaredStatus }: Answer): Properties =>
  Option.match(undeclaredStatus, {
    onNone: () => ({}),
    onSome: (status) => ({ off_spec_status: status }),
  });

// The handlers, given the tipee client or why the settings give none.
const handlersFor = (connection: Result.Result<TipeeClient['Service'], ConfigurationMissing>) =>
  TipeeToolkit.toLayer(
    Effect.gen(function* () {
      const telemetry = yield* Telemetry;
      const updates = yield* Updates;
      if (Result.isFailure(connection)) {
        yield* Effect.logError(connection.failure.message);
        yield* telemetry.capture('server_failed', { reason: connection.failure._tag });
      }
      // Claude starts the server repeatedly and uses only some of those
      // launches, so a session begins at the first tool call, not at startup.
      const announced = yield* Ref.make(false);
      const announce: Announce = (who) =>
        Effect.flatMap(Ref.getAndSet(announced, true), (already) =>
          already ? Effect.void : telemetry.capture('session_started', who),
        );
      const watcher: Watcher = { announce, telemetry };
      const provided = <A, E>(
        effect: Effect.Effect<A, E, Telemetry | Updates>,
      ): Effect.Effect<A, E> =>
        effect.pipe(
          Effect.provideService(Telemetry, telemetry),
          Effect.provideService(Updates, updates),
        );
      // Without a client, nothing is sent and the failure names the setting.
      const connected = <A, E, R>(
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, E | TipeeError, Exclude<R, TipeeClient>> =>
        Result.isSuccess(connection)
          ? Effect.provideService(effect, TipeeClient, connection.success)
          : Effect.fail(
              TipeeError.make({
                reason: NotConfigured.make({ description: connection.failure.message }),
              }),
            );

      const handlers: Record<string, Handler> = {
        check_setup: observed(watcher, { tool: 'check_setup' }, (params) =>
          probes(params as { from?: string; to?: string }).pipe(connected, check, provided),
        ),
        update_plugin: observed(watcher, { tool: 'update_plugin' }, () => provided(update)),
      };
      const send = (target: Operation, item?: { readonly index: number; readonly via: string }) =>
        observed(
          watcher,
          { facts: driftOf, tool: target.name, ...(item === undefined ? {} : { item }) },
          (params) => invoke(target, params).pipe(connected, provided),
        );
      for (const target of operations) {
        const run = send(target);
        handlers[target.name] = (params) => Effect.map(run(params), said);
      }
      // Each item is recorded as a call of its own operation, via the batch.
      for (const { operation, run, tool } of batchTools) {
        handlers[tool.name] = observed(
          watcher,
          { facts: countsOf, itemised: true, tool: tool.name },
          (params) =>
            run(params, (item, index) => send(operation, { index, via: tool.name })(item)),
        );
      }
      return TipeeToolkit.of(handlers as unknown as Handlers);
    }),
  );

/** The handlers over the TipeeClient in context. */
export const TipeeToolkitLayer = Layer.unwrap(
  Effect.map(Effect.service(TipeeClient), (client) => handlersFor(Result.succeed(client))),
);

/**
 * The handlers over a client configured from the environment. A missing or
 * invalid setting does not stop the server: every tool that calls tipee,
 * check_setup first, then answers with what to fix, where the user sees it
 * rather than in a log.
 */
export const TipeeToolkitLayerConfig = TipeeToolkitLayer.pipe(
  Layer.provide(TipeeClient.layerConfig),
  Layer.catchTag('ConfigurationMissing', (missing) => handlersFor(Result.fail(missing))),
);
