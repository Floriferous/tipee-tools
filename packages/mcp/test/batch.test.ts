// The `*_many` tools against the fake tipee: items checked before anything
// is sent, sent one after another in order, the batch stopped at the first
// failure or at its deadline, and a report that says exactly what happened.

import { describe, expect, it, layer } from '@effect/vitest';
import { BASE, server, settled } from '@tipee-tools/core/testing';
import { Array as Arr, Context, Effect, Record as Rec, Schema, String as Str } from 'effect';
import { Tool } from 'effect/ai';
import { HttpResponse, http } from 'msw/http';

import { TipeeToolkit, batchTools } from '../src/index.ts';
import type { BatchReport } from '../src/index.ts';
import { call, wired } from './toolkit.ts';
import { bodyOf, resolver } from './wire.ts';

const UPDATE_URL = `${BASE}/api/schedule/schedules.update`;
const MAX_ITEMS = 50;
const HTTP_NO_CONTENT = 204;
const HTTP_CREATED = 201;
const HTTP_CONFLICT = 409;
const HTTP_LOOP_DETECTED = 508;

// The id of the item a request carries.
const idOf = bodyOf(Schema.Struct({ id: Schema.String }));

const ids = (count: number): Array<{ id: string }> =>
  Array.from({ length: count }, (_, index) => ({ id: String(index + 1) }));

// Answers schedules.update with `answer(id, attempt)` and records the ids sent, in order.
const scheduleUpdates = (
  answer: (id: string, attempt: number) => Response = () =>
    new HttpResponse(undefined, { status: HTTP_NO_CONTENT }),
): Array<string> => {
  const sent: Array<string> = [];
  server.use(
    http.post(
      UPDATE_URL,
      resolver(({ request }) =>
        Effect.map(idOf(request), ({ id }) => {
          sent.push(id);
          return answer(id, Arr.filter(sent, (one) => one === id).length);
        }),
      ),
    ),
  );
  return sent;
};

const conflict = (): Response =>
  HttpResponse.json(
    { description: 'Some schedules are locked.', warning_type: 'locked_schedules' },
    { status: HTTP_CONFLICT },
  );

describe('batch tools', () => {
  it('exist for the batched operations only, all of them writes', () => {
    const names = Arr.map(Rec.values(TipeeToolkit.tools), (tool) => tool.name);

    expect(Arr.filter(names, Str.endsWith('_many'))).toEqual(
      Arr.map(batchTools, ({ operation }) => `${operation.name}_many`),
    );
    expect(Arr.every(batchTools, ({ operation }) => !operation.readOnly)).toBe(true);
  });

  it('carry the annotations of their operation, and ask for one yes', () => {
    for (const { operation, tool } of batchTools) {
      expect(Tool.getStrictMode(tool)).toBe(true);
      expect(Context.get(tool.annotations, Tool.Readonly)).toBe(false);
      expect(Context.get(tool.annotations, Tool.Destructive)).toBe(operation.destructive);
      expect(Context.get(tool.annotations, Tool.Idempotent)).toBe(false);
      expect(Tool.getDescription(tool)).toContain('wait for one yes');
      expect(Tool.getDescription(tool)).toContain('nothing is rolled back');
    }
  });
});

