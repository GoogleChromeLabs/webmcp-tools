/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import chalk from "chalk";
import { WebmcpConfig } from "../types/config.js";
import {
  AttemptedToolCallMetric,
  BrowserConsoleError,
  CaseMetricsSummary,
  CaseRunMetrics,
  Eval,
  TestResult,
  TestResults,
} from "../types/evals.js";
import { ToolCall } from "../types/tools.js";
import { countExpectedCalls, evaluateExecutionTrajectory } from "../utils.js";

import { Backend, RunEvent } from "../backends/index.js";
import {
  Browser,
  BrowserPage,
  BrowserToolRegistry,
  launchBrowser,
  PUPPETEER_FLAGS,
} from "./browser.js";
import { logger } from "../utils/logger.js";

/** Build case metrics from registry attempts + optional case wall-clock. */
export function buildCaseRunMetrics(
  toolAttempts: readonly AttemptedToolCallMetric[],
  durationMs?: number,
): CaseRunMetrics {
  let completed = 0;
  let errors = 0;
  for (const attempt of toolAttempts) {
    if (attempt.outcome === "completed") completed += 1;
    else errors += 1;
  }
  return {
    ...(durationMs !== undefined ? { durationMs } : {}),
    toolAttempts: toolAttempts.map((a) => ({ ...a })),
    attempted: toolAttempts.length,
    completed,
    errors,
  };
}

/**
 * Aggregate metrics once per case/run (first step row that carries metrics).
 * Never use trajectory-step `passCount` as a case-success numerator.
 *
 * A case/run is recognized by the identity of its `CaseRunMetrics` object,
 * which all of its step rows share. `Eval.name` cannot be the key: it is
 * optional and need not be unique. Rows parsed back from JSON, or deep-copied
 * one row at a time, no longer share the object, and each step row then
 * counts as a case/run: pass the rows as they were built.
 */
export function summarizeCaseMetrics(results: TestResult[]): CaseMetricsSummary | undefined {
  const seen = new Set<CaseRunMetrics>();
  let caseCount = 0;
  let casesWithDuration = 0;
  let totalDurationMs = 0;
  let attempted = 0;
  let completed = 0;
  let errors = 0;
  let casesWithUsage = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalTokens = 0;

  for (const result of results) {
    if (!result.metrics) continue;
    if (seen.has(result.metrics)) continue;
    seen.add(result.metrics);
    caseCount += 1;
    attempted += result.metrics.attempted;
    completed += result.metrics.completed;
    errors += result.metrics.errors;
    if (typeof result.metrics.durationMs === "number") {
      casesWithDuration += 1;
      totalDurationMs += result.metrics.durationMs;
    }
    const u = result.metrics.usage;
    if (
      u &&
      (typeof u.inputTokens === "number" ||
        typeof u.outputTokens === "number" ||
        typeof u.totalTokens === "number")
    ) {
      casesWithUsage += 1;
      totalInputTokens += u.inputTokens ?? 0;
      totalOutputTokens += u.outputTokens ?? 0;
      totalTokens += u.totalTokens ?? (u.inputTokens ?? 0) + (u.outputTokens ?? 0);
    }
  }

  if (caseCount === 0) return undefined;
  return {
    caseCount,
    casesWithDuration,
    totalDurationMs: casesWithDuration > 0 ? totalDurationMs : null,
    attempted,
    completed,
    errors,
    ...(casesWithUsage > 0
      ? { casesWithUsage, totalInputTokens, totalOutputTokens, totalTokens }
      : {}),
  };
}

export type SelectionAbstentionSummary = {
  selection: { pass: number; total: number; errors: number; extraCalls: number; ratePct: string };
  abstention: { pass: number; total: number; errors: number; ratePct: string };
};

/**
 * Separate positive tool-selection steps (`expectedCall` non-empty) from
 * no-tool abstention steps (`expectedCall` null or empty) and track unexpected
 * extra calls on positive cases separately so neither masks the other.
 *
 * Extra-call steps carry `expectedCall: null` (nothing was expected at that
 * step), so they can only be told apart from abstention failures by the parent
 * case's `caseKind`. Every producer of `TestResult` must therefore set
 * `caseKind`; the `expectedCall` fallback below only covers legacy rows and
 * cannot detect extra calls.
 */
