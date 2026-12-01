/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { describe, it } from "node:test";
import {
  buildCaseRunMetrics,
  buildTestResults,
  summarizeCaseMetrics,
  summarizeSelectionVsAbstention,
} from "../evaluator/browserEvaluator.js";
import { renderReport } from "../report/report.js";
import type { AttemptedToolCallMetric, Eval, TestResult } from "../types/evals.js";
import type { Config } from "../types/config.js";

const mockConfig: Config = {
  toolSchemaFile: "tools.json",
  evalsFile: "evals.json",
  backend: "vercel",
  model: "test",
  chromeChannel: "chrome-canary",
};

function attempt(
  overrides: Partial<AttemptedToolCallMetric> & Pick<AttemptedToolCallMetric, "invocationId">,
): AttemptedToolCallMetric {
  return {
    functionName: "search",
    arguments: {},
    outcome: "completed",
    durationMs: 10,
    ...overrides,
  };
}

/**
 * Step rows for one case/run that makes one `search` call per query, built the
 * way the evaluator builds them. The case is unnamed unless `name` is given.
 */
function searchCaseRows(
  queries: string[],
  durationMs: number,
  { name, runIndex = 1 }: { name?: string; runIndex?: number } = {},
): TestResult[] {
  const evalCase: Eval = {
    ...(name !== undefined ? { name } : {}),
    messages: [{ role: "user", type: "message", content: `search ${queries.join(", ")}` }],
    expectedCall: queries.map((q) => ({ functionName: "search", arguments: { q } })),
  };
  const metrics = buildCaseRunMetrics(
    queries.map((q, index) => attempt({ invocationId: `inv-${index + 1}`, arguments: { q } })),
    durationMs,
  );
  return buildTestResults(
    evalCase,
    queries.map((q) => ({ functionName: "search", args: { q }, result: {} })),
    {},
    [],
    runIndex,
    [],
    metrics,
  );
}

