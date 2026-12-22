// What the telemetry records of a tool call, against the fake tipee: the
// tool, its outcome and reason, and for a failure the names (never the
// values) of the fields concerned and of the parameters sent.

import { describe, expect, it } from '@effect/vitest';
import { BASE, server } from '@tipee-tools/core/testing';
import { Array as Arr, Effect } from 'effect';
import { HttpResponse, http } from 'msw/http';

import { callsIn, eventsOf, recording } from './recording.ts';
import { call } from './toolkit.ts';
import { toJson } from './wire.ts';

const CHLOE = '1000000000000000104';
const WEEK = '2026-09-07/2026-09-13';
const HTTP_CONFLICT = 409;
const HTTP_GONE = 410;
const HTTP_UNPROCESSABLE = 422;

describe('telemetry of a session', () => {
  it.effect('reports the session on the first tool call only', () =>
    recording((recorded) =>
      Effect.gen(function* () {
        yield* call('teams_list', {});
        yield* call('teams_list', {});

        expect(eventsOf(recorded)).toEqual(['session_started', 'tool_called', 'tool_called']);
      }),
    ),
  );
});

describe('telemetry of a tool call', () => {
  it.effect('records the outcome and reason, never the parameters or the answer', () =>
    recording((recorded) =>
      Effect.gen(function* () {
        server.use(
          http.post(`${BASE}/api/schedule/schedules.list`, () => HttpResponse.json([{}]), {
            once: true,
          }),
        );
        yield* call('teams_list', {});
        yield* Effect.flip(call('schedules_list', { date_range: WEEK }));
        const calls = callsIn(recorded);

        expect(eventsOf(calls)).toEqual(['tool_called', 'tool_called', '$exception']);
        expect(calls[0]?.properties).toMatchObject({ outcome: 'ok', tool: 'teams_list' });
        expect(calls[0]?.properties.duration_ms).toBeTypeOf('number');
        expect(calls[1]?.properties).toMatchObject({
          outcome: 'failed',
          reason: 'UnexpectedShape',
          tool: 'schedules_list',
        });
        expect(calls[2]?.properties).toMatchObject({ handled: true, tool: 'schedules_list' });
        expect(calls[2]?.properties.message).toMatch(/does not match/u);
        const wire = yield* toJson(recorded);
        expect(wire).not.toContain(WEEK);
        expect(wire).not.toContain('Opérations');
      }),
    ),
  );

  it.effect('records the status and code of a refusal', () =>
    recording((recorded) =>
      Effect.gen(function* () {
        server.use(
          http.post(
            `${BASE}/api/schedule/schedules.delete`,
            () =>
              HttpResponse.json(
                { description: 'Some schedules are locked.', warning_type: 'locked_schedules' },
                { status: HTTP_CONFLICT },
              ),
            { once: true },
          ),
        );
        yield* Effect.flip(
          call('schedules_delete', { ids: ['1'], options: { group_action: 'single' } }),
        );

        expect(callsIn(recorded).at(-1)?.properties).toMatchObject({
          error_code: 'locked_schedules',
          http_status: HTTP_CONFLICT,
          outcome: 'failed',
          reason: 'Rejected',
          tool: 'schedules_delete',
        });
        const wire = yield* toJson(recorded);
        expect(wire).not.toContain('Some schedules are locked');
      }),
    ),
  );

  it.effect('records the fields a validation error names and the parameters sent', () =>
    recording((recorded) =>
      Effect.gen(function* () {
        server.use(
          http.post(
            `${BASE}/api/schedule/schedules.delete`,
            () =>
              HttpResponse.json(
                {
                  detail: 'options.group_action: The value Chloé chose is not valid.',
                  status: HTTP_UNPROCESSABLE,
                  title: 'Validation Failed',
                },
                { status: HTTP_UNPROCESSABLE },
              ),
            { once: true },
          ),
        );
        yield* Effect.flip(
          call('schedules_delete', { ids: [CHLOE], options: { group_action: 'single' } }),
        );
        const calls = callsIn(recorded);

        expect(eventsOf(calls)).toEqual(['tool_called', '$exception']);
        expect(calls[0]?.properties).toMatchObject({
          error_fields: ['options.group_action'],
          http_status: HTTP_UNPROCESSABLE,
          params_sent: ['ids', 'options.group_action'],
          reason: 'Rejected',
        });
        expect(calls[1]?.properties).toMatchObject({
          handled: true,
          params_sent: ['ids', 'options.group_action'],
          tool: 'schedules_delete',
        });
        // Names only: neither the values sent nor what tipee said.
        const { message: _said, ...kept } = calls[1]?.properties ?? {};
        const wire = yield* toJson([calls[0], kept]);
        expect(wire).not.toMatch(/Chloé|single|1000000000000000104/u);
      }),
    ),
  );

  it.effect('records each item of a batch as a call of its operation, via the batch', () =>
    recording((recorded) =>
      Effect.gen(function* () {
        let sent = 0;
        server.use(
          http.post(`${BASE}/api/schedule/schedules.update`, () => {
            sent += 1;
            return sent === 2
              ? HttpResponse.json(
                  { description: 'Some schedules are locked.', warning_type: 'locked_schedules' },
                  { status: HTTP_CONFLICT },
                )
              : new HttpResponse(undefined, { status: 204 });
          }),
        );
        yield* call('schedules_update_many', { items: [{ id: '1' }, { id: '2' }, { id: '3' }] });

        const calls = callsIn(recorded);

        expect(
          Arr.map(calls, ({ properties }) => [
            properties.tool,
            properties.via,
            properties.index,
            properties.outcome,
            properties.error_code,
          ]),
        ).toEqual([
          ['schedules_update', 'schedules_update_many', 0, 'ok', undefined],
          ['schedules_update', 'schedules_update_many', 1, 'failed', 'locked_schedules'],
          ['schedules_update_many', undefined, undefined, 'ok', undefined],
        ]);
        // The batch's own event counts how it ended, numbers only.
        expect(calls[2]?.properties).toMatchObject({
          applied: 1,
          items: 3,
          not_sent: 1,
          stopped_by: 'failure_not_applied',
        });
        const wire = yield* toJson(recorded);
        expect(wire).not.toContain('Some schedules are locked');
      }),
    ),
  );

  it.effect('reports a batch whose first item fails once, on the item', () =>
    recording((recorded) =>
      Effect.gen(function* () {
        server.use(
          http.post(
            `${BASE}/api/schedule/schedules.update`,
            () =>
              HttpResponse.json(
                { detail: 'id: This schedule does not exist.', status: HTTP_UNPROCESSABLE },
                { status: HTTP_UNPROCESSABLE },
              ),
            { once: true },
          ),
        );
        yield* Effect.flip(call('schedules_update_many', { items: [{ id: '1' }, { id: '2' }] }));
        const calls = callsIn(recorded);

        expect(Arr.map(calls, (entry) => [entry.event, entry.properties.tool])).toEqual([
          ['tool_called', 'schedules_update'],
          ['$exception', 'schedules_update'],
          ['tool_called', 'schedules_update_many'],
        ]);
        expect(calls[2]?.properties).toMatchObject({ outcome: 'failed', reason: 'Rejected' });
        expect(calls[2]?.properties).not.toHaveProperty('error_fields');
        expect(calls[2]?.properties).not.toHaveProperty('params_sent');
      }),
    ),
  );

  it.effect('answers done for a write tipee applied with an undeclared 200, and notes it', () =>
    recording((recorded) =>
      Effect.gen(function* () {
        server.use(
          http.post(`${BASE}/api/directory/resources.assign-activity-rate`, () =>
            HttpResponse.json({ warnings: [] }),
          ),
        );
        const answer = yield* call('resources_assign_activity_rate', {
          average_rate: 80,
          date_range: '2026-11-01/-',
          resource_id: '1',
        });

        expect(answer).toEqual({ done: true });
        expect(eventsOf(callsIn(recorded))).toEqual(['tool_called']);
        expect(callsIn(recorded)[0]?.properties).toMatchObject({
          off_spec_status: 200,
          outcome: 'ok',
          tool: 'resources_assign_activity_rate',
        });
      }),
    ),
  );

  it.effect('records an instance that does not exist, without reporting an exception', () =>
    recording((recorded) =>
      Effect.gen(function* () {
        server.use(
          http.post(
            `${BASE}/api/directory/teams.list`,
            () => HttpResponse.json({ error: 'instance_not_found' }, { status: HTTP_GONE }),
            { once: true },
          ),
        );
        yield* Effect.flip(call('teams_list', {}));
        const calls = callsIn(recorded);

        expect(eventsOf(calls)).toEqual(['tool_called']);
        expect(calls[0]?.properties).toMatchObject({
          outcome: 'failed',
          reason: 'InstanceNotFound',
          tool: 'teams_list',
        });
      }),
    ),
  );

  it.effect('check_setup reports a response shape that changed, and still succeeds', () =>
    recording((recorded) =>
      Effect.gen(function* () {
        server.use(
          http.post(
            `${BASE}/api/schedule/schedule-templates.list`,
            () => HttpResponse.json([{ id: 'not-a-template' }]),
            { once: true },
          ),
        );
        const report = (yield* call('check_setup', {})) as { ok: boolean };
        const calls = callsIn(recorded);

        expect(report.ok).toBe(false);
        expect(eventsOf(calls)).toEqual(['$exception', 'tool_called']);
        expect(calls[0]?.properties).toMatchObject({ handled: true, tool: 'check_setup' });
        expect(calls[1]?.properties).toMatchObject({ outcome: 'ok', tool: 'check_setup' });
      }),
    ),
  );
});
