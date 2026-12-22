// Whether a write that failed may have been applied: decided once, for every
// way tipee, a gateway or the network can fail it, and told the same way by
// the error's outcome and by its next step.

import { expect, layer } from '@effect/vitest';
import { Effect, Layer } from 'effect';
import { HttpClient, HttpClientError, HttpClientResponse } from 'effect/http';

import { TipeeClient } from '../src/index.ts';
import type { Outcome } from '../src/index.ts';
import { NEW_SCHEDULE, call, credentials, failure, settled } from './answers.ts';

// A network that fails every request the way undici reports it.
const failing =
  (message: string, code: string): (() => Response | Error) =>
  () =>
    Object.assign(new Error(message), { code });
const answering =
  (status: number, body?: unknown): (() => Response | Error) =>
  () =>
    body === undefined
      ? new Response(undefined, { status })
      : Response.json(body, { headers: { 'content-type': 'application/json' }, status });

const PROPOSAL = { resource_id: '1' };

interface Case {
  readonly what: string;
  readonly answer: () => Response | Error;
  readonly outcome: Outcome;
  readonly reason: string;
  readonly write?: readonly [name: string, params: unknown];
}

const CASES: ReadonlyArray<Case> = [
  { answer: answering(400), outcome: 'not_applied', reason: 'Rejected', what: 'a 400' },
  { answer: answering(401), outcome: 'not_applied', reason: 'ApiKeyRejected', what: 'a 401' },
  { answer: answering(404), outcome: 'not_applied', reason: 'NotFound', what: 'a 404' },
  { answer: answering(422), outcome: 'not_applied', reason: 'Rejected', what: 'a 422' },
  { answer: answering(429), outcome: 'not_applied', reason: 'RateLimited', what: 'a 429' },
  { answer: answering(500), outcome: 'not_applied', reason: 'UnexpectedStatus', what: 'a 500' },
  { answer: answering(503), outcome: 'not_applied', reason: 'UnexpectedStatus', what: 'a 503' },
  { answer: answering(502), outcome: 'unknown', reason: 'UnexpectedStatus', what: 'a 502' },
  { answer: answering(504), outcome: 'unknown', reason: 'UnexpectedStatus', what: 'a 504' },
  {
    answer: failing('socket hang up', 'ECONNRESET'),
    outcome: 'unknown',
    reason: 'Unreachable',
    what: 'a broken connection',
  },
  {
    answer: failing('getaddrinfo ENOTFOUND acme.tipee.net', 'ENOTFOUND'),
    outcome: 'not_applied',
    reason: 'Unreachable',
    what: 'a failed name lookup',
  },
  {
    answer: failing('unable to verify the first certificate', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'),
    outcome: 'not_applied',
    reason: 'Unreachable',
    what: 'an untrusted certificate',
  },
  {
    answer: answering(201, { id: ['not an id'] }),
    outcome: 'unknown',
    reason: 'UnexpectedShape',
    what: 'a success in an unexpected shape',
    write: ['timechecks_propose', PROPOSAL],
  },
];

for (const { answer, outcome, reason, what, write } of CASES) {
  const network = HttpClient.make((request) => {
    const answered = answer();
    return answered instanceof Error
      ? Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ cause: answered, request }),
          }),
        )
      : Effect.succeed(HttpClientResponse.fromWeb(request, answered));
  });
  const client = TipeeClient.layer(credentials).pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, network)),
  );
  layer(client)('the outcome of a failed write', (it) => {
    it.effect(`is ${outcome} after ${what}`, () =>
      Effect.gen(function* () {
        const [name, params] = write ?? ['schedules_create', NEW_SCHEDULE];
        const error = yield* call(name, params).pipe(failure, settled);

        expect(error.reason._tag).toBe(reason);
        expect(error.outcome).toBe(outcome);
        // The text agrees: reading back is asked for when, and only when, it may have been applied.
        expect(/may have applied it: read it back/u.test(error.message)).toBe(
          outcome === 'unknown',
        );
      }),
    );
  });
}

const offline = TipeeClient.layer(credentials).pipe(
  Layer.provide(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              cause: new Error('getaddrinfo ENOTFOUND acme.tipee.net'),
              request,
            }),
          }),
        ),
      ),
    ),
  ),
);

layer(offline)('a failed name lookup', (it) => {
  it.effect('points at the network, not at the instance name', () =>
    Effect.gen(function* () {
      const error = yield* call('kinds_list', {}).pipe(failure, settled);

      expect(error.message).toMatch(/Nothing was sent to tipee\. Check the internet connection/u);
      expect(error.message).not.toMatch(/does not exist/u);
    }),
  );
});
