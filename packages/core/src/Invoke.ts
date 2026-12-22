// Calling an operation: `invoke` sends any operation of the catalogue
// through the client and explains failures as TipeeError, each ending with
// the next step, with a link into the user's tipee when the fix is a right
// to tick.

import { Array as Arr, Effect, Option, Schema } from 'effect';
import { HttpClientError } from 'effect/http';

import { InvalidRequest, TipeeError } from './Errors.ts';
import type { TipeeErrorReason } from './Errors.ts';
import { operation } from './Operations.ts';
import type { Operation } from './Operations.ts';
import { SETTINGS, pages, rightFor } from './Rights.ts';
import { TipeeClient } from './TipeeClient.ts';
import type { TipeeApi } from './TipeeClient.ts';

// What any method of the client fails with: the union, over every operation,
// of the errors the derived client declares (transport and status failures,
// schema errors, TipeeClient's timeouts, and the 409 bodies tipee documents).
type ClientError = {
  readonly [Group in keyof TipeeApi]: {
    readonly [Name in keyof TipeeApi[Group]]: TipeeApi[Group][Name] extends (
      ...args: never
    ) => Effect.Effect<unknown, infer E, unknown>
      ? E
      : never;
  }[keyof TipeeApi[Group]];
}[keyof TipeeApi];

type Method = (request: { readonly payload: unknown }) => Effect.Effect<unknown, ClientError>;

/** What tipee answered to a call it applied. */
export interface Answer {
  /** The decoded body; none when tipee answered without one. */
  readonly body: Option.Option<unknown>;
  /**
   * The success status, when tipee's document does not declare it for this
   * operation (200 where it says 204, say): tipee drifted from its document.
   */
  readonly undeclaredStatus: Option.Option<number>;
}

const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;

// The success status of an answer the client refused only for its status.
const undeclaredSuccess = (error: unknown): number | undefined => {
  if (!HttpClientError.isHttpClientError(error)) {
    return undefined;
  }
  const { reason } = error;
  if (reason._tag !== 'DecodeError' || reason.description !== 'undeclared status code') {
    return undefined;
  }
  const { status } = reason.response;
  return status >= HTTP_OK_MIN && status <= HTTP_OK_MAX ? status : undefined;
};

// The call itself: decoded request in, tipee's answer out, TipeeError on failure.
const call = Effect.fnUntraced(function* (target: Operation, params: unknown) {
  const { api } = yield* TipeeClient;
  // Checked against the document before anything is sent, so a schema
  // error afterwards can only be tipee's answer.
  yield* Schema.decodeUnknownEffect(target.parameters)(params).pipe(
    Effect.mapError((cause) =>
      TipeeError.make({ reason: InvalidRequest.make({ details: cause.message }) }),
    ),
  );
  const methods = api as unknown as Record<string, Record<string, Method> | undefined>;
  const method = methods[target.group]?.[target.endpoint];
  if (method === undefined) {
    return yield* Effect.die(new Error(`the client has no method for ${target.name}`));
  }
  return yield* method({ payload: params }).pipe(
    Effect.map((body): Answer => ({
      body: Option.fromUndefinedOr(body),
      undeclaredStatus: Option.none(),
    })),
    Effect.catch((error) => {
      // An operation documented without a body has nothing to misread: any
      // success status means tipee applied it.
      const status = target.success === undefined ? undeclaredSuccess(error) : undefined;
      return status === undefined
        ? Effect.flip(TipeeError.fromCause(error))
        : Effect.succeed<Answer>({
            body: Option.none(),
            undeclaredStatus: Option.some(status),
          });
    }),
  );
});

const PAGE_SIZE = 100;
const HTTP_SERVER_ERROR = 500;
const HTTP_SERVICE_UNAVAILABLE = 503;
const HTTP_LOOP_DETECTED = 508;

interface Kind {
  readonly id: string;
  readonly machine_name: string;
}
interface Listed {
  readonly id: string;
  readonly label: string;
}
interface Page {
  readonly data: ReadonlyArray<Listed>;
}

// The body of an operation that always answers with one.
const read = (name: string, params: unknown) =>
  Effect.map(call(operation(name), params), ({ body }) => Option.getOrUndefined(body));

// The integrations of the instance, when the key may list them.
const integrations: Effect.Effect<ReadonlyArray<Listed>, TipeeError, TipeeClient> = Effect.gen(
  function* () {
    const kinds = (yield* read('kinds_list', {})) as ReadonlyArray<Kind>;
    const kind = Arr.findFirst(kinds, (candidate) => candidate.machine_name === 'integration');
    if (Option.isNone(kind)) {
      return [];
    }
    const page = (yield* read('resources_list', {
      kind_id: kind.value.id,
      orders: [{ attribute: 'last_name', direction: 'asc', key: 'resource.attribute' }],
      pagination: { limit: PAGE_SIZE, next_token: null },
    })) as Page;
    return page.data;
  },
);

export interface IntegrationLink {
  /** The integration's name in tipee. */
  readonly label: string;
  /** Its Roles tab, where rights are ticked. */
  readonly roles_page: string;
}

/**
 * The integration the key belongs to, when the API lets us list integrations
 * and there is exactly one: any failure or ambiguity is undefined, never an error.
 */
export const integrationLink: Effect.Effect<IntegrationLink | undefined, never, TipeeClient> =
  Effect.gen(function* () {
    const { instance } = yield* TipeeClient;
    const listed = yield* Effect.option(integrations);
    const [only, second] = Option.getOrElse(listed, () => []);
    return only !== undefined && second === undefined
      ? { label: only.label, roles_page: pages(instance).roles(only.id) }
      : undefined;
  });