export function summarizeSelectionVsAbstention(results: TestResult[]): SelectionAbstentionSummary {
  let selPass = 0;
  let selTotal = 0;
  let selErrors = 0;
  let extraCalls = 0;
  let absPass = 0;
  let absTotal = 0;
  let absErrors = 0;

  for (const r of results) {
    const isAbstention = r.caseKind
      ? r.caseKind === "abstention"
      : !r.test.expectedCall || r.test.expectedCall.length === 0;
    if (isAbstention) {
      if (r.outcome === "error") {
        absErrors += 1;
      } else {
        absTotal += 1;
        if (r.outcome === "pass") absPass += 1;
      }
    } else {
      const isExtraCall =
        r.outcome === "fail" && (!r.test.expectedCall || r.test.expectedCall.length === 0);
      if (isExtraCall) {
        extraCalls += 1;
      } else if (r.outcome === "error") {
        selErrors += 1;
      } else {
        selTotal += 1;
        if (r.outcome === "pass") selPass += 1;
      }
    }
  }

  return {
    selection: {
      pass: selPass,
      total: selTotal,
      errors: selErrors,
      extraCalls,
      ratePct: selTotal > 0 ? ((selPass / selTotal) * 100).toFixed(1) : "0.0",
    },
    abstention: {
      pass: absPass,
      total: absTotal,
      errors: absErrors,
      ratePct: absTotal > 0 ? ((absPass / absTotal) * 100).toFixed(1) : "0.0",
    },
  };
}

/**
 * Default `--timeout` for `browser` and `simulate`: the limit for each page navigation,
 * extension panel readiness wait, and setup call (and for the judge in `simulate`).
 */
export const DEFAULT_TIMEOUT_MS = 30_000;

export async function executeInBrowserEvals(
  tests: Array<Eval>,
  backend: Backend,
  config: WebmcpConfig,
  onEvent?: (event: RunEvent) => void,
): Promise<TestResults> {
  const runs = config.runs || 1;

  if (onEvent) {
    onEvent({
      type: "start",
      total: tests.length * runs,
      message: `Running evals using ${backend.describe()} (${runs} runs)`,
    });
  }

  let testCount = 0;
  let passCount = 0;
  let failCount = 0;
  let errorCount = 0;
  const testResults: Array<TestResult> = [];

  const browser = await launchBrowser(config.chromeChannel);
  try {
    for (let r = 0; r < runs; r++) {
      for (const test of tests) {
        testCount++;
        const results = await runSingleBrowserTest(test, browser, backend, config, r + 1);

        for (const result of results) {
          testResults.push(result);
          if (result.outcome === "pass") {
            passCount++;
          } else if (result.outcome === "fail") {
            failCount++;
          } else {
            errorCount++;
          }
          if (onEvent) {
            onEvent({ type: "progress", testCaseNumber: testCount, result });
          }
        }
      }
    }
  } finally {
    await browser.close();
  }

  const caseMetricsSummary = summarizeCaseMetrics(testResults);
  return {
    results: testResults,
    testCount,
    passCount,
    failCount,
    errorCount,
    ...(caseMetricsSummary ? { caseMetricsSummary } : {}),
  };
}

function calculateTotalSteps(tests: Array<Eval>, runs: number): number {
  const testsBaseTotal = tests.reduce((sum, test) => {
    return sum + (test.expectedCall ? countExpectedCalls(test.expectedCall) : 1);
  }, 0);
  return testsBaseTotal * runs;
}