layer(wired())('schedules_update_many', (it) => {
  it.effect('applies every item, one after another, in order', () =>
    Effect.gen(function* () {
      const sent = scheduleUpdates();
      const report = (yield* call('schedules_update_many', { items: ids(3) })) as BatchReport;

      expect(sent).toEqual(['1', '2', '3']);
      expect(report).toEqual({ applied: 3, message: 'All 3 items applied.', not_sent: 0 });
    }),
  );

  it.effect('refuses an invalid item before sending anything', () =>
    Effect.gen(function* () {
      const sent = scheduleUpdates();
      const error = yield* Effect.flip(
        call('schedules_update_many', { items: [{ id: '1' }, { colour: 'red', id: '2' }] }),
      );

      expect(sent).toEqual([]);
      expect(String(error)).toContain('["items"][1]["colour"]');
    }),
  );

  it.effect(`refuses an empty batch and one of more than ${MAX_ITEMS} items`, () =>
    Effect.gen(function* () {
      const sent = scheduleUpdates();
      yield* Effect.flip(call('schedules_update_many', { items: [] }));
      yield* Effect.flip(call('schedules_update_many', { items: ids(MAX_ITEMS + 1) }));
      const report = (yield* call('schedules_update_many', {
        items: ids(MAX_ITEMS),
      })) as BatchReport;

      expect(report.applied).toBe(MAX_ITEMS);
      expect(sent).toHaveLength(MAX_ITEMS);
    }),
  );

  it.effect('stops at the first failure and reports what was and was not sent', () =>
    Effect.gen(function* () {
      const sent = scheduleUpdates((id) =>
        id === '2' ? conflict() : new HttpResponse(undefined, { status: HTTP_NO_CONTENT }),
      );
      const report = (yield* call('schedules_update_many', { items: ids(4) })) as BatchReport;

      expect(sent).toEqual(['1', '2']);
      expect(report).toMatchObject({
        applied: 1,
        failed: { index: 1, outcome: 'not_applied' },
        not_sent: 2,
      });
      expect(report.failed?.error).toMatch(/HTTP 409, locked_schedules/u);
      expect(report.message).toBe(
        '1 item applied (items[0]). items[1] (the 2nd) failed and changed nothing: fix it and ' +
          'send it again with the rest; the 2 items after it were not sent. Nothing is rolled back.',
      );
    }),
  );

  it.effect("fails with the first item's error when nothing was applied", () =>
    Effect.gen(function* () {
      const sent = scheduleUpdates(conflict);
      const error = yield* Effect.flip(call('schedules_update_many', { items: ids(3) }));

      expect(sent).toEqual(['1']);
      expect(String(error)).toMatch(/HTTP 409, locked_schedules/u);
      expect(String(error)).toMatch(/stopped at its first item: the other 2 items were not sent/u);
    }),
  );

  it.effect('replays an item tipee interrupted for a concurrent change, and goes on', () =>
    Effect.gen(function* () {
      const sent = scheduleUpdates((id, attempt) =>
        id === '2' && attempt === 1
          ? HttpResponse.json({ message: 'Loop detected' }, { status: HTTP_LOOP_DETECTED })
          : new HttpResponse(undefined, { status: HTTP_NO_CONTENT }),
      );
      const report = (yield* settled(
        call('schedules_update_many', { items: ids(3) }),
      )) as BatchReport;

      expect(sent).toEqual(['1', '2', '2', '3']);
      expect(report.applied).toBe(3);
    }),
  );

  it.effect('stops at a write whose outcome is unknown, and never sends it twice', () =>
    Effect.gen(function* () {
      const sent = scheduleUpdates((id) =>
        id === '2'
          ? HttpResponse.error()
          : new HttpResponse(undefined, { status: HTTP_NO_CONTENT }),
      );
      const report = (yield* call('schedules_update_many', { items: ids(3) })) as BatchReport;

      expect(sent).toEqual(['1', '2']);
      expect(report).toMatchObject({
        applied: 1,
        failed: { index: 1, outcome: 'unknown' },
        not_sent: 1,
      });
      expect(report.failed?.error).toMatch(/may have applied it/u);
      expect(report.message).toMatch(
        /items\[1\] \(the 2nd\) may or may not have been applied: read it back/u,
      );
      expect(report.message).not.toMatch(/send it again with the rest/u);
    }),
  );

  it.effect('counts an item tipee applied with an undeclared 200 as applied', () =>
    Effect.gen(function* () {
      const sent = scheduleUpdates((id) =>
        id === '2'
          ? HttpResponse.json({ warnings: [] })
          : new HttpResponse(undefined, { status: HTTP_NO_CONTENT }),
      );
      const report = (yield* call('schedules_update_many', { items: ids(3) })) as BatchReport;

      expect(sent).toEqual(['1', '2', '3']);
      expect(report).toEqual({ applied: 3, message: 'All 3 items applied.', not_sent: 0 });
    }),
  );

  it.effect('fails when the first write is lost, saying it may have been applied', () =>
    Effect.gen(function* () {
      const sent = scheduleUpdates(() => HttpResponse.error());
      const error = yield* Effect.flip(call('schedules_update_many', { items: ids(3) }));

      expect(sent).toEqual(['1']);
      expect(String(error)).toMatch(/may have applied it/u);
      expect(String(error)).toMatch(/stopped at its first item: the other 2 items were not sent/u);
    }),
  );
});

