/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

const ABSENT = Symbol("absent");

/**
 * Checks if the actual argument matches the expected argument, supporting both exact matching and constraints.
 *
 * If the expected argument is a constraint object (all keys start with `$`), it evaluates the constraints.
 * Otherwise, it performs a recursive subset/equality check, allowing nested constraints.
 *
 * @param expected The expected value or constraint object.
 * @param actual The actual value to check.
 * @returns True if the actual value matches the expected value or satisfies the constraints.
 */
export function matchesArgument(expected: any, actual: any): boolean {
  return matchesArgumentInternal(expected, actual);
}

/**
 * Counts the number of top-level argument fields in `expected` without evaluating
 * any constraint operators or regexes.
 *
 * Returns `0` for `null`, `undefined`, or `{}`; `1` for an array or top-level
 * constraint object (all keys start with `$`); otherwise `Object.keys(expected).length`.
 */
export function countExpectedArgumentFields(expected: unknown): number {
  if (expected == null || typeof expected !== "object") {
    return 0;
  }
  if (Array.isArray(expected) || isConstraintObject(expected)) {
    return 1;
  }
  return Object.keys(expected).length;
}

function safeMatchesArgumentInternal(expected: any, actual: any): boolean {
  try {
    return matchesArgumentInternal(expected, actual);
  } catch {
    // `matchesArgument` short-circuits on the first mismatch, so a failing case can
    // still contain an invalid later constraint. Metric scoring must not turn a
    // completed `fail` result into a case-level error.
    return false;
  }
}

/**
 * Scores how many top-level expected argument fields match `actual`.
 *
 * - Returns `{ matched: 0, total: 0 }` when `expected` is null, undefined, or `{}`
 *   (no argument constraints).
 * - Treats an array or top-level constraint object (all keys start with `$`) as a
 *   single constraint (`total: 1`).
 * - Otherwise checks each top-level key of `expected` against `actual` using the same
 *   subset and absent-property rules as `matchesArgument`.
 */
export function scoreArgumentMatch(
  expected: object | null | undefined,
  actual: unknown,
): { matched: number; total: number } {
  if (expected == null || typeof expected !== "object") {
    return { matched: 0, total: 0 };
  }
  if (Array.isArray(expected) || isConstraintObject(expected)) {
    return { matched: safeMatchesArgumentInternal(expected, actual) ? 1 : 0, total: 1 };
  }
  const keys = Object.keys(expected);
  if (keys.length === 0) {
    return { matched: 0, total: 0 };
  }
  const isActualObject = actual !== null && typeof actual === "object" && !Array.isArray(actual);
  let matched = 0;
  for (const key of keys) {
    if (!isActualObject) {
      continue;
    }
    const expectedVal = (expected as Record<string, unknown>)[key];
    const hasKey = Object.prototype.hasOwnProperty.call(actual, key);
    if (!hasKey) {
      if (canMatchAbsent(expectedVal) && safeMatchesArgumentInternal(expectedVal, ABSENT)) {
        matched += 1;
      }
      continue;
    }
    if (safeMatchesArgumentInternal(expectedVal, (actual as Record<string, unknown>)[key])) {
      matched += 1;
    }
  }
  return { matched, total: keys.length };
}

function matchesArgumentInternal(expected: any, actual: any): boolean {
  if (isConstraintObject(expected)) {
    return matchesConstraint(expected, actual);
  }

  if (actual === ABSENT) {
    return false;
  }

  return matchesRecursive(expected, actual);
}

/**
 * Evaluates a constraint object against an actual value.
 * Supports operators:
 * - `$pattern`: Regex match (string), with optional leading `(?flags)` prefix
 * - `$contains`: Substring match (string) or element match (array, supporting nested constraints)
 * - `$gt`, `$gte`, `$lt`, `$lte`: Numeric or lexicographic string comparisons (e.g. ISO dates)
 * - `$type`: Type assertion ("string", "number", "boolean", "array", "object", "null")
 * - `$any`: Matches any present value (`{ "$any": true }`)
 * - `$eq`: Strict deep equality (including exact object keys, unlike default subset matching)
 * - `$oneOf`: Matches if actual satisfies at least one element of the array
 * - `$not`: Negates the inner value or constraint
 * - `$exists`: Checks whether a property is present (`true`) or absent (`false`)
 *
 * @param constraint The constraint object (e.g., { "$gt": 10 }).
 * @param actual The value to test (`ABSENT` when the object property is missing).
 * @returns True if all constraints in the object are satisfied.
 */
