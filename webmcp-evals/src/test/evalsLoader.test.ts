/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { describe, it } from "node:test";
import { validateEvalCase, validateEvals, isTurnsEval } from "../evaluator/evalsLoader.js";

describe("evalsLoader / turns", () => {
  it("accepts legacy messages/expectedCall for every command", () => {
    const legacy = {
      name: "legacy",
      messages: [{ role: "user", type: "message", content: "Hi" }],
      expectedCall: [{ functionName: "search" }],
    };
    for (const command of ["browser", "local", "smoke"] as const) {
      const parsed = validateEvalCase(legacy, 0, command);
      assert.strictEqual(isTurnsEval(parsed), false);
      assert.ok(Array.isArray(parsed.expectedCall));
      assert.strictEqual(
        (parsed.expectedCall[0] as { functionName: string }).functionName,
        "search",
      );
    }
  });

  it("accepts nonempty turns for browser, including explicit null expectedCall", () => {
    const parsed = validateEvalCase(
      {
        name: "swatch",
        turns: [
          { message: "Prepare ivory", expectedCall: [{ functionName: "prepare" }] },
          { message: "Just chat", expectedCall: null },
        ],
      },
      0,
      "browser",
    );
    assert.strictEqual(isTurnsEval(parsed), true);
    assert.strictEqual(parsed.turns?.length, 2);
    assert.strictEqual(parsed.turns?.[1].expectedCall, null);
    assert.deepStrictEqual(parsed.messages, []);
    assert.strictEqual(parsed.expectedCall, null);
  });

  it("rejects mixed turns and legacy fields", () => {
    assert.throws(
      () =>
        validateEvalCase(
          {
            turns: [{ message: "Hi", expectedCall: null }],
            messages: [{ role: "user", type: "message", content: "Hi" }],
            expectedCall: null,
          },
          0,
          "browser",
        ),
      /not both/,
    );
  });

  it("rejects empty turns, blank messages, and missing expectedCall", () => {
    assert.throws(() => validateEvalCase({ turns: [] }, 0, "browser"), /nonempty/);
    assert.throws(
      () => validateEvalCase({ turns: [{ message: "  ", expectedCall: null }] }, 0, "browser"),
      /non-empty string/,
    );
    assert.throws(
      () => validateEvalCase({ turns: [{ message: "Hi" }] }, 0, "browser"),
      /expectedCall is required/,
    );
  });

  it("rejects turns for local and smoke with an actionable command hint", () => {
    const turnsCase = {
      name: "multi",
      turns: [{ message: "Hi", expectedCall: null }],
    };
    assert.throws(() => validateEvalCase(turnsCase, 0, "local"), /only supported by the browser/);
    assert.throws(() => validateEvalCase(turnsCase, 0, "smoke"), /smoke/);
  });

  it("validateEvals maps every case", () => {
    const cases = validateEvals(
      [
        {
          name: "a",
          messages: [{ role: "user", type: "message", content: "x" }],
          expectedCall: null,
        },
      ],
      "local",
    );
    assert.strictEqual(cases.length, 1);
    assert.throws(() => validateEvals({ not: "array" }, "browser"), /JSON array/);
  });

  it("treats turns: undefined on a legacy case as legacy rather than mixed", () => {
    const parsed = validateEvalCase(
      {
        name: "legacy-with-undefined-turns",
        turns: undefined,
        messages: [{ role: "user", type: "message", content: "Hi" }],
        expectedCall: [{ functionName: "search" }],
      },
      0,
      "browser",
    );
    assert.strictEqual(isTurnsEval(parsed), false);
    assert.strictEqual(parsed.messages.length, 1);
  });

  it("validates expectedCall nodes recursively and rejects typos or ambiguous nodes", () => {
    const valid = validateEvalCase(
      {
        name: "nested-expected-call",
        turns: [
          {
            message: "Do both",
            expectedCall: [
              {
                unordered: [
                  { functionName: "prepare", arguments: { color: "ivory" } },
                  { ordered: [{ functionName: "apply" }] },
                ],
              },
            ],
          },
        ],
      },
      0,
      "browser",
    );
    assert.strictEqual(valid.turns?.length, 1);

    assert.throws(
      () =>
        validateEvalCase(
          {
            name: "typo-node",
            turns: [{ message: "Hi", expectedCall: [{ name: "prepare" }] }],
          },
          0,
          "browser",
        ),
      /exactly one of "functionName", "ordered", or "unordered"/,
    );

    assert.throws(
      () =>
        validateEvalCase(
          {
            name: "ambiguous-node",
            turns: [
              {
                message: "Hi",
                expectedCall: [{ functionName: "prepare", ordered: [] }],
              },
            ],
          },
          0,
          "browser",
        ),
      /exactly one of "functionName", "ordered", or "unordered"/,
    );

    assert.throws(
      () =>
        validateEvalCase(
          {
            name: "bad-nested-child",
            messages: [{ role: "user", type: "message", content: "Hi" }],
            expectedCall: [{ unordered: [{ functionName: "   " }] }],
          },
          0,
          "local",
        ),
      /functionName must be a non-empty string/,
    );
  });

  it("validates optional common case fields strictly", () => {
    const base = {
      name: "opts",
      turns: [{ message: "Hi", expectedCall: null }],
    };

    const valid = validateEvalCase(
      {
        ...base,
        context: { today: "2026-09-30" },
        systemPrompt: "Be concise.",
        forbiddenTools: ["danger"],
        matchMode: "prefix",
        maxCalls: 3,
        mocks: { search: { items: [] } },
      },
      0,
      "browser",
    );
    assert.strictEqual(valid.matchMode, "prefix");
    assert.strictEqual(valid.maxCalls, 3);
    assert.deepStrictEqual(valid.forbiddenTools, ["danger"]);

    assert.throws(
      () => validateEvalCase({ ...base, matchMode: "fuzzy" }, 0, "browser"),
      /"matchMode" must be "exact" or "prefix"/,
    );
    assert.throws(
      () => validateEvalCase({ ...base, maxCalls: -1 }, 0, "browser"),
      /"maxCalls" must be a non-negative integer/,
    );
    assert.throws(
      () => validateEvalCase({ ...base, maxCalls: 1.5 }, 0, "browser"),
      /"maxCalls" must be a non-negative integer/,
    );
    assert.throws(
      () => validateEvalCase({ ...base, forbiddenTools: "danger" }, 0, "browser"),
      /"forbiddenTools" must be an array of non-empty strings/,
    );
    assert.throws(
      () => validateEvalCase({ ...base, forbiddenTools: ["ok", ""] }, 0, "browser"),
      /"forbiddenTools" must be an array of non-empty strings/,
    );
    assert.throws(
      () => validateEvalCase({ ...base, mocks: ["not", "object"] }, 0, "browser"),
      /"mocks" must be a plain object/,
    );
    assert.throws(
      () => validateEvalCase({ ...base, context: "not-object" }, 0, "browser"),
      /"context" must be an object/,
    );
  });
});