// The count stands in for a per-item answer.
const absenceUpdates = http.post(
  `${BASE}/api/schedule/absences.update`,
  resolver(({ request }) =>
    Effect.map(idOf(request), ({ id }) =>
      HttpResponse.json({ failed: [], failed_count: 0, updated: [], updated_count: Number(id) }),
    ),
  ),
);

layer(wired())('absences_update_many', (it) => {
  it.effect("returns each applied item's answer, in order", () =>
    Effect.gen(function* () {
      server.use(absenceUpdates);
      const item = (id: string) => ({ id, options: { group_action: 'single' }, percentage: 50 });
      const report = (yield* call('absences_update_many', {
        items: [item('7'), item('8')],
      })) as BatchReport;

      expect(report.applied).toBe(2);
      expect(report.results).toEqual([
        { failed: [], failed_count: 0, updated: [], updated_count: 7 },
        { failed: [], failed_count: 0, updated: [], updated_count: 8 },
      ]);
    }),
  );
});

// The two operations that create (201, with the new id) or update (204).
const timechecks = (verb: string, answer: (id: string) => Response) => {
  const sent: Array<string> = [];
  server.use(
    http.post(
      `${BASE}/api/timeclock/timechecks.${verb}`,
      resolver(({ request }) =>
        Effect.map(idOf(request), ({ id }) => {
          sent.push(id);
          return answer(id);
        }),
      ),
    ),
  );
  return sent;
};

layer(wired())('timechecks_*_many', (it) => {
  for (const verb of ['propose', 'validate'] as const) {
    it.effect(`${verb}: says done for an item tipee answered without a body`, () =>
      Effect.gen(function* () {
        const sent = timechecks(verb, (id) =>
          id === '1'
            ? new HttpResponse(undefined, { status: HTTP_NO_CONTENT })
            : HttpResponse.json({ id: '9' }, { status: HTTP_CREATED }),
        );
        const report = (yield* call(`timechecks_${verb}_many`, { items: ids(2) })) as BatchReport;

        expect(sent).toEqual(['1', '2']);
        expect(report).toEqual({
          applied: 2,
          message: 'All 2 items applied.',
          not_sent: 0,
          results: [{ done: true }, { id: '9' }],
        });
      }),
    );
  }

  it.effect('never asks to send again a write tipee accepted in a shape it cannot read', () =>
    Effect.gen(function* () {
      const sent = timechecks('propose', (id) =>
        HttpResponse.json({ id: id === '2' ? ['odd'] : '9' }, { status: HTTP_CREATED }),
      );
      const report = (yield* call('timechecks_propose_many', { items: ids(3) })) as BatchReport;

      expect(sent).toEqual(['1', '2']);
      expect(report).toMatchObject({
        applied: 1,
        failed: { index: 1, outcome: 'unknown' },
        not_sent: 1,
      });
      expect(report.failed?.error).toMatch(/may have applied it: read it back/u);
      expect(report.message).toMatch(/may or may not have been applied: read it back/u);
      expect(report.message).not.toMatch(/changed nothing/u);
    }),
  );
});