function matchesConstraint(constraint: any, actual: any): boolean {
  for (const key of Object.keys(constraint)) {
    if (key === "$pattern") {
      if (typeof constraint[key] !== "string" || typeof actual !== "string") {
        return false;
      }
      const pattern = buildPattern(constraint[key]);
      if (!pattern.test(actual)) {
        return false;
      }
    } else if (key === "$contains") {
      if (Array.isArray(actual)) {
        if (!actual.some((item) => matchesArgumentInternal(constraint[key], item))) {
          return false;
        }
      } else if (typeof actual === "string") {
        if (typeof constraint[key] !== "string" || !actual.includes(constraint[key])) {
          return false;
        }
      } else {
        return false;
      }
    } else if (["$gt", "$gte", "$lt", "$lte"].includes(key)) {
      const val = constraint[key];
      const bothNumbers =
        typeof actual === "number" &&
        !Number.isNaN(actual) &&
        typeof val === "number" &&
        !Number.isNaN(val);
      const bothStrings = typeof actual === "string" && typeof val === "string";
      if (!bothNumbers && !bothStrings) {
        return false;
      }
      if (key === "$gt" && !(actual > val)) return false;
      if (key === "$gte" && !(actual >= val)) return false;
      if (key === "$lt" && !(actual < val)) return false;
      if (key === "$lte" && !(actual <= val)) return false;
    } else if (key === "$type") {
      if (actual === ABSENT) return false;
      const type = constraint[key];
      if (type === "array") {
        if (!Array.isArray(actual)) return false;
      } else if (type === "null") {
        if (actual !== null) return false;
      } else if (type === "object") {
        if (typeof actual !== "object" || actual === null || Array.isArray(actual)) return false;
      } else {
        if (typeof actual !== type) return false;
      }
    } else if (key === "$any") {
      if (constraint[key] !== true || actual === ABSENT) {
        return false;
      }
    } else if (key === "$eq") {
      if (actual === ABSENT || !strictDeepEqual(constraint[key], actual)) {
        return false;
      }
    } else if (key === "$oneOf") {
      const options = constraint[key];
      if (!Array.isArray(options) || !options.some((opt) => matchesArgumentInternal(opt, actual))) {
        return false;
      }
    } else if (key === "$not") {
      if (matchesArgumentInternal(constraint[key], actual)) {
        return false;
      }
    } else if (key === "$exists") {
      if (typeof constraint[key] !== "boolean") {
        return false;
      }
      const exists = actual !== ABSENT && actual !== undefined;
      if (exists !== constraint[key]) {
        return false;
      }
    } else {
      throw new Error(`Unknown constraint operator "${key}"`);
    }
  }
  return true;
}

/**
 * Returns true when an expected constraint can intentionally match an absent
 * object property (`ABSENT`), such as `{ $exists: false }`,
 * `{ $oneOf: ["upcoming", { $exists: false }] }`, or `{ $not: ... }`.
 */
function canMatchAbsent(expected: any): boolean {
  if (!isConstraintObject(expected)) {
    return false;
  }
  return "$exists" in expected || "$oneOf" in expected || "$not" in expected;
}

function strictDeepEqual(a: any, b: any): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  const aArr = Array.isArray(a);
  if (aArr !== Array.isArray(b)) return false;
  if (aArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!strictDeepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || !strictDeepEqual(a[key], b[key])) {
      return false;
    }
  }
  return true;
}

/**
 * JS regex flags accepted by `new RegExp(pattern, flags)`. `x` (extended,
 * POSIX/Perl free-spacing) is deliberately NOT included — V8 doesn't support
 * it and silently accepting it would give eval authors a false sense that
 * whitespace/comments in patterns are ignored.
 */
