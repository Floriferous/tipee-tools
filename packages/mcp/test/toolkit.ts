// Shared by the tool tests: the toolkit wired to the fake tipee, and a call
// that runs a tool the way the MCP server does (decode parameters, strictly
// for a strict tool, run the handler, encode the result).

import { TipeeClient } from '@tipee-tools/core';
import { API_KEY } from '@tipee-tools/core/testing';
import { Effect, Layer, Option, Redacted, Schema, Stream } from 'effect';
import { Tool } from 'effect/ai';
import type { AiError } from 'effect/ai';
import { FetchHttpClient, HttpClient } from 'effect/http';

import {
  SERVER_VERSION,
  Telemetry,
  TipeeToolkit,
  TipeeToolkitLayer,
  Updates,
} from '../src/index.ts';

type Toolkit = Layer.Success<typeof TipeeToolkitLayer>;
type Tools = (typeof TipeeToolkit)['tools'];

// What a tool call can fail with: a tool's own failure, or the AiError the
// toolkit raises when the parameters do not decode.
export type CallError = Tool.HandlerError<Tools[keyof Tools]> | AiError.AiError;

export interface Wiring {
  /** The API key the client sends; the fake tipee's own by default. */
  readonly apiKey?: string;
  /** What answers the requests: fetch, so the fake tipee, by default. */
  readonly http?: HttpClient.HttpClient;
  /** What the launch's release lookup finds: nothing by default. */
  readonly available?: Updates['Service']['available'];
  /** Where the telemetry goes: nowhere by default. */
  readonly telemetry?: Layer.Layer<Telemetry>;
}

// The toolkit's services over a tipee client, wired for tests.
export const wired = ({
  apiKey = API_KEY,
  available = Effect.succeedNone,
  http,
  telemetry = Telemetry.layerOff,
}: Wiring = {}): Layer.Layer<Toolkit | Telemetry | Updates> =>
  TipeeToolkitLayer.pipe(
    Layer.provide(TipeeClient.layer({ apiKey: Redacted.make(apiKey), instance: 'acme' })),
    Layer.provide(
      http === undefined ? FetchHttpClient.layer : Layer.succeed(HttpClient.HttpClient, http),
    ),
    Layer.provideMerge(telemetry),
    Layer.provideMerge(
      Layer.succeed(Updates, {
        available,
        current: SERVER_VERSION,
        install: Effect.succeed({ status: 'up_to_date' as const }),
      }),
    ),
  );

// Runs a tool as the server does and returns the JSON it would send back.
export const call = Effect.fn('call')(function* (name: keyof Tools, params: Schema.Json) {
  const toolkit = yield* TipeeToolkit;
  const tool = TipeeToolkit.tools[name];
  // The options McpServer decodes with.
  const options = {
    errors: 'all',
    onExcessProperty: tool !== undefined && Tool.getStrictMode(tool) === true ? 'error' : 'ignore',
  } as const;
  const handled: Effect.Effect<
    Stream.Stream<{ readonly encodedResult: unknown }, CallError>,
    AiError.AiError
  > = toolkit.handle(name, params, undefined, options);
  const last = yield* handled.pipe(Stream.unwrap, Stream.runLast);
  // The encoded result is JSON by construction: anything else is a defect.
  return yield* Schema.decodeUnknownEffect(Schema.Json)(Option.getOrThrow(last).encodedResult).pipe(
    Effect.orDie,
  );
});
