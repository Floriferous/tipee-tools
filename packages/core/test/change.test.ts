// What a refresh of tipee's document finds and the release it calls for: the
// summary and `--bump` read the same decision.

import { describe as suite, expect, it } from '@effect/vitest';
import { Effect, Option, Record as Rec } from 'effect';

import { bumped, compare, describe } from '../scripts/change.ts';
import type { Document, Schema } from '../scripts/spec.ts';

const documentOf = (
  routes: ReadonlyArray<string>,
  schemas: Record<string, Schema> = {},
  version = '26.06.25',
): Document => ({
  components: { schemas },
  info: { version },
  paths: Rec.fromIterableWith(routes, (route) => [`/api/schedule/${route}`, { post: {} }]),
});

const before = documentOf(['schedules.list', 'schedules.update'], {
  Gone: { type: 'object' },
  Kept: { type: 'object' },
  Moved: { type: 'object' },
});

suite('a change of the document', () => {
  it.effect('is none between equal documents', () =>
    Effect.gen(function* () {
      const change = yield* compare(before, before);

      expect(change).toMatchObject({ changed: false, level: 'patch', moved: false });
    }),
  );

  it.effect('calls for a patch when only schemas changed, and names them', () =>
    Effect.gen(function* () {
      const after = documentOf(['schedules.list', 'schedules.update'], {
        Kept: { type: 'object' },
        Moved: { type: 'string' },
        New: { type: 'object' },
      });
      const change = yield* compare(before, after);

      expect(change).toMatchObject({
        changed: true,
        level: 'patch',
        schemas: { added: ['New'], changed: ['Moved'], removed: ['Gone'] },
      });
    }),
  );

  it.effect('calls for a minor when an operation was added', () =>
    Effect.gen(function* () {
      const change = yield* compare(
        before,
        documentOf(['schedules.list', 'schedules.update', 'schedules.copy']),
      );

      expect(change.level).toBe('minor');
      expect(change.operations).toEqual({ added: ['schedules_copy'], removed: [] });
    }),
  );

  it.effect('calls for a major when an operation was renamed, additions notwithstanding', () =>
    Effect.gen(function* () {
      const change = yield* compare(before, documentOf(['schedules.list', 'schedules.edit']));
      const { body } = describe(change, Option.none());

      expect(change.level).toBe('major');
      expect(body).toContain('- Added: `schedules_edit`\n- Removed: `schedules_update`');
      expect(body).toContain('[!WARNING]');
      expect(body).toContain('at least a major version');
    }),
  );

  it.effect('takes no notice of a route left out of the tools', () =>
    Effect.gen(function* () {
      const change = yield* compare(
        before,
        documentOf(['schedules.list', 'schedules.update', 'schedule-templates.delete']),
      );

      expect(change).toMatchObject({ changed: true, level: 'patch' });
    }),
  );

  it.effect('gets a branch of its own when tipee released a version', () =>
    Effect.gen(function* () {
      const after = documentOf(['schedules.list', 'schedules.update'], {}, '27.01.15');
      const release = yield* compare(before, after);
      const edit = yield* compare(before, before);
      const moved = describe(release, Option.some('1.3.0 → 1.3.1'));
      const refreshed = describe(edit, Option.none());

      expect(moved).toMatchObject({
        branch: 'spec-move-27.01.15',
        title: 'Move to tipee API 27.01.15',
      });
      expect(moved.body).toContain('### Version\n\n1.3.0 → 1.3.1');
      expect(refreshed.branch).toBe('spec-refresh');
    }),
  );

  it('moves the version by its level', () => {
    expect(bumped('1.3.4', 'patch')).toBe('1.3.5');
    expect(bumped('1.3.4', 'minor')).toBe('1.4.0');
    expect(bumped('1.3.4', 'major')).toBe('2.0.0');
  });
});
