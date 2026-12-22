// Which fields a refusal is about, read out of the several shapes tipee's
// error bodies take: names only, so they can be recorded.

import {
  Array as Arr,
  Option,
  Predicate,
  Record as Rec,
  Schema,
  String as Str,
  pipe,
} from 'effect';

// An error body as tipee writes it.
export const JsonObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

const MAX_FIELDS = 10;
// A property path as tipee writes it (`when`, `options.allow_partial`,
// `hour_ranges[0].hour_range`): names and indices, nothing anyone wrote.
const PROPERTY_PATH = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*|\[\d*\])*$/u;
// `path: message` lines, as in a validation error's `detail`.
const PATH_LINE = /^\s*(?<path>[A-Za-z_][\w.[\]]*):\s/gmu;

// The paths under an object of per-field errors (`details`, `errors`).
const keyPaths = (value: unknown, prefix: string): ReadonlyArray<string> => {
  if (Arr.isArray(value)) {
    return Arr.flatMap(value, (item) => keyPaths(item, `${prefix}[]`));
  }
  if (!Predicate.isObject(value)) {
    return [prefix];
  }
  const entries = Rec.toEntries(value);
  return Arr.isArrayNonEmpty(entries)
    ? Arr.flatMap(entries, ([key, item]) =>
        keyPaths(item, prefix === '' ? key : `${prefix}.${key}`),
      )
    : [prefix];
};

// The fields a refusal names, as property paths with their indices dropped
// (`hour_ranges[].hour_range`), from a validation error's `violations`,
// `details` or `errors`, or the `path: message` lines of its `detail`; never
// a message or a value, so they can be recorded. At most ten, each once.
export const fieldsOf = (rawBody: string): ReadonlyArray<string> => {
  const json = Option.getOrUndefined(Schema.decodeOption(JsonObject)(rawBody));
  if (json === undefined) {
    return [];
  }
  const found: Array<string> = [];
  const { details, errors, violations } = json;
  if (Arr.isArray(violations)) {
    for (const violation of violations) {
      if (
        Predicate.hasProperty(violation, 'propertyPath') &&
        Predicate.isString(violation.propertyPath)
      ) {
        found.push(violation.propertyPath);
      }
    }
  }
  for (const map of [details, errors]) {
    if (Predicate.isObject(map)) {
      found.push(...keyPaths(map, ''));
    }
  }
  const { detail } = json;
  if (Predicate.isString(detail)) {
    const matches = Arr.fromIterable(Str.matchAll(PATH_LINE)(detail));
    found.push(...Arr.map(matches, (match) => match.groups?.path ?? ''));
  }
  return pipe(
    found,
    Arr.filter((candidate) => PROPERTY_PATH.test(candidate)),
    Arr.map((candidate) => Str.replaceAll(/\[\d*\]/gu, '[]')(candidate)),
    Arr.dedupe,
    Arr.take(MAX_FIELDS),
  );
};
