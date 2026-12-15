/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { describe, it } from "node:test";
import { buildTestResults } from "../evaluator/browserEvaluator.js";
import {
  buildCaseRunMetrics,
  type CaseMetricsRow,
  scoreTrajectoryMetrics,
  sumLlmMetrics,
  summarizeCaseMetrics,
  toolSuccessRate,
} from "../evaluator/caseMetrics.js";
import { evaluateExecutionTrajectory } from "../utils.js";
import { renderReport, renderWebmcpReport } from "../report/report.js";
import {
  extractTokenUsage,
  formatTokenUsage,
  normalizeTokenUsage,
  sumTokenUsages,
} from "../utils/tokenUsage.js";
import type {
  AttemptedToolCallMetric,
  CaseRunMetrics,
  Eval,
  TestResult,
  TestResults,
} from "../types/evals.js";
import type { Config, WebmcpConfig } from "../types/config.js";

const mockConfig: Config = {
  toolSchemaFile: "tools.json",
  evalsFile: "evals.json",
  backend: "vercel",
  model: "test",
  chromeChannel: "chrome-canary",
};

const mockBrowserConfig: WebmcpConfig = {
  url: "http://localhost:5173",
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

/** A tool that answered `{ success: false }`: completed, but not a success. */
function reportedFailure(invocationId: string, said: string): AttemptedToolCallMetric {
  return attempt({ invocationId, reportedFailure: said });
}

function protocolError(invocationId: string, error: string): AttemptedToolCallMetric {
  return attempt({ invocationId, outcome: "error", error });
}

function pending(
  invocationId: string,
  pendingReason: NonNullable<AttemptedToolCallMetric["pendingReason"]>,
): AttemptedToolCallMetric {
  return { invocationId, functionName: "search", arguments: {}, outcome: "pending", pendingReason };
}

/** One result row that carries the metrics of a whole case. */
function caseRow(
  name: string,
  metrics: CaseRunMetrics,
  outcome: TestResult["outcome"] = "pass",
): TestResult {
  return {
    test: {
      name,
      messages: [{ role: "user", type: "message", content: name }],
      expectedCall: null,
    },
    response: null,
    outcome,
    runIndex: 1,
    stepIndex: 1,
    metrics,
  };
}

function resultsOf(rows: TestResult[]): TestResults {
  return {
    results: rows,
    testCount: rows.length,
    passCount: rows.filter((row) => row.outcome === "pass").length,
    failCount: rows.filter((row) => row.outcome === "fail").length,
    errorCount: rows.filter((row) => row.outcome === "error").length,
    caseMetricsSummary: summarizeCaseMetrics(rows),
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
  const metrics = buildCaseRunMetrics({
    durationMs,
    toolAttempts: queries.map((q, index) =>
      attempt({ invocationId: `inv-${index + 1}`, arguments: { q } }),
    ),
  });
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
  it("counts attempts by outcome without treating a missing duration as zero", () => {
    const metrics = buildCaseRunMetrics({
      durationMs: 100,
      toolAttempts: [
        attempt({ invocationId: "inv-1", durationMs: 12 }),
        reportedFailure("inv-2", "tool reported failure: Sold out"),
        attempt({ invocationId: "inv-3", outcome: "error", error: "nope", durationMs: undefined }),
        pending("inv-4", "form-submission"),
        pending("inv-5", "no-response"),
      ],
    });
    assert.strictEqual(metrics.durationMs, 100);
    assert.strictEqual(metrics.attempted, 5);
    // Completed is about the protocol: the tool that said it failed still answered.
    assert.strictEqual(metrics.completed, 2);
    assert.strictEqual(metrics.reportedFailures, 1);
    assert.strictEqual(metrics.errors, 1);
    assert.strictEqual(metrics.pending, 2);
    assert.strictEqual(metrics.unanswered, 1);
    assert.strictEqual(metrics.toolAttempts?.[2]?.durationMs, undefined);
    assert.strictEqual(metrics.toolAttempts?.[3]?.durationMs, undefined);
  });

  it("records tool call counts without outcomes or durations when the run has no page", () => {
    const metrics = buildCaseRunMetrics({
      durationMs: 80,
      llm: { llmSteps: 2, tokenUsage: { inputTokens: 100, outputTokens: 40 } },
      toolCalls: 3,
    });
    assert.deepStrictEqual(metrics, {
      durationMs: 80,
      llmSteps: 2,
      tokenUsage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
      attempted: 3,
    });
    assert.deepStrictEqual(summarizeCaseMetrics([caseRow("local case", metrics)]), {
      caseCount: 1,
      casesWithDuration: 1,
      totalDurationMs: 80,
      casesWithLlmSteps: 1,
      totalLlmSteps: 2,
      casesWithTokenUsage: 1,
      tokenUsage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
      casesWithToolAttempts: 1,
      attempted: 3,
    });
  });

  it("omits outcome fields when mixing rows with page outcomes and count-only rows", () => {
    const withPage = buildCaseRunMetrics({
      durationMs: 100,
      toolAttempts: [attempt({ invocationId: "inv-1" })],
    });
    const countOnly = buildCaseRunMetrics({ durationMs: 50, toolCalls: 2 });
    const summary = summarizeCaseMetrics([
      caseRow("page case", withPage),
      caseRow("count-only case", countOnly),
    ]);
    assert.deepStrictEqual(summary, {
      caseCount: 2,
      casesWithDuration: 2,
      totalDurationMs: 150,
      casesWithToolAttempts: 2,
      attempted: 3,
    });
  });

  it("keeps the state a running call had when the case ended", () => {
    const running = pending("inv-1", "no-response");
    const metrics = buildCaseRunMetrics({ toolAttempts: [running] });

    // The call answers after the case is over.
    Object.assign(running, { outcome: "completed", durationMs: 9000 });
    delete running.pendingReason;

    assert.deepStrictEqual(metrics.toolAttempts, [pending("inv-1", "no-response")]);
    assert.strictEqual(metrics.pending, 1);
    assert.strictEqual(metrics.unanswered, 1);
  });

  it("summarizes once per case/run even when two step rows share metrics", () => {
    const rows = searchCaseRows(["a", "b"], 50, { name: "two-step" });
    // One case, two matching calls → two step rows, same metrics object.
    assert.strictEqual(rows.length, 2);
    assert.strictEqual(rows[0]!.metrics, rows[1]!.metrics);
    assert.strictEqual(rows[0]!.metrics?.attempted, 2);

    const summary = summarizeCaseMetrics(rows);
    assert.ok(summary);
    assert.strictEqual(summary.caseCount, 1);
    assert.strictEqual(summary.attempted, 2);
    assert.strictEqual(summary.totalDurationMs, 50);

    // Existing trap: step passCount can be 2 while case count is 1.
    const html = renderWebmcpReport(mockBrowserConfig, {
      results: rows,
      testCount: 1,
      passCount: 2,
      failCount: 0,
      errorCount: 0,
      caseMetricsSummary: summary,
    });
    assert.match(html, /Case \/ tool metrics/);
    assert.match(html, /case runs: 1</);
    assert.match(html, /tool calls: 2 \(succeeded 2, errors 0\)/);
    assert.doesNotMatch(html, /tool calls: 4/);
    // Two step rows, one case run: one "Case metrics" box.
    assert.strictEqual(html.split(">Case metrics</h4>").length - 1, 1);
  });

  it("counts each unnamed case once", () => {
    // Two unnamed cases in one run: the first has two step rows, the second one.
    const rows = [...searchCaseRows(["a", "b"], 40), ...searchCaseRows(["c"], 60)];
    assert.strictEqual(rows.length, 3);
    assert.ok(rows.every((row) => row.test.name === undefined));

    const summary = summarizeCaseMetrics(rows);
    assert.strictEqual(summary?.caseCount, 2);
    assert.strictEqual(summary?.casesWithDuration, 2);
    assert.strictEqual(summary?.totalDurationMs, 100);
    assert.strictEqual(summary?.attempted, 3);
    assert.strictEqual(summary?.completed, 3);
  });

  it("counts cases that share a name separately", () => {
    // Same name, same call and same duration: only the metrics objects differ.
    const rows = [
      ...searchCaseRows(["a"], 50, { name: "same name" }),
      ...searchCaseRows(["a"], 50, { name: "same name" }),
    ];
    assert.strictEqual(rows.length, 2);
    assert.deepStrictEqual(rows[0]!.metrics, rows[1]!.metrics);

    const summary = summarizeCaseMetrics(rows);
    assert.strictEqual(summary?.caseCount, 2);
    assert.strictEqual(summary?.totalDurationMs, 100);
    assert.strictEqual(summary?.attempted, 2);
  });

  it("counts a case once per run", () => {
    // Each run builds its own metrics object, so one case in two runs counts twice.
    const rows = [
      ...searchCaseRows(["a", "b"], 40, { name: "repeated", runIndex: 1 }),
      ...searchCaseRows(["a", "b"], 60, { name: "repeated", runIndex: 2 }),
    ];
    assert.strictEqual(rows.length, 4);

    const summary = summarizeCaseMetrics(rows);
    assert.strictEqual(summary?.caseCount, 2);
    assert.strictEqual(summary?.totalDurationMs, 100);
    assert.strictEqual(summary?.attempted, 4);
    // One tool, called in both case runs.
    assert.strictEqual(summary?.toolBreakdown?.[0]?.caseCount, 2);
  });

  it("reports null totalDurationMs when no case durations are known", () => {
    const metrics = buildCaseRunMetrics({ toolAttempts: [attempt({ invocationId: "inv-1" })] });
    assert.strictEqual(metrics.durationMs, undefined);
    const summary = summarizeCaseMetrics([caseRow("a", metrics)]);
    assert.strictEqual(summary?.totalDurationMs, null);
    assert.strictEqual(summary?.casesWithDuration, 0);
  });

  it("returns no rollup when no row carries metrics", () => {
    assert.strictEqual(summarizeCaseMetrics([{ outcome: "pass" }]), undefined);
    assert.strictEqual(summarizeCaseMetrics([]), undefined);
  });
});

describe("token usage", () => {
  it("takes a run's token usage from its steps, and from the SDK total only without step usages", () => {
    const steps = [
      { inputTokens: 60, outputTokens: 10, totalTokens: 70 },
      { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
    ];
    assert.deepStrictEqual(extractTokenUsage({ totalTokens: 999 }, steps), {
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
    });
    // A step that reported no usage: the SDK total counts it as zero, the step sum does not.
    assert.strictEqual(extractTokenUsage(steps[0], [steps[0], {}]), undefined);
    assert.deepStrictEqual(extractTokenUsage(steps[0], []), steps[0]);
    assert.deepStrictEqual(extractTokenUsage(steps[0], [undefined, null]), steps[0]);
    assert.strictEqual(extractTokenUsage(undefined, []), undefined);
  });

  it("does not trust a total the SDK derived from a missing count", () => {
    // What the SDK gives for a step that reported output tokens only: it counts the
    // missing input as zero, so its total of 30 is not the step's total.
    const outputOnly = { outputTokens: 30, totalTokens: 30 };
    assert.deepStrictEqual(
      extractTokenUsage(undefined, [
        { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        outputOnly,
      ]),
      { outputTokens: 50 },
    );
    assert.deepStrictEqual(extractTokenUsage(outputOnly, []), { outputTokens: 30 });

    // The same for a step that reported input tokens only.
    assert.deepStrictEqual(
      extractTokenUsage(undefined, [
        { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        { inputTokens: 150, totalTokens: 150 },
      ]),
      { inputTokens: 250 },
    );
  });

  it("normalizes, extracts, and formats token usage without coercing missing values", () => {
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

  it("sums a count only when every snapshot has it", () => {
    assert.deepStrictEqual(
      sumTokenUsages([
        { inputTokens: 100, outputTokens: 40 },
        { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
      ]),
      { inputTokens: 160, outputTokens: 60, totalTokens: 220 },
    );
    // A provider that left out its prompt count: only the output can be added up. A total
    // of 324 next to an output of 348 would be smaller than its own part.
    assert.deepStrictEqual(
      sumTokenUsages([
        { inputTokens: 26, outputTokens: 298, totalTokens: 324 },
        { outputTokens: 50 },
      ]),
      { outputTokens: 348 },
    );
    assert.deepStrictEqual(
      sumTokenUsages([
        { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
        { inputTokens: 60 },
      ]),
      { inputTokens: 160 },
    );
    assert.strictEqual(sumTokenUsages([{ inputTokens: 10 }, { totalTokens: 25 }]), undefined);
  });

  it("skips snapshots that were not measured, but not ones that measured nothing", () => {
    assert.deepStrictEqual(sumTokenUsages([{ inputTokens: 10 }, undefined, null]), {
      inputTokens: 10,
    });
    assert.strictEqual(sumTokenUsages([undefined, null]), undefined);
    assert.strictEqual(sumTokenUsages([]), undefined);
    // A request whose provider reported no usage makes the total unknown.
    assert.strictEqual(sumTokenUsages([{ inputTokens: 10 }, {}]), undefined);
  });

  it("sums the LLM steps and token usage of the parts of a case", () => {
    assert.deepStrictEqual(
      sumLlmMetrics([
        { llmSteps: 2, tokenUsage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } },
        // A turn that broke before its first step finished.
        { llmSteps: 0 },
        { llmSteps: 1, tokenUsage: { inputTokens: 50, outputTokens: 5, totalTokens: 55 } },
      ]),
      { llmSteps: 3, tokenUsage: { inputTokens: 150, outputTokens: 25, totalTokens: 175 } },
    );
    // A turn whose steps finished without reported usage: 120 would look like the
    // total of all three steps, so there is no token usage at all.
    assert.deepStrictEqual(
      sumLlmMetrics([
        { llmSteps: 2, tokenUsage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } },
        { llmSteps: 1 },
      ]),
      { llmSteps: 3 },
    );
    // Turns taken by an extension report neither.
    assert.deepStrictEqual(sumLlmMetrics([{}, {}]), {});
    assert.deepStrictEqual(sumLlmMetrics([]), {});
  });
});

describe("case metrics rollup", () => {
  it("rolls up LLM steps and token usage across the cases that report them", () => {
    const m1 = buildCaseRunMetrics({
      durationMs: 120,
      llm: { llmSteps: 2, tokenUsage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 } },
      toolAttempts: [attempt({ invocationId: "inv-1" })],
    });
    const m2 = buildCaseRunMetrics({
      durationMs: 80,
      llm: { llmSteps: 1, tokenUsage: { inputTokens: 60, outputTokens: 20 } },
      toolAttempts: [attempt({ invocationId: "inv-1", durationMs: 30 })],
    });
    const m3 = buildCaseRunMetrics({
      durationMs: 50,
      toolAttempts: [attempt({ invocationId: "inv-1", functionName: "book" })],
    });

    assert.strictEqual(m1.llmSteps, 2);
    assert.deepStrictEqual(m1.tokenUsage, { inputTokens: 100, outputTokens: 40, totalTokens: 140 });
    assert.deepStrictEqual(m2.tokenUsage, { inputTokens: 60, outputTokens: 20, totalTokens: 80 });
    assert.strictEqual(m3.llmSteps, undefined);
    assert.strictEqual(m3.tokenUsage, undefined);

    const rows = [caseRow("c1", m1), caseRow("c2", m2), caseRow("c3", m3)];
    const summary = summarizeCaseMetrics(rows);
    assert.deepStrictEqual(summary, {
      caseCount: 3,
      casesWithDuration: 3,
      totalDurationMs: 250,
      casesWithLlmSteps: 2,
      totalLlmSteps: 3,
      casesWithTokenUsage: 2,
      tokenUsage: { inputTokens: 160, outputTokens: 60, totalTokens: 220 },
      casesWithToolAttempts: 3,
      attempted: 3,
      completed: 3,
      errors: 0,
      reportedFailures: 0,
      pending: 0,
      unanswered: 0,
      toolSuccessRate: 1,
      toolBreakdown: [
        {
          functionName: "book",
          attempted: 1,
          completed: 1,
          errors: 0,
          reportedFailures: 0,
          pending: 0,
          unanswered: 0,
          successRate: 1,
          caseCount: 1,
          attemptsWithDuration: 1,
          totalDurationMs: 10,
          maxDurationMs: 10,
        },
        {
          functionName: "search",
          attempted: 2,
          completed: 2,
          errors: 0,
          reportedFailures: 0,
          pending: 0,
          unanswered: 0,
          successRate: 1,
          caseCount: 2,
          attemptsWithDuration: 2,
          totalDurationMs: 40,
          maxDurationMs: 30,
        },
      ],
    });

    const html = renderWebmcpReport(mockBrowserConfig, { ...resultsOf(rows) });
    assert.match(html, /case duration: total 250 ms, average 83 ms \(3\/3 case runs\)/);
    assert.match(html, /LLM steps: total 3, average 1\.5 \(2\/3 case runs\)/);
    assert.match(html, /tokens: total 220 \(in 160 \/ out 60\), average 110 \(2\/3 case runs\)/);
    assert.match(html, /LLM steps: 2 · tokens: 140 \(in 100 \/ out 40\)/);
  });

  it("does not report a token total smaller than its parts when one case has partial usage", () => {
    const full = buildCaseRunMetrics({
      llm: { llmSteps: 1, tokenUsage: { inputTokens: 26, outputTokens: 298, totalTokens: 324 } },
    });
    const noPromptCount = buildCaseRunMetrics({
      llm: { llmSteps: 1, tokenUsage: { outputTokens: 50 } },
    });
    const rows = [caseRow("full usage", full), caseRow("no prompt count", noPromptCount)];

    const summary = summarizeCaseMetrics(rows);
    assert.strictEqual(summary?.casesWithTokenUsage, 2);
    assert.deepStrictEqual(summary?.tokenUsage, { outputTokens: 348 });

    const html = renderReport(mockConfig, resultsOf(rows));
    assert.match(html, /tokens: out 348 \(2\/2 case runs\)/);
    // The one case that reported a total still shows it; the rollup does not present it as the total.
    assert.match(html, /tokens: 324 \(in 26 \/ out 298\)/);
    assert.doesNotMatch(html, /tokens: total/);
  });

  it("gives the tool success rate over the attempts that finished", () => {
    assert.strictEqual(toolSuccessRate({ completed: 3, errors: 1, reportedFailures: 1 }), 0.5);
    assert.strictEqual(toolSuccessRate({ completed: 2, errors: 0, reportedFailures: 0 }), 1);
    assert.strictEqual(toolSuccessRate({ completed: 1, errors: 0, reportedFailures: 1 }), 0);
    // Nothing finished, so there is no rate: not 0%, and not 100%.
    assert.strictEqual(toolSuccessRate({ completed: 0, errors: 0, reportedFailures: 0 }), null);

    const summary = summarizeCaseMetrics([
      caseRow(
        "mixed",
        buildCaseRunMetrics({
          toolAttempts: [
            attempt({ invocationId: "inv-1" }),
            reportedFailure("inv-2", "tool reported failure: Sold out"),
            protocolError("inv-3", "Tool execution error: boom"),
            attempt({ invocationId: "inv-4" }),
            // Pending attempts did not finish: they are in neither number.
            pending("inv-5", "form-submission"),
            pending("inv-6", "no-response"),
          ],
        }),
      ),
    ]);
    assert.strictEqual(summary?.attempted, 6);
    assert.strictEqual(summary?.completed, 3);
    assert.strictEqual(summary?.reportedFailures, 1);
    assert.strictEqual(summary?.errors, 1);
    assert.strictEqual(summary?.pending, 2);
    assert.strictEqual(summary?.unanswered, 1);
    assert.strictEqual(summary?.toolSuccessRate, 0.5);

    const onlyPending = summarizeCaseMetrics([
      caseRow("waiting", buildCaseRunMetrics({ toolAttempts: [pending("inv-1", "no-response")] })),
    ]);
    assert.strictEqual(onlyPending?.toolSuccessRate, null);
    assert.strictEqual(onlyPending?.toolBreakdown?.[0]?.successRate, null);
  });

  it("breaks attempts down per tool, sorted by name", () => {
    const first = buildCaseRunMetrics({
      toolAttempts: [
        attempt({ invocationId: "inv-1", functionName: "search", durationMs: 20 }),
        attempt({
          invocationId: "inv-2",
          functionName: "book",
          durationMs: 8000,
          reportedFailure: "tool reported failure: Sold out",
        }),
        attempt({ invocationId: "inv-3", functionName: "book", durationMs: 100 }),
      ],
    });
    const second = buildCaseRunMetrics({
      toolAttempts: [
        attempt({
          invocationId: "inv-1",
          functionName: "book",
          outcome: "error",
          error: "Tool execution error: boom",
          durationMs: undefined,
        }),
        { ...pending("inv-2", "no-response"), functionName: "checkout" },
      ],
    });

    const summary = summarizeCaseMetrics([caseRow("first", first), caseRow("second", second)]);
    assert.deepStrictEqual(summary?.toolBreakdown, [
      {
        functionName: "book",
        attempted: 3,
        completed: 2,
        errors: 1,
        reportedFailures: 1,
        pending: 0,
        unanswered: 0,
        successRate: 1 / 3,
        caseCount: 2,
        // The attempt without a duration is in neither the sum nor the maximum.
        attemptsWithDuration: 2,
        totalDurationMs: 8100,
        maxDurationMs: 8000,
        sampleFailure: "tool reported failure: Sold out",
      },
      {
        functionName: "checkout",
        attempted: 1,
        completed: 0,
        errors: 0,
        reportedFailures: 0,
        pending: 1,
        unanswered: 1,
        successRate: null,
        caseCount: 1,
        attemptsWithDuration: 0,
        totalDurationMs: null,
        maxDurationMs: null,
      },
      {
        functionName: "search",
        attempted: 1,
        completed: 1,
        errors: 0,
        reportedFailures: 0,
        pending: 0,
        unanswered: 0,
        successRate: 1,
        caseCount: 1,
        attemptsWithDuration: 1,
        totalDurationMs: 20,
        maxDurationMs: 20,
      },
    ]);
  });

  it("reports recovery only for goal-oriented runs, over the cases that got a verdict", () => {
    const failedAttempt = () =>
      buildCaseRunMetrics({
        toolAttempts: [
          reportedFailure("inv-1", "tool reported failure: Sold out"),
          attempt({ invocationId: "inv-2" }),
        ],
      });
    const cleanAttempt = () =>
      buildCaseRunMetrics({ toolAttempts: [attempt({ invocationId: "inv-1" })] });
    const rows: CaseMetricsRow[] = [
      { metrics: failedAttempt(), outcome: "pass" },
      { metrics: failedAttempt(), outcome: "fail" },
      // Never judged, so it cannot count for or against recovery.
      { metrics: failedAttempt(), outcome: "error" },
      // Nothing failed, so there was nothing to recover from.
      { metrics: cleanAttempt(), outcome: "pass" },
      // A pending attempt is not a failed one.
      {
        metrics: buildCaseRunMetrics({ toolAttempts: [pending("inv-1", "no-response")] }),
        outcome: "pass",
      },
    ];

    const goalOriented = summarizeCaseMetrics(rows, { recovery: true });
    assert.strictEqual(goalOriented?.casesWithFailedAttempts, 2);
    assert.strictEqual(goalOriented?.recoveredCases, 1);
    assert.strictEqual(goalOriented?.recoveryRate, 0.5);

    // Where a pass is a trajectory match, the number would describe the matcher.
    const trajectoryMatched = summarizeCaseMetrics(rows);
    assert.ok(trajectoryMatched);
    assert.ok(!("casesWithFailedAttempts" in trajectoryMatched));
    assert.ok(!("recoveredCases" in trajectoryMatched));
    assert.ok(!("recoveryRate" in trajectoryMatched));

    const nothingFailed = summarizeCaseMetrics([{ metrics: cleanAttempt(), outcome: "pass" }], {
      recovery: true,
    });
    assert.strictEqual(nothingFailed?.casesWithFailedAttempts, 0);
    assert.strictEqual(nothingFailed?.recoveredCases, 0);
    assert.strictEqual(nothingFailed?.recoveryRate, null);
  });
});

describe("case metrics in the HTML reports", () => {
  const llm = {
    llmSteps: 2,
    tokenUsage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
  };

  it("shows tool call outcomes in browser reports and call counts without outcomes in local reports", () => {
    const browserHtml = renderWebmcpReport(
      mockBrowserConfig,
      resultsOf([
        caseRow(
          "one case",
          buildCaseRunMetrics({
            durationMs: 120,
            llm,
            toolAttempts: [attempt({ invocationId: "inv-1" })],
          }),
        ),
      ]),
    );
    assert.match(browserHtml, /<h3[^>]*>Case \/ tool metrics<\/h3>/);
    assert.match(browserHtml, /tool calls: 1 \(succeeded 1, errors 0\)/);
    assert.match(browserHtml, /tool success rate: 100\.0% \(1 of 1 calls that finished\)/);
    assert.match(
      browserHtml,
      /duration: 120 ms · tool calls: 1 \(succeeded 1, errors 0\) · LLM steps: 2 · tokens: 140 \(in 100 \/ out 40\)/,
    );
    assert.match(browserHtml, /inv-1<\/span> search: completed \(10 ms\)/);
    assert.match(browserHtml, />Tool metrics<\/h4>/);
    assert.doesNotMatch(browserHtml, /Tools are not executed on a real page in local runs/);

    // What `local` records: tools are not executed on a real page, so only the call count is shown.
    const localHtml = renderReport(
      mockConfig,
      resultsOf([caseRow("one case", buildCaseRunMetrics({ durationMs: 80, llm, toolCalls: 1 }))]),
    );
    assert.match(localHtml, /<h3[^>]*>Case metrics<\/h3>/);
    assert.match(
      localHtml,
      /Tools are not executed on a real page in local runs, so there are no tool outcomes or durations\./,
    );
    assert.match(localHtml, /case duration: total 80 ms, average 80 ms \(1\/1 case runs\)/);
    assert.match(localHtml, /tool calls: total 1, average 1\.0 \(1\/1 case runs\)/);
    assert.match(localHtml, /LLM steps: total 2, average 2\.0 \(1\/1 case runs\)/);
    assert.match(
      localHtml,
      /tokens: total 140 \(in 100 \/ out 40\), average 140 \(1\/1 case runs\)/,
    );
    assert.match(
      localHtml,
      /duration: 80 ms · tool calls: 1 · LLM steps: 2 · tokens: 140 \(in 100 \/ out 40\)/,
    );
    assert.doesNotMatch(localHtml, /tool success rate/);
    assert.doesNotMatch(localHtml, /no tool calls recorded/);
    assert.doesNotMatch(localHtml, />Tool metrics<\/h4>/);

    // A local case where the model replied with text only (`toolCalls: 0`) still renders 0,
    // distinguishing a real zero from a missing measurement.
    const zeroCallLocalHtml = renderReport(
      mockConfig,
      resultsOf([caseRow("text only", buildCaseRunMetrics({ durationMs: 40, llm, toolCalls: 0 }))]),
    );
    assert.match(zeroCallLocalHtml, /tool calls: total 0, average 0\.0 \(1\/1 case runs\)/);
    assert.match(
      zeroCallLocalHtml,
      /duration: 40 ms · tool calls: 0 · LLM steps: 2 · tokens: 140 \(in 100 \/ out 40\)/,
    );
  });

  it("shows what failed and what was still pending", () => {
    const html = renderWebmcpReport(
      mockBrowserConfig,
      resultsOf([
        caseRow(
          "booking",
          buildCaseRunMetrics({
            durationMs: 500,
            toolAttempts: [
              attempt({ invocationId: "inv-1" }),
              {
                ...reportedFailure("inv-2", "tool reported failure: Sold out"),
                functionName: "book",
              },
              { ...protocolError("inv-3", "Tool execution error: <boom>"), functionName: "book" },
              { ...pending("inv-4", "form-submission"), functionName: "subscribe" },
              { ...pending("inv-5", "no-response"), functionName: "checkout" },
            ],
          }),
        ),
      ]),
    );

    assert.match(html, /tool calls: 5 \(succeeded 1, reported a failure 1, errors 1, pending 2\)/);
    assert.match(html, /tool success rate: 33\.3% \(1 of 3 calls that finished\)/);
    assert.match(html, /tool calls without a response: 1 \(the tool had not answered/);
    assert.match(html, /inv-2<\/span> book: completed \(10 ms\) — tool reported failure: Sold out/);
    assert.match(html, /inv-3<\/span> book: error \(10 ms\) — Tool execution error: &lt;boom&gt;/);
    assert.match(html, /inv-4<\/span> subscribe: pending — the form waits to be submitted/);
    assert.match(html, /inv-5<\/span> checkout: pending — no response before the case run ended/);
    // One example per tool that had a failed attempt.
    assert.match(html, /<li>book: tool reported failure: Sold out<\/li>/);
    assert.doesNotMatch(html, /<li>checkout: /);
  });

  it("says that nothing finished instead of giving a rate", () => {
    const html = renderWebmcpReport(
      mockBrowserConfig,
      resultsOf([
        caseRow(
          "waiting",
          buildCaseRunMetrics({ toolAttempts: [pending("inv-1", "form-submission")] }),
        ),
      ]),
    );
    assert.match(html, /tool success rate: unavailable \(no call finished\)/);
    assert.match(html, /case duration: unavailable/);
  });

  it("shows the metrics of every case when two cases share a name", () => {
    const html = renderWebmcpReport(
      mockBrowserConfig,
      resultsOf([
        ...searchCaseRows(["a"], 100, { name: "same name" }),
        ...searchCaseRows(["b"], 9000, { name: "same name" }),
      ]),
    );
    assert.match(html, /case duration: total 9100 ms/);
    assert.match(html, /duration: 100 ms · tool calls: 1/);
    // The slow case is the one a reader is looking for.
    assert.match(html, /duration: 9000 ms · tool calls: 1/);
    assert.strictEqual(html.split(">Case metrics</h4>").length - 1, 2);
  });

  it("escapes tool names and failure text, which come from the page under test", () => {
    const markup = "<img src=x onerror=alert(1)>";
    const html = renderWebmcpReport(
      mockBrowserConfig,
      resultsOf([
        caseRow(
          "hostile page",
          buildCaseRunMetrics({
            toolAttempts: [
              {
                ...reportedFailure("inv-1", `tool reported failure: ${markup}`),
                functionName: markup,
              },
              { ...protocolError("inv-2", markup), functionName: "book" },
            ],
          }),
        ),
      ]),
    );
    const escaped = "&lt;img src=x onerror=alert(1)&gt;";

    assert.ok(!html.includes(markup), "no raw markup anywhere in the report");
    // The tool table, the failure examples and the attempt list.
    assert.ok(
      html.includes(`<td class="px-2 py-1 text-left border-b border-slate-100">${escaped}</td>`),
    );
    assert.ok(html.includes(`<li>${escaped}: tool reported failure: ${escaped}</li>`));
    assert.ok(html.includes(`<li>book: ${escaped}</li>`));
    assert.ok(html.includes(`inv-2</span> book: error (10 ms) — ${escaped}`));
  });

  it("explains missing LLM metrics when an extension was the agent", () => {
    const results = resultsOf([
      caseRow(
        "extension case",
        buildCaseRunMetrics({
          durationMs: 40,
          toolAttempts: [attempt({ invocationId: "call-1" })],
        }),
      ),
    ]);
    const html = renderWebmcpReport(mockBrowserConfig, {
      ...results,
      extension: { id: "a".repeat(32), name: "WebMCP Extension" },
    });
    assert.match(html, /The extension uses its own model/);
    assert.doesNotMatch(html, /LLM steps:/);
    assert.doesNotMatch(html, /tokens:/);
    assert.doesNotMatch(renderWebmcpReport(mockBrowserConfig, results), /uses its own model/);
  });
});

describe("call efficiency and argument accuracy", () => {
  it("scores exact, extra-call, prefix-mode, and zero-call trajectories", () => {
    const expected = [
      { functionName: "search", arguments: { query: "shoes", maxPrice: { $lte: 120 } } },
    ];

    assert.deepStrictEqual(
      scoreTrajectoryMetrics(expected, [
        { functionName: "search", args: { query: "shoes", maxPrice: 99 } },
      ]),
      { callEfficiency: 1, argumentAccuracy: 1 },
    );

    // Extra call halves efficiency in exact mode while picking the best-matching call for arg accuracy.
    assert.deepStrictEqual(
      scoreTrajectoryMetrics(expected, [
        { functionName: "search", args: { query: "shoes", maxPrice: 200 } },
        { functionName: "search", args: { query: "shoes", maxPrice: 100 } },
      ]),
      { callEfficiency: 0.5, argumentAccuracy: 1 },
    );

    // Prefix mode ignores trailing calls in efficiency.
    assert.deepStrictEqual(
      scoreTrajectoryMetrics(
        expected,
        [
          { functionName: "search", args: { query: "shoes", maxPrice: 150 } },
          { functionName: "get_cart", args: {} },
        ],
        { matchMode: "prefix" },
      ),
      { callEfficiency: 1, argumentAccuracy: 0.5 },
    );

    // Expected a call, got none.
    assert.deepStrictEqual(scoreTrajectoryMetrics(expected, []), {
      callEfficiency: 0,
      argumentAccuracy: 0,
    });
  });

  it("scores no-call cases and calls without argument constraints", () => {
    assert.deepStrictEqual(scoreTrajectoryMetrics(null, []), {
      callEfficiency: 1,
      argumentAccuracy: 1,
    });
    assert.deepStrictEqual(
      scoreTrajectoryMetrics(null, [{ functionName: "search", args: { q: "x" } }]),
      { callEfficiency: 0, argumentAccuracy: 0 },
    );
    assert.deepStrictEqual(scoreTrajectoryMetrics([], []), {
      callEfficiency: 1,
      argumentAccuracy: 1,
    });

    // Unconstrained arguments count as 1/1 when the expected tool was called, 0/1 otherwise.
    assert.deepStrictEqual(
      scoreTrajectoryMetrics(
        [{ functionName: "get_cart" }],
        [{ functionName: "get_cart", args: {} }],
      ),
      { callEfficiency: 1, argumentAccuracy: 1 },
    );
    assert.deepStrictEqual(
      scoreTrajectoryMetrics([{ functionName: "get_cart" }], [{ functionName: "other", args: {} }]),
      { callEfficiency: 1, argumentAccuracy: 0 },
    );
  });

  it("handles nested ordered/unordered groups and optional expected calls", () => {
    const optionalCall = { functionName: "get_summary", optional: true };
    const expected = [
      {
        unordered: [
          { functionName: "set_crust", arguments: { crust: "thin" } },
          { functionName: "add_topping", arguments: { topping: "basil" } },
        ],
      },
      optionalCall,
    ];

    // Skipped optional does not penalize efficiency or argument accuracy.
    const withoutOptional = [
      { functionName: "add_topping", args: { topping: "basil" } },
      { functionName: "set_crust", args: { crust: "thin" } },
    ];
    const trajWithout = evaluateExecutionTrajectory(expected, withoutOptional);
    assert.deepStrictEqual(
      scoreTrajectoryMetrics(expected, withoutOptional, { trajectories: trajWithout }),
      { callEfficiency: 1, argumentAccuracy: 1 },
    );

    // Matched optional is counted in active expected calls so taking it stays 100% efficient.
    const withOptional = [...withoutOptional, { functionName: "get_summary", args: {} }];
    const trajWith = evaluateExecutionTrajectory(expected, withOptional);
    assert.deepStrictEqual(
      scoreTrajectoryMetrics(expected, withOptional, { trajectories: trajWith }),
      { callEfficiency: 1, argumentAccuracy: 1 },
    );
  });

  it("rolls up call efficiency and argument accuracy and renders them in HTML reports", () => {
    const m1 = buildCaseRunMetrics({
      durationMs: 50,
      toolCalls: 1,
      callEfficiency: 1,
      argumentAccuracy: 1,
    });
    const m2 = buildCaseRunMetrics({
      durationMs: 70,
      toolCalls: 2,
      callEfficiency: 0.5,
      argumentAccuracy: 0.5,
    });
    // Errored case omits both metrics and is not counted as zero in the mean.
    const errored = buildCaseRunMetrics({ durationMs: 20 });

    const rows = [
      caseRow("clean", m1, "pass"),
      caseRow("noisy", m2, "fail"),
      caseRow("crashed", errored, "error"),
    ];
    const summary = summarizeCaseMetrics(rows);
    assert.strictEqual(summary?.casesWithCallEfficiency, 2);
    assert.strictEqual(summary?.callEfficiency, 0.75);
    assert.strictEqual(summary?.casesWithArgumentAccuracy, 2);
    assert.strictEqual(summary?.argumentAccuracy, 0.75);

    const html = renderReport(mockConfig, resultsOf(rows));
    assert.match(html, /call efficiency: average 75\.0% \(2\/3 case runs\)/);
    assert.match(html, /argument accuracy: average 75\.0% \(2\/3 case runs\)/);
    assert.match(
      html,
      /duration: 70 ms · tool calls: 2 · call efficiency: 50\.0% · argument accuracy: 50\.0%/,
    );
    assert.match(
      html,
      /Call efficiency compares expected calls to calls made; argument accuracy is the share of expected argument fields matched\./,
    );
  });

  it("pairs actual calls 1-to-1 when the same tool is expected multiple times", () => {
    const repeatedExpected = [
      { functionName: "add_topping", arguments: { topping: "pepperoni", side: "whole" } },
      { functionName: "add_topping", arguments: { topping: "mushrooms", side: "whole" } },
    ];
    const singleActual = [
      { functionName: "add_topping", args: { topping: "pepperoni", side: "whole" } },
    ];
    const singleTraj = evaluateExecutionTrajectory(repeatedExpected, singleActual);
    // Missing second call must not reuse the first call's shared `side` field.
    assert.deepStrictEqual(
      scoreTrajectoryMetrics(repeatedExpected, singleActual, { trajectories: singleTraj }),
      { callEfficiency: 1, argumentAccuracy: 0.5 },
    );

    // Repeated unconstrained calls with only one actual call score 0.5, not 1.
    const repeatedUnconstrained = [
      { functionName: "toggle_layer" },
      { functionName: "toggle_layer" },
    ];
    assert.deepStrictEqual(
      scoreTrajectoryMetrics(repeatedUnconstrained, [{ functionName: "toggle_layer", args: {} }]),
      { callEfficiency: 1, argumentAccuracy: 0.5 },
    );

    // One matching call and one wrong call to the same tool scores 0.5.
    const sameExpected = [
      { functionName: "add_topping", arguments: { topping: "pepperoni" } },
      { functionName: "add_topping", arguments: { topping: "pepperoni" } },
    ];
    const mixedActual = [
      { functionName: "add_topping", args: { topping: "pepperoni" } },
      { functionName: "add_topping", args: { topping: "olives" } },
    ];
    const mixedTraj = evaluateExecutionTrajectory(sameExpected, mixedActual);
    assert.deepStrictEqual(
      scoreTrajectoryMetrics(sameExpected, mixedActual, { trajectories: mixedTraj }),
      { callEfficiency: 1, argumentAccuracy: 0.5 },
    );
  });

  it("excludes optional calls that failed maxCalls or forbiddenTools", () => {
    const expected = [
      { functionName: "search", arguments: { q: "shoes" } },
      { functionName: "get_summary", optional: true },
    ];
    const actual = [
      { functionName: "search", args: { q: "shoes" } },
      { functionName: "get_summary", args: {} },
    ];

    const maxCallsTraj = evaluateExecutionTrajectory(expected, actual, { maxCalls: 1 });
    assert.deepStrictEqual(
      scoreTrajectoryMetrics(expected, actual, { maxCalls: 1, trajectories: maxCallsTraj }),
      { callEfficiency: 0.5, argumentAccuracy: 1 },
    );

    const forbiddenTraj = evaluateExecutionTrajectory(expected, actual, {
      forbiddenTools: ["get_summary"],
    });
    assert.deepStrictEqual(
      scoreTrajectoryMetrics(expected, actual, { trajectories: forbiddenTraj }),
      { callEfficiency: 0.5, argumentAccuracy: 1 },
    );
  });

  it("handles prefix argument scope, open-ended empty expectations, malformed constraints, and errored rollups", () => {
    // Prefix mode must not look past the prefix window for argument accuracy.
    const prefixExpected = [{ functionName: "search", arguments: { q: "shoes", color: "red" } }];
    const prefixActual = [
      { functionName: "search", args: { q: "hats", color: "blue" } },
      { functionName: "search", args: { q: "shoes", color: "red" } },
    ];
    assert.deepStrictEqual(
      scoreTrajectoryMetrics(prefixExpected, prefixActual, { matchMode: "prefix" }),
      { callEfficiency: 1, argumentAccuracy: 0 },
    );

    // Open-ended cases with no active expected calls (`[]`, empty groups, or all-skipped
    // optionals under prefix or maxCalls) omit trajectory scores.
    assert.deepStrictEqual(
      scoreTrajectoryMetrics([], [{ functionName: "search", args: { q: "x" } }], {
        matchMode: "prefix",
      }),
      {},
    );
    assert.deepStrictEqual(
      scoreTrajectoryMetrics([], [{ functionName: "search", args: { q: "x" } }], { maxCalls: 2 }),
      {},
    );
    assert.deepStrictEqual(
      scoreTrajectoryMetrics(
        [{ functionName: "get_summary", optional: true }],
        [{ functionName: "search", args: { q: "x" } }],
        { matchMode: "prefix" },
      ),
      {},
    );
    assert.deepStrictEqual(
      scoreTrajectoryMetrics([{ unordered: [] }], [{ functionName: "search", args: { q: "x" } }], {
        maxCalls: 2,
      }),
      {},
    );

    // Invalid constraints do not crash metric scoring when trajectory matching already returned fail.
    assert.deepStrictEqual(
      scoreTrajectoryMetrics([{ functionName: "search", arguments: { $unknown: 1 } }], []),
      { callEfficiency: 0, argumentAccuracy: 0 },
    );

    // Errored cases are excluded from summary averages even if metrics were already attached.
    const erroredWithMetrics = buildCaseRunMetrics({
      durationMs: 20,
      callEfficiency: 1,
      argumentAccuracy: 1,
    });
    const summary = summarizeCaseMetrics([
      caseRow("errored after step", erroredWithMetrics, "error"),
    ]);
    assert.ok(summary);
    assert.strictEqual("callEfficiency" in summary, false);
    assert.strictEqual("argumentAccuracy" in summary, false);
  });
});