const SUPPORTED_INLINE_FLAGS = new Set(["d", "g", "i", "m", "s", "u", "v", "y"]);

/**
 * Build a RegExp from a `$pattern` value.
 *
 * Accepts an optional leading inline-flag prefix `(?flags)` — POSIX/Python
 * syntax that eval authors reach for reflexively when they want
 * case-insensitive matching, e.g. `"(?i)^colou?r$"`. V8 doesn't parse the
 * `(?flags)` form natively, so without stripping it here the RegExp
 * constructor throws `SyntaxError: Invalid group` and the whole eval turns
 * into an opaque case-level ERROR.
 *
 * Supported flag characters are the ones `new RegExp(pattern, flags)`
 * accepts (`d g i m s u v y`). Unknown flags throw.
 */
export function buildPattern(rawPattern: string): RegExp {
  const match = /^\(\?([a-zA-Z]+)\)/.exec(rawPattern);
  if (!match) return new RegExp(rawPattern);

  const flags = match[1];
  for (const flag of flags) {
    if (!SUPPORTED_INLINE_FLAGS.has(flag)) {
      throw new SyntaxError(
        `Unsupported inline flag "(?${flag})" in $pattern ${JSON.stringify(rawPattern)}. ` +
          `Supported flags: ${[...SUPPORTED_INLINE_FLAGS].join(", ")}.`,
      );
    }
  }
  return new RegExp(rawPattern.slice(match[0].length), flags);
}

/**
 * Determines if an object is a constraint object.
 * An object is a constraint object if it is non-null, has at least one key,
 * and ALL its keys start with `$`.
 *
 * @param obj The object to check.
 * @returns True if strictly a constraint object.
 */
function isConstraintObject(obj: any): boolean {
  if (typeof obj !== "object" || obj === null) {
    return false;
  }
  const keys = Object.keys(obj);
  if (keys.length === 0) {
    return false;
  }
  return keys.every((key) => key.startsWith("$"));
}

/**
 * Recursively checks equality between two values.
 *
 * Object matching is **subset-based**: every key present in `expected` must
 * exist in `actual` with a matching value (unless the key's constraint
 * explicitly handles absence via `$exists`, `$oneOf`, or `$not`), and extra
 * keys in `actual` are ignored. This means an eval that specifies only the
 * args it cares about (e.g. `{ query: { $contains: "shoe" } }`) matches a
 * real tool call that also happens to include model-added fields like
 * `pagination`.
 *
 * Array matching stays **strict**: expected and actual must have the same
 * length and match positionally. Arrays are typically meaningful sequences
 * (`line_items`, `selected_options`, ...) where silently accepting extra
 * elements would surprise authors more often than help. Use `{ $contains: ... }`
 * when you only care that a specific element is present in an array.
 *
 * Recurses via `matchesArgumentInternal`, so nested constraints (`$pattern`,
 * `$contains`, `$oneOf`, `$exists`, `$not`, `$any`, ...) continue to work
 * inside subset-matched objects.
 */
function matchesRecursive(expected: any, actual: any): boolean {
  if (expected === actual) {
    return true;
  }

  if (
    expected === null ||
    actual === null ||
    typeof expected !== "object" ||
    typeof actual !== "object"
  ) {
    return false;
  }

  // Arrays keep strict length + positional matching.
  const expectedIsArray = Array.isArray(expected);
  if (expectedIsArray !== Array.isArray(actual)) {
    return false;
  }
  if (expectedIsArray) {
    if (expected.length !== actual.length) {
      return false;
    }
    for (let i = 0; i < expected.length; i++) {
      if (!matchesArgumentInternal(expected[i], actual[i])) {
        return false;
      }
    }
    return true;
  }

  // Objects use subset-match: extra keys in `actual` are allowed.
  for (const key of Object.keys(expected)) {
    const hasKey = Object.prototype.hasOwnProperty.call(actual, key);
    if (!hasKey) {
      if (!canMatchAbsent(expected[key]) || !matchesArgumentInternal(expected[key], ABSENT)) {
        return false;
      }
      continue;
    }
    if (!matchesArgumentInternal(expected[key], actual[key])) {
      return false;
    }
  }

  return true;
}
