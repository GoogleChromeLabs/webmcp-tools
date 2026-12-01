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
} from "../evaluator/browserEvaluator.js";
import { renderReport } from "../report/report.js";
import {
  extractTokenUsage,
  formatTokenUsage,
  normalizeTokenUsage,
  sumTokenUsages,
} from "../utils/tokenUsage.js";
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

  it("normalizes, sums, extracts, and formats token usage without coercing missing values", () => {
    assert.strictEqual(normalizeTokenUsage(undefined), undefined);
    assert.strictEqual(
      normalizeTokenUsage({ inputTokens: -1, outputTokens: Number.NaN }),
      undefined,
    );
    assert.deepStrictEqual(normalizeTokenUsage({ inputTokens: 40, outputTokens: 10 }), {
      inputTokens: 40,
      outputTokens: 10,
      totalTokens: 50,
    });
    assert.deepStrictEqual(sumTokenUsages([{ inputTokens: 10 }, { totalTokens: 25 }, undefined]), {
      inputTokens: 10,
      totalTokens: 25,
    });
    assert.deepStrictEqual(extractTokenUsage(undefined, [{ inputTokens: 30, outputTokens: 15 }]), {
      inputTokens: 30,
      outputTokens: 15,
      totalTokens: 45,
    });
    assert.strictEqual(formatTokenUsage({ totalTokens: 90 }), "90");
    assert.strictEqual(
      formatTokenUsage({ inputTokens: 70, outputTokens: 20, totalTokens: 90 }),
      "90 (in 70 / out 20)",
    );
    assert.strictEqual(formatTokenUsage({ inputTokens: 70 }), "in 70");
    assert.strictEqual(formatTokenUsage(undefined), undefined);
  });

  it("tracks and summarizes optional LLM steps and token usage across cases without coercing missing values", () => {
    const m1 = buildCaseRunMetrics([attempt({ invocationId: "inv-1" })], 120, {
      llmSteps: 2,
      tokenUsage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
    });
    const m2 = buildCaseRunMetrics([attempt({ invocationId: "inv-2" })], 80, {
      llmSteps: 1,
      tokenUsage: { inputTokens: 60, outputTokens: 20 },
    });
    const m3 = buildCaseRunMetrics([attempt({ invocationId: "inv-3" })], 50);

    assert.strictEqual(m1.llmSteps, 2);
    assert.deepStrictEqual(m1.tokenUsage, { inputTokens: 100, outputTokens: 40, totalTokens: 140 });
    assert.deepStrictEqual(m2.tokenUsage, { inputTokens: 60, outputTokens: 20, totalTokens: 80 });
    assert.strictEqual(m3.llmSteps, undefined);
    assert.strictEqual(m3.tokenUsage, undefined);

    const makeRow = (
      name: string,
      metrics: ReturnType<typeof buildCaseRunMetrics>,
    ): TestResult => ({
      test: {
        name,
        messages: [{ role: "user", type: "message", content: name }],
        expectedCall: null,
      },
      response: null,
      outcome: "pass",
      runIndex: 1,
      stepIndex: 1,
      metrics,
    });

    const rows = [makeRow("c1", m1), makeRow("c2", m2), makeRow("c3", m3)];
    const summary = summarizeCaseMetrics(rows);
    assert.deepStrictEqual(summary, {
      caseCount: 3,
      casesWithDuration: 3,
      totalDurationMs: 250,
      casesWithLlmSteps: 2,
      totalLlmSteps: 3,
      casesWithTokenUsage: 2,
      tokenUsage: { inputTokens: 160, outputTokens: 60, totalTokens: 220 },
      attempted: 3,
      completed: 3,
      errors: 0,
    });

    const html = renderReport(mockConfig, {
      results: rows,
      testCount: 3,
      passCount: 3,
      failCount: 0,
      errorCount: 0,
      caseMetricsSummary: summary,
    });
    assert.match(html, /LLM steps: 3 across 2\/3 case\(s\)/);
    assert.match(html, /tokens: 220 \(in 160 \/ out 60\) across 2\/3 case\(s\)/);
    assert.match(html, /LLM steps: 2 · tokens: 140 \(in 100 \/ out 40\)/);
  });
});