async function runSingleBrowserTest(
  test: Eval,
  browser: Browser,
  backend: Backend,
  config: WebmcpConfig,
  runIndex: number,
): Promise<TestResult[]> {
  let page: BrowserPage | null = null;
  let registry: BrowserToolRegistry | undefined;
  let browserConsoleErrors: BrowserConsoleError[] = [];
  const caseStartedAt = performance.now();
  try {
    if (config.verbose) {
      console.log(
        chalk.cyan(
          `\n[Browser] Opening fresh page for "${test.name || "eval"}" at ${config.url}...`,
        ),
      );
    }
    page = await setupBrowserPage(browser, config.url, config.timeoutMs);
    registry = new BrowserToolRegistry(page);
    const currentTools = registry.getCurrentTools();

    if (currentTools.length === 0) {
      throw new Error(
        `WebMCP Tools are not available on ${config.url} (0 tools registered on page). Debug info: [URL="${config.url}", Channel="${config.chromeChannel || "chrome-canary"}", Flags="${PUPPETEER_FLAGS.join(" ")}"]`,
      );
    }

    const evalResult = await backend.executeInBrowserEval(test, registry);
    browserConsoleErrors = evalResult.browserConsoleErrors || [];

    if (evalResult.error) {
      throw evalResult.error;
    }

    const metrics = buildCaseRunMetrics(
      registry.getToolAttemptMetrics(),
      Math.round(performance.now() - caseStartedAt),
    );

    return buildTestResults(
      test,
      evalResult.toolCalls,
      { text: evalResult.text },
      evalResult.steps || [],
      runIndex,
      browserConsoleErrors,
      metrics,
    );
  } catch (e: any) {
    browserConsoleErrors = registry?.getBrowserConsoleErrors() || browserConsoleErrors;
    logger.warn("Error running browser test:", e);
    const metrics = buildCaseRunMetrics(
      registry?.getToolAttemptMetrics() ?? [],
      Math.round(performance.now() - caseStartedAt),
    );
    return [
      {
        test,
        response: null as any,
        outcome: "error",
        caseKind: caseKindOf(test),
        runIndex,
        stepIndex: 1,
        metrics,
        ...(browserConsoleErrors.length > 0 ? { browserConsoleErrors } : {}),
      },
    ];
  } finally {
    if (page) {
      await page.close();
    }
  }
}

async function setupBrowserPage(
  browser: Browser,
  url: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<BrowserPage> {
  const page = await browser.newPage();
  await page.goto(url, {
    waitUntil: "networkidle2",
    timeout: timeoutMs,
  });
  return page;
}

/** Whether the parent eval expects tool calls (`selection`) or none (`abstention`). */
export function caseKindOf(test: Eval): "selection" | "abstention" {
  return test.expectedCall && test.expectedCall.length > 0 ? "selection" : "abstention";
}

export function buildTestResults(
  test: Eval,
  executedCalls: ToolCall[],
  resultPayload: { text?: string },
  trajectory: any[],
  runIndex: number,
  browserConsoleErrors: BrowserConsoleError[],
  metrics?: CaseRunMetrics,
): TestResult[] {
  const testResults: TestResult[] = [];
  const caseKind = caseKindOf(test);
  const trajectories = test.expectedCall
    ? evaluateExecutionTrajectory(test.expectedCall, executedCalls)
    : evaluateExecutionTrajectory([], executedCalls);

  if (trajectories.length === 0) {
    const response: any = { text: resultPayload.text };
    testResults.push({
      test,
      response,
      outcome: "pass",
      caseKind,
      trajectory,
      ...(browserConsoleErrors.length > 0 ? { browserConsoleErrors } : {}),
      ...(metrics ? { metrics } : {}),
      runIndex,
      stepIndex: 1,
    });
  } else {
    let stepIndex = 1;
    for (const traj of trajectories) {
      const currentStepIndex = stepIndex++;
      let response: any = traj.actual;
      if (!response && executedCalls.length === 0 && resultPayload.text) {
        response = { text: resultPayload.text };
      } else if (!response) {
        response = { missing: "Did not execute this step" };
      }

      testResults.push({
        test: {
          name: test.name,
          messages: test.messages,
          expectedCall: traj.expected ? [traj.expected] : null,
        },
        response,
        outcome: traj.outcome,
        caseKind,
        trajectory,
        ...(currentStepIndex === 1 && browserConsoleErrors.length > 0
          ? { browserConsoleErrors }
          : {}),
        ...(metrics ? { metrics } : {}),
        runIndex,
        stepIndex: currentStepIndex,
      });
    }
  }
  return testResults;
}
