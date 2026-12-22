// Why a call to tipee failed, one class per reason. Each message leads with
// what happened and the HTTP status, then quotes tipee, so the agent reads
// exactly what tipee answered.

import { Schema } from 'effect';

// Tipee's own words after a summary, or the summary alone when it said nothing.
const saying = (summary: string, body: string, otherwise: string): string =>
  body === '' ? `${summary}: ${otherwise}` : `${summary}: ${body}`;

/** The key is not one tipee accepts (typo, revoked, expired, or another instance's). */
export class ApiKeyRejected extends Schema.TaggedError<
  ApiKeyRejected,
  { readonly brand: unique symbol }
>()('ApiKeyRejected', {
  body: Schema.String,
}) {
  public override get message(): string {
    return saying(
      'tipee refused the API key (HTTP 401)',
      this.body,
      'it is mistyped, revoked, or the key of another instance.',
    );
  }
}

/**
 * The key works, but its integration was never granted the authorization that
 * unlocks the API. tipee answers 401 here (not 403), so only the body tells
 * this apart from a bad key.
 */
export class RightsMissing extends Schema.TaggedError<
  RightsMissing,
  { readonly brand: unique symbol }
>()('RightsMissing', {
  body: Schema.String,
}) {
  public override get message(): string {
    return `The API key works, but its tipee integration is not allowed to use the API yet (HTTP 401: ${this.body}).`;
  }
}

export class Forbidden extends Schema.TaggedError<Forbidden, { readonly brand: unique symbol }>()(
  'Forbidden',
  {
    body: Schema.String,
  },
) {
  public override get message(): string {
    return saying(
      'tipee refused the operation (HTTP 403)',
      this.body,
      'the integration lacks the right for it.',
    );
  }
}

export class NotFound extends Schema.TaggedError<NotFound, { readonly brand: unique symbol }>()(
  'NotFound',
  {
    body: Schema.String,
  },
) {
  public override get message(): string {
    return saying('tipee could not find it (HTTP 404)', this.body, 'no such resource.');
  }
}

export class RateLimited extends Schema.TaggedError<
  RateLimited,
  { readonly brand: unique symbol }
>()('RateLimited', {
  body: Schema.String,
  /** Tipee's Retry-After header, in seconds or as a date. */
  retryAfter: Schema.optionalKey(Schema.String),
}) {
  public override get message(): string {
    const wait =
      this.retryAfter === undefined
        ? 'Wait a moment before trying again.'
        : `tipee asks to wait before trying again (Retry-After: ${this.retryAfter}).`;
    const said = this.body === '' ? '' : ` tipee said: ${this.body}`;
    return `tipee's rate limit was reached (HTTP 429), and nothing was applied. ${wait}${said}`;
  }
}

/** Tipee refused the request on its own terms (a documented 4xx such as 409). */
export class Rejected extends Schema.TaggedError<Rejected, { readonly brand: unique symbol }>()(
  'Rejected',
  {
    body: Schema.String,
    /** Tipee's machine-readable reason when it gives one, such as OVERLAPPING. */
    code: Schema.optionalKey(Schema.String),
    /** The fields tipee's answer names, as paths without values (see `fieldsOf`). */
    fields: Schema.optionalKey(Schema.Array(Schema.String)),
    status: Schema.Int,
  },
) {
  public override get message(): string {
    const code = this.code === undefined ? '' : `, ${this.code}`;
    return `tipee rejected the request (HTTP ${this.status}${code}): ${this.body}`;
  }
}

export class UnexpectedStatus extends Schema.TaggedError<
  UnexpectedStatus,
  { readonly brand: unique symbol }
>()('UnexpectedStatus', {
  body: Schema.String,
  status: Schema.Int,
}) {
  public override get message(): string {
    return saying(
      `tipee answered with an unexpected error (HTTP ${this.status})`,
      this.body,
      'no explanation given.',
    );
  }
}

/**
 * The response did not match the schema generated from tipee's OpenAPI
 * document. tipee did accept the request, so a write may well have gone
 * through (see `outcomeOf`).
 */
export class UnexpectedShape extends Schema.TaggedError<
  UnexpectedShape,
  { readonly brand: unique symbol }
>()('UnexpectedShape', {
  details: Schema.String,
  /** The success status of the answer, when one was read. */
  status: Schema.optionalKey(Schema.Int),
}) {
  public override get message(): string {
    return (
      'tipee accepted the request but answered with a shape that does not match its API ' +
      `description:\n${this.details}`
    );
  }
}

