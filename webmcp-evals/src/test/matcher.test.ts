/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it } from "node:test";
import * as assert from "node:assert";
import { countExpectedArgumentFields, matchesArgument, scoreArgumentMatch } from "../matcher.js";

describe("matcher", () => {
  describe("exact matching", () => {
    it("matches primitive values", () => {
      assert.strictEqual(matchesArgument(1, 1), true);
      assert.strictEqual(matchesArgument("hello", "hello"), true);
      assert.strictEqual(matchesArgument(true, true), true);
      assert.strictEqual(matchesArgument(null, null), true);

      assert.strictEqual(matchesArgument(1, 2), false);
      assert.strictEqual(matchesArgument("hello", "world"), false);
      assert.strictEqual(matchesArgument(true, false), false);
      assert.strictEqual(matchesArgument(null, undefined), false);
    });

    it("matches objects deeply", () => {
      assert.strictEqual(matchesArgument({ a: 1 }, { a: 1 }), true);
      assert.strictEqual(matchesArgument({ a: { b: 2 } }, { a: { b: 2 } }), true);

      assert.strictEqual(matchesArgument({ a: 1 }, { a: 2 }), false);
      assert.strictEqual(matchesArgument({ a: 1 }, { b: 1 }), false);
      assert.strictEqual(matchesArgument({ a: { b: 2 } }, { a: { b: 3 } }), false);
    });

    it("matches arrays deeply", () => {
      assert.strictEqual(matchesArgument([1, 2], [1, 2]), true);
      assert.strictEqual(matchesArgument([1, [2]], [1, [2]]), true);

      assert.strictEqual(matchesArgument([1, 2], [1, 3]), false);
      assert.strictEqual(matchesArgument([1, 2], [1, 2, 3]), false);
    });
  });

  describe("subset object matching", () => {
    it("accepts extra keys in actual at the top level", () => {
      // The motivating case: an eval that constrains `query` but doesn't
      // mention `pagination` should still pass when the model adds
      // pagination on its own.
      assert.strictEqual(
        matchesArgument(
          { catalog: { query: { $contains: "shoe" } } },
          { catalog: { query: "purple shoe", pagination: { limit: 5 } } },
        ),
        true,
      );
    });

    it("accepts extra keys at nested levels", () => {
      assert.strictEqual(
        matchesArgument(
          { catalog: { query: "shoe" } },
          { catalog: { query: "shoe", pagination: { limit: 5 }, sort: "asc" } },
        ),
        true,
      );
    });

    it("still fails when an expected key is missing from actual", () => {
      // Subset relaxes extras-in-actual, not missing-keys-in-actual.
      assert.strictEqual(matchesArgument({ query: "shoe" }, { pagination: { limit: 5 } }), false);
    });

    it("still fails when an expected key has the wrong value", () => {
      // Extras allowed; wrong values not.
      assert.strictEqual(
        matchesArgument({ query: "shoe" }, { query: "boot", pagination: {} }),
        false,
      );
    });

    it('treats an empty expected object as "any object accepted"', () => {
      // Consequence of subset semantics: `{}` imposes no constraints.
      assert.strictEqual(matchesArgument({}, {}), true);
      assert.strictEqual(matchesArgument({}, { anything: "goes" }), true);
      // Non-object actuals still don't match — expected is an object.
      assert.strictEqual(matchesArgument({}, null), false);
      assert.strictEqual(matchesArgument({}, "not-an-object"), false);
      assert.strictEqual(matchesArgument({}, [1, 2]), false);
    });

    it("keeps arrays strict on length", () => {
      // Arrays are typically meaningful sequences (line_items,
      // selected_options, ...). Extra elements would surprise more often
      // than help — they stay strict-length.
      assert.strictEqual(matchesArgument([1, 2], [1, 2, 3]), false);
      assert.strictEqual(matchesArgument([1, 2], [1]), false);
      assert.strictEqual(matchesArgument([{ a: 1 }], [{ a: 1, b: 2 }]), true); // element subset applies
    });

    it("composes with nested constraints inside subset objects", () => {
      const schema = {
        catalog: {
          query: { $contains: "shoe" },
          filters: { color: { $pattern: "^[Pp]urple$" } },
        },
      };
      // Actual carries extra `pagination` alongside the constrained keys.
      assert.strictEqual(
        matchesArgument(schema, {
          catalog: {
            query: "purple shoe",
            filters: { color: "Purple", material: "canvas" },
            pagination: { limit: 10 },
          },
        }),
        true,
      );
    });
  });

  describe("constraints", () => {
    describe("$pattern", () => {
      it("matches strings against regex", () => {
        assert.strictEqual(matchesArgument({ $pattern: "^2026-\\d{2}$" }, "2026-01"), true);
        assert.strictEqual(matchesArgument({ $pattern: "foo" }, "foobar"), true);

        assert.strictEqual(matchesArgument({ $pattern: "^2026-\\d{2}$" }, "2025-01"), false);
        assert.strictEqual(matchesArgument({ $pattern: "^foo$" }, "foobar"), false);
      });

      it("fails if actual is not a string", () => {
        assert.strictEqual(matchesArgument({ $pattern: ".*" }, 123), false);
        assert.strictEqual(matchesArgument({ $pattern: ".*" }, null), false);
      });

      describe("inline flag prefix", () => {
        it("honors (?i) for case-insensitive matching", () => {
          // The bare regex `^colour$` is case-sensitive in V8, and `(?i)` is
          // POSIX/Python syntax that V8 doesn't parse natively — without the
          // `buildPattern` shim this would throw SyntaxError.
          assert.strictEqual(matchesArgument({ $pattern: "(?i)^colou?r$" }, "Color"), true);
          assert.strictEqual(matchesArgument({ $pattern: "(?i)^colou?r$" }, "colour"), true);
          assert.strictEqual(matchesArgument({ $pattern: "(?i)^colou?r$" }, "COLOR"), true);
          assert.strictEqual(matchesArgument({ $pattern: "(?i)^colou?r$" }, "colourful"), false);
        });

        it("honors (?i) mid-substring", () => {
          assert.strictEqual(matchesArgument({ $pattern: "(?i)purple" }, "Purple Shoes"), true);
          assert.strictEqual(matchesArgument({ $pattern: "(?i)purple" }, "BUY PURPLE!"), true);
          assert.strictEqual(matchesArgument({ $pattern: "(?i)purple" }, "red"), false);
        });

        it("honors multiple inline flags, e.g. (?is)", () => {
          // `s` (dotall) lets `.` match newlines; `i` is case-insensitive.
          // Both should compose from a single prefix.
          assert.strictEqual(matchesArgument({ $pattern: "(?is)foo.bar" }, "FOO\nBAR"), true);
          assert.strictEqual(matchesArgument({ $pattern: "(?i)foo.bar" }, "FOO\nBAR"), false);
        });

        it("leaves patterns without an inline-flag prefix unchanged", () => {
          // Regression guard: patterns that don't start with `(?flags)` must
          // continue to work with case-sensitive default matching.
          assert.strictEqual(matchesArgument({ $pattern: "^Color$" }, "Color"), true);
          assert.strictEqual(matchesArgument({ $pattern: "^Color$" }, "color"), false);
        });

        it("throws on unsupported inline flags with a useful message", () => {
          // `x` (extended, POSIX/Perl free-spacing) is not supported by V8 —
          // silently accepting it would mislead authors into thinking
          // whitespace/comments in patterns get stripped.
          assert.throws(
            () => matchesArgument({ $pattern: "(?x) foo # bar" }, "foo"),
            /Unsupported inline flag "\(\?x\)"/,
          );
        });

        it("does not swallow a genuine SyntaxError from a malformed pattern", () => {
          // Malformed regexes still throw — the shim only handles the inline
          // flag prefix, not general error recovery.
          assert.throws(
            () => matchesArgument({ $pattern: "(?i)[unclosed" }, "anything"),
            SyntaxError,
          );
        });
      });
    });

    describe("$contains", () => {
      it("matches strings containing substring", () => {
        assert.strictEqual(matchesArgument({ $contains: "bar" }, "foobar"), true);
        assert.strictEqual(matchesArgument({ $contains: "foo" }, "foo"), true);

        assert.strictEqual(matchesArgument({ $contains: "baz" }, "foobar"), false);
      });

      it("matches arrays containing a matching element", () => {
        assert.strictEqual(matchesArgument({ $contains: "remote" }, ["hybrid", "remote"]), true);
        assert.strictEqual(matchesArgument({ $contains: "remote" }, ["onsite"]), false);
        assert.strictEqual(
          matchesArgument({ $contains: { $pattern: "(?i)pet" } }, ["wifi", "pet-friendly"]),
          true,
        );
        assert.strictEqual(
          matchesArgument({ $contains: { id: "p2" } }, [{ id: "p1" }, { id: "p2", qty: 2 }]),
          true,
        );
        assert.strictEqual(matchesArgument({ $contains: "remote" }, []), false);
      });

      it("fails if actual is neither a string nor an array", () => {
        assert.strictEqual(matchesArgument({ $contains: "foo" }, 123), false);
        assert.strictEqual(matchesArgument({ $contains: "foo" }, null), false);
        assert.strictEqual(matchesArgument({ $contains: "foo" }, { foo: 1 }), false);
      });
    });

    describe("numeric and string comparisons", () => {
      it("$gt", () => {
        assert.strictEqual(matchesArgument({ $gt: 10 }, 11), true);
        assert.strictEqual(matchesArgument({ $gt: 10 }, 10), false);
        assert.strictEqual(matchesArgument({ $gt: "2026-10-01" }, "2026-10-02"), true);
        assert.strictEqual(matchesArgument({ $gt: "2026-10-01" }, "2026-10-01"), false);
      });
      it("$gte", () => {
        assert.strictEqual(matchesArgument({ $gte: 10 }, 10), true);
        assert.strictEqual(matchesArgument({ $gte: 10 }, 9), false);
        assert.strictEqual(matchesArgument({ $gte: "2026-10-01" }, "2026-10-01"), true);
        assert.strictEqual(matchesArgument({ $gte: "2026-10-01" }, "2026-09-30"), false);
      });
      it("$lt", () => {
        assert.strictEqual(matchesArgument({ $lt: 10 }, 9), true);
        assert.strictEqual(matchesArgument({ $lt: 10 }, 10), false);
        assert.strictEqual(matchesArgument({ $lt: "2026-10-10" }, "2026-10-09"), true);
        assert.strictEqual(matchesArgument({ $lt: "2026-10-10" }, "2026-10-10"), false);
      });
      it("$lte", () => {
        assert.strictEqual(matchesArgument({ $lte: 10 }, 10), true);
        assert.strictEqual(matchesArgument({ $lte: 10 }, 11), false);
        assert.strictEqual(matchesArgument({ $lte: "2026-10-10" }, "2026-10-10"), true);
        assert.strictEqual(matchesArgument({ $lte: "2026-10-10" }, "2026-10-11"), false);
      });
      it("fails on type mismatch between expected and actual", () => {
        assert.strictEqual(matchesArgument({ $gt: 10 }, "11"), false);
        assert.strictEqual(matchesArgument({ $gt: "10" }, 11), false);
        assert.strictEqual(matchesArgument({ $gt: 10 }, null), false);
      });
    });

    describe("$eq", () => {
      it("requires strict deep equality without extra object keys", () => {
        assert.strictEqual(matchesArgument({ $eq: "lg_101" }, "lg_101"), true);
        assert.strictEqual(matchesArgument({ $eq: "lg_101" }, "lg_102"), false);
        assert.strictEqual(matchesArgument({ $eq: { a: 1 } }, { a: 1 }), true);
        assert.strictEqual(matchesArgument({ $eq: { a: 1 } }, { a: 1, b: 2 }), false);
        assert.strictEqual(matchesArgument({ $eq: [1, 2] }, [1, 2]), true);
        assert.strictEqual(matchesArgument({ $eq: [1, 2] }, [1, 2, 3]), false);
      });
    });

    describe("$oneOf, $exists, and $not", () => {
      it("$oneOf matches any allowed value or constraint", () => {
        assert.strictEqual(
          matchesArgument({ $oneOf: ["2026-10-03", "2026-10-04"] }, "2026-10-03"),
          true,
        );
        assert.strictEqual(
          matchesArgument({ $oneOf: ["2026-10-03", "2026-10-04"] }, "2026-10-05"),
          false,
        );
        assert.strictEqual(
          matchesArgument(
            { $oneOf: [{ $pattern: "(?i)lisinopril" }, { $pattern: "(?i)ibuprofen" }] },
            "Ibuprofen 200mg",
          ),
          true,
        );
      });

      it("$exists checks property presence and absence in objects", () => {
        assert.strictEqual(matchesArgument({ promo: { $exists: false } }, {}), true);
        assert.strictEqual(
          matchesArgument({ promo: { $exists: false } }, { promo: "SAVE10" }),
          false,
        );
        assert.strictEqual(
          matchesArgument({ promo: { $exists: true } }, { promo: "SAVE10" }),
          true,
        );
        assert.strictEqual(matchesArgument({ promo: { $exists: true } }, {}), false);
      });

      it("$oneOf combined with $exists:false expresses optional constrained properties", () => {
        const expected = { timeframe: { $oneOf: ["upcoming", { $exists: false }] } };
        assert.strictEqual(matchesArgument(expected, {}), true);
        assert.strictEqual(matchesArgument(expected, { timeframe: "upcoming" }), true);
        assert.strictEqual(matchesArgument(expected, { timeframe: "past" }), false);
      });

      it("$not negates values and constraints and passes when property is absent", () => {
        const expected = { query: { $not: { $pattern: "W123456789" } } };
        assert.strictEqual(matchesArgument(expected, {}), true);
        assert.strictEqual(matchesArgument(expected, { query: "Aetna primary care" }), true);
        assert.strictEqual(matchesArgument(expected, { query: "member W123456789" }), false);
      });

      it("does not let $any inside $oneOf match absent keys and rejects unknown operators", () => {
        assert.strictEqual(matchesArgument({ a: { $oneOf: ["x", { $any: true }] } }, {}), false);
        assert.strictEqual(
          matchesArgument({ a: { $oneOf: ["x", { $any: true }] } }, { a: "y" }),
          true,
        );
        assert.strictEqual(matchesArgument({ a: { $exists: "false" } }, {}), false);
        assert.strictEqual(matchesArgument({ a: { $gt: 1 } }, Number.NaN), false);
        assert.throws(
          () => matchesArgument({ a: { $regex: "foo" } }, { a: "foo" }),
          /Unknown constraint operator "\$regex"/,
        );
      });
    });

    describe("$type", () => {
      it("matches specific types", () => {
        assert.strictEqual(matchesArgument({ $type: "string" }, "foo"), true);
        assert.strictEqual(matchesArgument({ $type: "number" }, 123), true);
        assert.strictEqual(matchesArgument({ $type: "boolean" }, true), true);
        assert.strictEqual(matchesArgument({ $type: "object" }, {}), true);
        assert.strictEqual(matchesArgument({ $type: "array" }, []), true);
        assert.strictEqual(matchesArgument({ $type: "null" }, null), true);

        assert.strictEqual(matchesArgument({ $type: "string" }, 123), false);
        assert.strictEqual(matchesArgument({ $type: "number" }, "123"), false);
        assert.strictEqual(matchesArgument({ $type: "array" }, {}), false);
        assert.strictEqual(matchesArgument({ $type: "object" }, []), false);
      });
    });

    describe("$any", () => {
      it("matches anything", () => {
        assert.strictEqual(matchesArgument({ $any: true }, "foo"), true);
        assert.strictEqual(matchesArgument({ $any: true }, null), true);
        assert.strictEqual(matchesArgument({ $any: true }, undefined), true); // undefined usually shouldn't happen in JSON arguments but good to check
      });
    });

    describe("recursive constraints", () => {
      it("matches nested constraints", () => {
        const schema = {
          a: { $gt: 10 },
          b: { c: { $contains: "hello" } },
        };
        assert.strictEqual(matchesArgument(schema, { a: 11, b: { c: "hello world" } }), true);
        assert.strictEqual(matchesArgument(schema, { a: 10, b: { c: "hello world" } }), false);
        assert.strictEqual(matchesArgument(schema, { a: 11, b: { c: "bye world" } }), false);
      });

      it("matches array elements with constraints", () => {
        const schema = {
          list: [{ $gt: 10 }, { $type: "string" }],
        };
        assert.strictEqual(matchesArgument(schema, { list: [11, "foo"] }), true);
        assert.strictEqual(matchesArgument(schema, { list: [10, "foo"] }), false);
        assert.strictEqual(matchesArgument(schema, { list: [11, 123] }), false);
      });
    });
  });

  describe("scoreArgumentMatch", () => {
    it("returns 0/0 when expected is null, undefined, or empty", () => {
      assert.deepStrictEqual(scoreArgumentMatch(null, { a: 1 }), { matched: 0, total: 0 });
      assert.deepStrictEqual(scoreArgumentMatch(undefined, { a: 1 }), { matched: 0, total: 0 });
      assert.deepStrictEqual(scoreArgumentMatch({}, { a: 1 }), { matched: 0, total: 0 });
    });

    it("counts matched top-level fields including constraints and absent-matching operators", () => {
      const expected = {
        query: { $contains: "shoe" },
        maxPrice: { $lte: 120 },
        promo: { $exists: false },
        timeframe: { $oneOf: ["upcoming", { $exists: false }] },
      };
      assert.deepStrictEqual(
        scoreArgumentMatch(expected, { query: "running shoes", maxPrice: 99 }),
        {
          matched: 4,
          total: 4,
        },
      );
      assert.deepStrictEqual(
        scoreArgumentMatch(expected, { query: "running shoes", maxPrice: 150, promo: "SAVE" }),
        { matched: 2, total: 4 },
      );
      assert.deepStrictEqual(scoreArgumentMatch(expected, null), { matched: 0, total: 4 });
    });

    it("treats a top-level constraint object or array as a single constraint", () => {
      assert.deepStrictEqual(scoreArgumentMatch({ $eq: { a: 1 } }, { a: 1 }), {
        matched: 1,
        total: 1,
      });
      assert.deepStrictEqual(scoreArgumentMatch({ $eq: { a: 1 } }, { a: 1, b: 2 }), {
        matched: 0,
        total: 1,
      });
      assert.deepStrictEqual(scoreArgumentMatch([1, 2], [1, 2]), { matched: 1, total: 1 });
      assert.deepStrictEqual(scoreArgumentMatch([1, 2], [1, 3]), { matched: 0, total: 1 });
    });

    it("counts expected fields without evaluating constraints and does not throw on malformed later constraints", () => {
      assert.strictEqual(countExpectedArgumentFields(null), 0);
      assert.strictEqual(countExpectedArgumentFields(undefined), 0);
      assert.strictEqual(countExpectedArgumentFields({}), 0);
      assert.strictEqual(countExpectedArgumentFields([1, 2]), 1);
      assert.strictEqual(countExpectedArgumentFields({ $unknown: 1 }), 1);
      assert.strictEqual(countExpectedArgumentFields({ a: 1, b: { $pattern: "[unclosed" } }), 2);

      assert.deepStrictEqual(
        scoreArgumentMatch(
          { q: "shoes", tag: { $pattern: "[unclosed" } },
          { q: "shoes", tag: "abc" },
        ),
        { matched: 1, total: 2 },
      );
    });
  });
});
