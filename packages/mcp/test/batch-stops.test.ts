// How a batch stops when an item crashes, hangs or is interrupted, on the
// test clock and through the tool itself: what it reports, and that a call
// never runs past the batch's time.

import { describe, expect, it } from '@effect/vitest';
import { settled } from '@tipee-tools/core/testing';
import { Clock, Effect, Exit, Layer, Ref } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';

import type { BatchReport } from '../src/index.ts';
import { call, wired } from './toolkit.ts';

const HTTP_NO_CONTENT = 204;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;

const items = (count: number): Array<{ id: string }> =>
  Array.from({ length: count }, (_, index) => ({ id: String(index) }));

// Applies `count` schedule updates over a network that answers its nth
// request (from 0) with `answer(n)`.
const batchOf = (count: number, answer: (request: number) => Effect.Effect<number>) =>
  Effect.gen(function* () {
    const requests = yield* Ref.make(0);
    const network = HttpClient.make((request) =>
      Ref.getAndUpdate(requests, (sent) => sent + 1).pipe(
        Effect.flatMap(answer),
        Effect.map((status) =>
          HttpClientResponse.fromWeb(request, new Response(undefined, { status })),
        ),
      ),
    );
    const services = yield* Layer.build(wired({ http: network }));
    return yield* settled(
      Effect.map(
        call('schedules_update_many', { items: items(count) }),
        (report) => report as BatchReport,
      ).pipe(Effect.provideContext(services)),
    );
  });

const applied = Effect.succeed(HTTP_NO_CONTENT);
const boom = Effect.die(new Error('boom'));

describe('a batch', () => {
  it.effect('reports a crash partway as an unknown outcome, keeping what was applied', () =>
    Effect.gen(function* () {
      const report = yield* batchOf(4, (request) => (request === 2 ? boom : applied));

      expect(report).toMatchObject({
        applied: 2,
        failed: { index: 2, outcome: 'unknown' },
        not_sent: 1,
      });
      expect(report.failed?.error).toBe('it failed unexpectedly: boom');
    }),
  );

  it.effect('lets a crash on the first item through', () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(batchOf(3, () => boom));

      expect(Exit.hasDies(exit)).toBe(true);
    }),
  );

  it.effect('lets an interruption through instead of reporting it as a failure', () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        batchOf(3, (request) => (request === 1 ? Effect.interrupt : applied)),
      );

      expect(Exit.hasInterrupts(exit)).toBe(true);
    }),
  );

  it.effect('stops starting items after 30 s and says which to send again', () =>
    Effect.gen(function* () {
      const report = yield* batchOf(5, () => Effect.delay(applied, '15 seconds'));

      expect(report.applied).toBe(2);
      expect(report.not_sent).toBe(3);
      expect(report.failed).toBeUndefined();
      expect(report.message).toBe(
        '2 items applied (items[0] to items[1]), then the batch stopped after 30 s to stay ' +
          "within the tool call's time: send the remaining 3 items, from items[2] (the 3rd), in " +
          'a new call.',
      );
    }),
  );

  it.effect("cuts an item short when the batch's time runs out, as an unknown outcome", () =>
    Effect.gen(function* () {
      // The first item takes 19 s; the second starts in time, but tipee's
      // slow maintenance answers are replayed past the 50 s budget.
      const report = yield* batchOf(3, (request) =>
        Effect.delay(request === 0 ? applied : Effect.succeed(HTTP_UNAVAILABLE), '19 seconds'),
      );
      const ended = yield* Clock.currentTimeMillis;

      expect(ended).toBeGreaterThanOrEqual(50_000);
      expect(ended).toBeLessThan(53_000);
      expect(report).toMatchObject({
        applied: 1,
        failed: { index: 1, outcome: 'unknown' },
        not_sent: 1,
      });
      expect(report.failed?.error).toMatch(/no answer before the batch's 50 s ran out/u);
      expect(report.failed?.error).toMatch(/read it back/u);
    }),
  );

  it.effect('names positions the way people say them', () =>
    Effect.gen(function* () {
      const failingAt = (count: number, at: number) =>
        batchOf(count, (request) => (request === at ? Effect.succeed(HTTP_CONFLICT) : applied));
      const at10 = yield* failingAt(12, 10);
      const at21 = yield* failingAt(23, 21);
      const at12 = yield* failingAt(14, 12);

      expect(at10.message).toContain('items[10] (the 11th) failed and changed nothing');
      expect(at21.message).toContain('items[21] (the 22nd)');
      expect(at12.message).toContain('items[12] (the 13th)');
      expect(at10.message).toContain('10 items applied (items[0] to items[9])');
    }),
  );
});