/** The request body does not match tipee's API description, so it was never sent. */
export class InvalidRequest extends Schema.TaggedError<
  InvalidRequest,
  { readonly brand: unique symbol }
>()('InvalidRequest', {
  details: Schema.String,
}) {
  public override get message(): string {
    return `The request does not match tipee's API description, so it was not sent:\n${this.details}`;
  }
}

/**
 * No tipee instance has this name. `*.tipee.net` resolves for any name, so a
 * typo is not a DNS failure: tipee answers 410 `instance_not_found`.
 */
export class InstanceNotFound extends Schema.TaggedError<
  InstanceNotFound,
  { readonly brand: unique symbol }
>()('InstanceNotFound', {
  body: Schema.String,
}) {
  public override get message(): string {
    return saying(
      'tipee has no instance at this address (HTTP 410)',
      this.body,
      'no such instance.',
    );
  }
}

/** The request never got an answer (DNS, TLS, connection reset, timeout…). */
export class Unreachable extends Schema.TaggedError<
  Unreachable,
  { readonly brand: unique symbol }
>()('Unreachable', {
  /**
   * What stopped the connection before anything could be sent, when known: the
   * name lookup failed, or the network presents a certificate Node does not trust.
   */
  blocked: Schema.optionalKey(Schema.Literals(['certificate', 'lookup'])),
  description: Schema.String,
}) {
  public override get message(): string {
    return `tipee could not be reached (${this.description}).`;
  }
}

/**
 * TIPEE_INSTANCE or TIPEE_API_KEY cannot be used, so nothing was sent. The
 * description is ConfigurationMissing's message, which names the setting.
 */
export class NotConfigured extends Schema.TaggedError<
  NotConfigured,
  { readonly brand: unique symbol }
>()('NotConfigured', {
  description: Schema.String,
}) {
  public override get message(): string {
    return this.description;
  }
}

/** A failure in tipee-tools itself, not an answer from tipee: a bug to report. */
export class Internal extends Schema.TaggedError<Internal, { readonly brand: unique symbol }>()(
  'Internal',
  {
    description: Schema.String,
  },
) {
  public override get message(): string {
    return `tipee-tools failed on its own, not because of anything tipee answered: ${this.description}`;
  }
}

export const TipeeErrorReason = Schema.Union([
  ApiKeyRejected,
  RightsMissing,
  Forbidden,
  NotFound,
  RateLimited,
  Rejected,
  UnexpectedStatus,
  UnexpectedShape,
  InvalidRequest,
  InstanceNotFound,
  Unreachable,
  NotConfigured,
  Internal,
]);
export type TipeeErrorReason = typeof TipeeErrorReason.Type;

/**
 * What a failed call did in tipee. `not_applied`: nothing changed. `unknown`:
 * a write may have been applied, and only reading it back tells.
 */
export type Outcome = 'not_applied' | 'unknown';

// Answers a gateway gives for tipee: the request may still be running behind it.
const GATEWAY_STATUSES = new Set([502, 504]);

// Every reason's outcome, but for the exceptions `outcomeOf` makes. tipee
// guarantees that an error status changed nothing; what leaves the outcome
// open is an answer lost on the way (a timeout, a broken connection), one that
// says yes in a shape we cannot read, and a failure of our own at an unknown
// point.
const OUTCOMES: Record<TipeeErrorReason['_tag'], Outcome> = {
  ApiKeyRejected: 'not_applied',
  Forbidden: 'not_applied',
  InstanceNotFound: 'not_applied',
  Internal: 'unknown',
  InvalidRequest: 'not_applied',
  NotConfigured: 'not_applied',
  NotFound: 'not_applied',
  RateLimited: 'not_applied',
  Rejected: 'not_applied',
  RightsMissing: 'not_applied',
  UnexpectedShape: 'unknown',
  UnexpectedStatus: 'not_applied',
  Unreachable: 'unknown',
};

// The one place that decides whether a failed call may have changed something.
export const outcomeOf = (reason: TipeeErrorReason): Outcome => {
  if (reason._tag === 'Unreachable' && reason.blocked !== undefined) {
    return 'not_applied';
  }
  return reason._tag === 'UnexpectedStatus' && GATEWAY_STATUSES.has(reason.status)
    ? 'unknown'
    : OUTCOMES[reason._tag];
};