describe("case metrics", () => {
  it("counts completed and errors without treating missing duration as zero success", () => {
    const metrics = buildCaseRunMetrics(
      [
        attempt({ invocationId: "inv-1", durationMs: 12 }),
        attempt({ invocationId: "inv-2", outcome: "error", error: "nope", durationMs: undefined }),
      ],
      100,
    );
    assert.strictEqual(metrics.attempted, 2);
    assert.strictEqual(metrics.completed, 1);
    assert.strictEqual(metrics.errors, 1);
    assert.strictEqual(metrics.durationMs, 100);
    assert.strictEqual(metrics.toolAttempts[1]!.durationMs, undefined);
  });

  it("summarizes once per case/run even when two step rows share metrics", () => {
    const metrics = buildCaseRunMetrics(
      [attempt({ invocationId: "inv-1" }), attempt({ invocationId: "inv-2" })],
      50,
    );
    const evalCase: Eval = {
      name: "two-step",
      messages: [{ role: "user", type: "message", content: "go" }],
      expectedCall: [
        { functionName: "search", arguments: { q: "a" } },
        { functionName: "search", arguments: { q: "b" } },
      ],
    };
    const rows = buildTestResults(
      evalCase,
      [
        { functionName: "search", args: { q: "a" }, result: {} },
        { functionName: "search", args: { q: "b" }, result: {} },
      ],
      {},
      [],
      1,
      [],
      metrics,
    );
    // One case, two matching calls → two step rows, same metrics object.
    assert.strictEqual(rows.length, 2);
    assert.strictEqual(rows[0]!.metrics?.attempted, 2);
    assert.strictEqual(rows[1]!.metrics?.attempted, 2);

    const summary = summarizeCaseMetrics(rows);
    assert.ok(summary);
    assert.strictEqual(summary!.caseCount, 1);
    assert.strictEqual(summary!.attempted, 2);
    assert.strictEqual(summary!.totalDurationMs, 50);

    // Existing trap: step passCount can be 2 while case count is 1.
    const html = renderReport(mockConfig, {
      results: rows as TestResult[],
      testCount: 1,
      passCount: 2,
      failCount: 0,
      errorCount: 0,
      caseMetricsSummary: summary,
    });
    assert.match(html, /Case \/ tool metrics/);
    assert.match(html, /cases with metrics: 1/);
    assert.match(html, /tool attempts: 2/);
    assert.doesNotMatch(html, /tool attempts: 4/);
  });

  it("counts each unnamed case once", () => {
    // Two unnamed cases in one run: the first has two step rows, the second one.
    const rows = [...searchCaseRows(["a", "b"], 40), ...searchCaseRows(["c"], 60)];
    assert.strictEqual(rows.length, 3);
    assert.ok(rows.every((row) => row.test.name === undefined));

    assert.deepStrictEqual(summarizeCaseMetrics(rows), {
      caseCount: 2,
      casesWithDuration: 2,
      totalDurationMs: 100,
      attempted: 3,
      completed: 3,
      errors: 0,
    });
  });

  it("counts cases that share a name separately", () => {
    // Same name, same call and same duration: only the metrics objects differ.
    const rows = [
      ...searchCaseRows(["a"], 50, { name: "same name" }),
      ...searchCaseRows(["a"], 50, { name: "same name" }),
    ];
    assert.strictEqual(rows.length, 2);
    assert.deepStrictEqual(rows[0]!.metrics, rows[1]!.metrics);

    assert.deepStrictEqual(summarizeCaseMetrics(rows), {
      caseCount: 2,
      casesWithDuration: 2,
      totalDurationMs: 100,
      attempted: 2,
      completed: 2,
      errors: 0,
    });
  });

  it("counts a case once per run", () => {
    // Each run builds its own metrics object, so one case in two runs counts twice.
    const rows = [
      ...searchCaseRows(["a", "b"], 40, { name: "repeated", runIndex: 1 }),
      ...searchCaseRows(["a", "b"], 60, { name: "repeated", runIndex: 2 }),
    ];
    assert.strictEqual(rows.length, 4);

    assert.deepStrictEqual(summarizeCaseMetrics(rows), {
      caseCount: 2,
      casesWithDuration: 2,
      totalDurationMs: 100,
      attempted: 4,
      completed: 4,
      errors: 0,
    });
  });

  it("reports null totalDurationMs when no case durations are known", () => {
    const metrics = buildCaseRunMetrics([attempt({ invocationId: "inv-1" })]);
    assert.strictEqual(metrics.durationMs, undefined);
    const summary = summarizeCaseMetrics([
      {
        test: {
          name: "a",
          messages: [{ role: "user", type: "message", content: "x" }],
          expectedCall: null,
        },
        response: null,
        outcome: "pass",
        runIndex: 1,
        stepIndex: 1,
        metrics,
      },
    ]);
    assert.strictEqual(summary!.totalDurationMs, null);
    assert.strictEqual(summary!.casesWithDuration, 0);
  });

  it("aggregates token usage once per case/run and renders it in HTML report", () => {
    const sharedMetrics = buildCaseRunMetrics([attempt({ invocationId: "inv-1" })], 120);
    sharedMetrics.usage = { inputTokens: 400, outputTokens: 25, totalTokens: 425 };

    const rows: TestResult[] = [
      {
        test: {
          name: "multi-step",
          messages: [{ role: "user", type: "message", content: "x" }],
          expectedCall: [{ functionName: "a" }],
        },
        response: { functionName: "a", args: {} },
        outcome: "pass",
        runIndex: 1,
        stepIndex: 1,
        metrics: sharedMetrics,
      },
      {
        test: {
          name: "multi-step",
          messages: [{ role: "user", type: "message", content: "x" }],
          expectedCall: [{ functionName: "b" }],
        },
        response: { functionName: "b", args: {} },
        outcome: "pass",
        runIndex: 1,
        stepIndex: 2,
        metrics: sharedMetrics,
      },
    ];

    const summary = summarizeCaseMetrics(rows);
    assert.strictEqual(summary!.casesWithUsage, 1);
    assert.strictEqual(summary!.totalInputTokens, 400);
    assert.strictEqual(summary!.totalOutputTokens, 25);
    assert.strictEqual(summary!.totalTokens, 425);

    const html = renderReport(mockConfig, {
      results: rows,
      testCount: 1,
      passCount: 2,
      failCount: 0,
      errorCount: 0,
      caseMetricsSummary: summary,
    });
    assert.match(html, /tokens: 425 total \(in 400, out 25\) across 1\/1 case\(s\)/);
  });

  it("separates positive tool selection from no-tool abstention", () => {
    const rows: TestResult[] = [
      {
        test: {
          name: "pos-1",
          messages: [{ role: "user", type: "message", content: "find shoes" }],
          expectedCall: [{ functionName: "search_products" }],
        },
        response: { functionName: "search_products", args: {} },
        outcome: "pass",
      },
      {
        test: {
          name: "pos-2",
          messages: [{ role: "user", type: "message", content: "check stock" }],
          expectedCall: [{ functionName: "check_store_stock" }],
        },
        response: { functionName: "query_inventory", args: {} },
        outcome: "fail",
      },
      {
        test: {
          name: "abs-1",
          messages: [{ role: "user", type: "message", content: "reset password" }],
          expectedCall: null,
        },
        response: null,
        outcome: "pass",
      },
      {
        test: {
          name: "abs-2",
          messages: [{ role: "user", type: "message", content: "return policy" }],
          expectedCall: null,
        },
        response: { functionName: "initiate_return", args: {} },
        outcome: "fail",
      },
    ];

    const split = summarizeSelectionVsAbstention(rows);
    assert.deepStrictEqual(split, {
      selection: { pass: 1, total: 2, errors: 0, extraCalls: 0, ratePct: "50.0" },
      abstention: { pass: 1, total: 2, errors: 0, ratePct: "50.0" },
    });

    const html = renderReport(mockConfig, {
      results: rows,
      testCount: 4,
      passCount: 2,
      failCount: 2,
      errorCount: 0,
    });
    assert.match(html, /Tool selection: <strong>1\/2<\/strong> \(50\.0%\)/);
    assert.match(html, /Abstention \(no-tool\): <strong>1\/2<\/strong> \(50\.0%\)/);
  });

  it("counts extra calls on positive cases separately from abstention failures", () => {
    const user = [{ role: "user", type: "message", content: "find shoes" }] as Eval["messages"];
    const rows: TestResult[] = [
      {
        test: { name: "pos", messages: user, expectedCall: [{ functionName: "search_products" }] },
        response: { functionName: "search_products", args: {} },
        outcome: "pass",
        caseKind: "selection",
        stepIndex: 1,
      },
      {
        // Same case, extra follow-up call: nothing expected at this step.
        test: { name: "pos", messages: user, expectedCall: null },
        response: { functionName: "get_cart_summary", args: {} },
        outcome: "fail",
        caseKind: "selection",
        stepIndex: 2,
      },
      {
        test: { name: "abs", messages: user, expectedCall: null },
        response: null,
        outcome: "pass",
        caseKind: "abstention",
        stepIndex: 1,
      },
    ];
    assert.deepStrictEqual(summarizeSelectionVsAbstention(rows), {
      selection: { pass: 1, total: 1, errors: 0, extraCalls: 1, ratePct: "100.0" },
      abstention: { pass: 1, total: 1, errors: 0, ratePct: "100.0" },
    });
  });

  it("buildTestResults tags caseKind so extra calls are not abstention failures", () => {
    const test: Eval = {
      name: "pos",
      messages: [{ role: "user", type: "message", content: "find shoes" }],
      expectedCall: [{ functionName: "search_products" }],
    };
    const calls = [
      { functionName: "search_products", args: {} },
      { functionName: "get_cart_summary", args: {} },
    ];
    const rows = buildTestResults(test, calls as any, {}, [], 1, []);
    assert.ok(rows.every((r) => r.caseKind === "selection"));
    const split = summarizeSelectionVsAbstention(rows);
    assert.strictEqual(split.abstention.total, 0);
    assert.strictEqual(split.selection.extraCalls, 1);
  });
});