// How a failure finds the integration: looked up afresh by default; a
// caller making many calls (check_setup) passes one cached lookup.
export type IntegrationLookup = Effect.Effect<IntegrationLink | undefined, never, TipeeClient>;

// The Roles tab of the integration the key belongs to, or the integrations page.
const rolesPage = Effect.fnUntraced(function* (lookup: IntegrationLookup) {
  const { instance } = yield* TipeeClient;
  const link = yield* lookup;
  return link?.roles_page ?? pages(instance).integrations;
});

// The next step for the reasons whose fix does not depend on the call.
const FIXES: Partial<Record<TipeeErrorReason['_tag'], string>> = {
  Internal: 'Please report it at https://github.com/Floriferous/tipee-tools/issues.',
  InvalidRequest: 'Fix these parameters and call again.',
  NotFound: 'Re-read the list the id came from.',
  Rejected:
    'Nothing was changed. If a parameter was malformed, fix it and call again; if tipee ' +
    'refused the change itself, tell the user — a different change needs their yes first.',
  UnexpectedShape: 'Run check_setup and suggest updating tipee for Claude.',
};

// The next step after a server error whose outcome is known: tipee
// guarantees an error status changed nothing.
const serverFix = (status: number, target: Operation): string => {
  if (status === HTTP_LOOP_DETECTED) {
    return (
      'A change to the same data running at the same time interrupted this one, and nothing ' +
      'was applied. Wait a few seconds and send it again; make changes one after another, ' +
      'and cover a date range in one call rather than one call per day.'
    );
  }
  if (status === HTTP_SERVICE_UNAVAILABLE) {
    return (
      'tipee is down for maintenance, usually for a couple of minutes, and nothing was ' +
      'applied: try again shortly.'
    );
  }
  const guarantee = target.readOnly
    ? ''
    : 'Nothing was applied: tipee guarantees an error changes nothing. ';
  return `${guarantee}Try again in a moment; run check_setup if it persists.`;
};

// The next step after a write that may have been applied. It is never sent
// twice (see TipeeClient): only reading it back tells whether it was.
const READ_BACK =
  'This write was not sent again, and tipee may have applied it: read it back before sending it again.';

// Adds the next step to a failure: what to retry, or where to fix it.
const explain = Effect.fnUntraced(function* (
  failure: TipeeError,
  target: Operation,
  lookup: IntegrationLookup,
) {
  const { instance } = yield* TipeeClient;
  const { reason } = failure;
  const fixed = (fix: string): TipeeError => TipeeError.make({ fix, reason });
  if (reason._tag === 'RightsMissing') {
    return fixed(
      `Open ${pages(instance).integrations}, pick the integration whose key you pasted, ` +
        'and tick «Configurations générales → Se connecter avec des applications externes» in its Roles tab. ' +
        'If the API itself is not turned on yet, an admin with the «Responsable API» role does that ' +
        `at ${pages(instance).api}.`,
    );
  }
  if (reason._tag === 'ApiKeyRejected') {
    return fixed(
      `Check the instance name, then the integration and its key at ${pages(instance).integrations}, ` +
        `and re-enter them in ${SETTINGS}.`,
    );
  }
  if (reason._tag === 'InstanceNotFound') {
    return fixed(
      `${instance}.tipee.net does not exist: check the instance name (the subdomain you sign in at) in ${SETTINGS}.`,
    );
  }
  if (reason._tag === 'Unreachable' && reason.blocked === 'certificate') {
    return fixed(
      'Nothing was sent to tipee: this network intercepts HTTPS with a certificate this ' +
        'computer does not trust. Ask IT to install their root certificate or to exempt ' +
        `${instance}.tipee.net; retrying will not help.`,
    );
  }
  if (!target.readOnly && failure.outcome === 'unknown') {
    const next = FIXES[reason._tag];
    return fixed(next === undefined ? READ_BACK : `${READ_BACK} ${next}`);
  }
  // A failed lookup lands here too: every *.tipee.net name resolves, so it is
  // the network that failed, not a mistyped instance.
  if (reason._tag === 'Unreachable') {
    const unsent = reason.blocked === undefined ? '' : 'Nothing was sent to tipee. ';
    return fixed(
      `${unsent}Check the internet connection, or ask IT to allow ${instance}.tipee.net, and try again.`,
    );
  }
  if (reason._tag === 'UnexpectedStatus' && reason.status >= HTTP_SERVER_ERROR) {
    return fixed(serverFix(reason.status, target));
  }
  if (reason._tag === 'Forbidden') {
    return /not activated/iu.test(reason.body)
      ? fixed('The module is off on this instance: only a tipee administrator can turn it on.')
      : fixed(
          `Tick ${rightFor(target)} in the integration's Roles tab: ${yield* rolesPage(lookup)}`,
        );
  }
  const fix = FIXES[reason._tag];
  return fix === undefined ? failure : fixed(fix);
});

// Calls an operation with a decoded request body and returns tipee's answer;
// a failure comes back explained, with its next step.
export const invoke = Effect.fn('invoke')(function* (
  target: Operation,
  params: unknown,
  lookup: IntegrationLookup = integrationLink,
) {
  yield* Effect.annotateCurrentSpan('operation', target.name);
  return yield* call(target, params).pipe(
    Effect.catchTag('TipeeError', (failure) => Effect.flip(explain(failure, target, lookup))),
  );
});
