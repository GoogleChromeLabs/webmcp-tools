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
  LlmTokenUsage,
  TestResult,
  TestResults,
} from "../types/evals.js";
import { ToolCall } from "../types/tools.js";
import { countExpectedCalls, evaluateExecutionTrajectory } from "../utils.js";
import { normalizeTokenUsage, sumTokenUsages } from "../utils/tokenUsage.js";

import { Backend, RunEvent } from "../backends/index.js";
import {
  Browser,
  BrowserPage,
  BrowserToolRegistry,
  launchBrowser,
  PUPPETEER_FLAGS,
} from "./browser.js";
import { logger } from "../utils/logger.js";

export type CaseLlmMetrics = {
  llmSteps?: number;
  tokenUsage?: LlmTokenUsage;
};

/** Build case metrics from registry attempts + optional case wall-clock and LLM usage. */
export function buildCaseRunMetrics(
  toolAttempts: readonly AttemptedToolCallMetric[],
  durationMs?: number,
  llm?: CaseLlmMetrics,
): CaseRunMetrics {
  let completed = 0;
  let errors = 0;
  for (const attempt of toolAttempts) {
    if (attempt.outcome === "completed") completed += 1;
    else errors += 1;
  }
  const llmSteps =
    typeof llm?.llmSteps === "number" && Number.isFinite(llm.llmSteps) && llm.llmSteps >= 0
      ? llm.llmSteps
      : undefined;
  const tokenUsage = normalizeTokenUsage(llm?.tokenUsage);
  return {
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(llmSteps !== undefined ? { llmSteps } : {}),
    ...(tokenUsage ? { tokenUsage } : {}),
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
  let casesWithLlmSteps = 0;
  let totalLlmSteps = 0;
  let casesWithTokenUsage = 0;
  const tokenUsages: LlmTokenUsage[] = [];
  let attempted = 0;
  let completed = 0;
  let errors = 0;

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
    if (typeof result.metrics.llmSteps === "number") {
      casesWithLlmSteps += 1;
      totalLlmSteps += result.metrics.llmSteps;
    }
    if (result.metrics.tokenUsage) {
      const normalized = normalizeTokenUsage(result.metrics.tokenUsage);
      if (normalized) {
        casesWithTokenUsage += 1;
        tokenUsages.push(normalized);
      }
    }
  }

  if (caseCount === 0) return undefined;
  const summedTokens = sumTokenUsages(tokenUsages);
  return {
    caseCount,
    casesWithDuration,
    totalDurationMs: casesWithDuration > 0 ? totalDurationMs : null,
    ...(casesWithLlmSteps > 0 ? { casesWithLlmSteps, totalLlmSteps } : {}),
    ...(casesWithTokenUsage > 0 && summedTokens
      ? { casesWithTokenUsage, tokenUsage: summedTokens }
      : {}),
    attempted,
    completed,
    errors,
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
  let llmMetrics: CaseLlmMetrics | undefined;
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
    llmMetrics = {
      ...(evalResult.steps ? { llmSteps: evalResult.steps.length } : {}),
      ...(evalResult.tokenUsage ? { tokenUsage: evalResult.tokenUsage } : {}),
    };

    if (evalResult.error) {
      throw evalResult.error;
    }

    const metrics = buildCaseRunMetrics(
      registry.getToolAttemptMetrics(),
      Math.round(performance.now() - caseStartedAt),
      llmMetrics,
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
      llmMetrics,
    );
    return [
      {
        test,
        response: null as any,
        outcome: "error",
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
  const trajectories = test.expectedCall
    ? evaluateExecutionTrajectory(test.expectedCall, executedCalls)
    : evaluateExecutionTrajectory([], executedCalls);

  if (trajectories.length === 0) {
    const response: any = { text: resultPayload.text };
    testResults.push({
      test,
      response,
      outcome: "pass",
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
