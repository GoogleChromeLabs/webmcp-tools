/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LanguageModel } from "ai";
import chalk from "chalk";
import type { ChromeReleaseChannel } from "puppeteer-core";
import { WebmcpConfig } from "../types/config.js";
import {
  BrowserConsoleError,
  CaseRunMetrics,
  Eval,
  EvalTermination,
  TestResult,
  TestResults,
  TrajectoryStep,
} from "../types/evals.js";
import { ToolCall } from "../types/tools.js";
import {
  countExpectedCalls,
  evaluateExecutionTrajectory,
  type TrajectoryResult,
} from "../utils.js";

import { type BrowserEvalResult, type RunEvent, runBrowserEval } from "./agentRunner.js";
import { collectSchemaProjectionsFromResults } from "./mappers.js";
import {
  Browser,
  BrowserPage,
  BrowserToolRegistry,
  launchBrowser,
  PUPPETEER_FLAGS,
} from "./browser.js";
import {
  buildCaseRunMetrics,
  type CaseLlmMetrics,
  scoreTrajectoryMetrics,
  summarizeCaseMetrics,
} from "./caseMetrics.js";
import { getModel } from "./models.js";
import type { ToolRegistry } from "./toolRegistry.js";
import { logger } from "../utils/logger.js";

/**
 * Default `--timeout` for `browser` and `simulate`: the limit for each page navigation,
 * extension panel readiness wait, and setup call (and for the judge in `simulate`).
 */
export const DEFAULT_TIMEOUT_MS = 30_000;

export type BrowserEvalDependencies = {
  launchBrowser?: (chromeChannel?: ChromeReleaseChannel) => Promise<Browser>;
  model?: LanguageModel;
  runBrowserCase?: (test: Eval, registry: ToolRegistry) => Promise<BrowserEvalResult>;
};

export async function executeInBrowserEvals(
  tests: Array<Eval>,
  config: WebmcpConfig,
  onEvent?: (event: RunEvent) => void,
  dependencies: BrowserEvalDependencies = {},
): Promise<TestResults> {
  const runs = config.runs || 1;
  const openBrowser = dependencies.launchBrowser ?? launchBrowser;
  const runCase =
    dependencies.runBrowserCase ??
    (() => {
      const model = dependencies.model ?? getModel(config);
      return (test: Eval, registry: ToolRegistry) =>
        runBrowserEval(test, registry, {
          model,
          maxSteps: config.maxSteps,
          debug: config.debug,
          timeoutMs: config.timeoutMs,
          systemPrompt: config.systemPrompt,
          today: config.today,
        });
    })();

  if (onEvent) {
    onEvent({
      type: "start",
      total: tests.length * runs,
      message: `Running evals with model: ${config.model} (${runs} runs)`,
    });
  }

  let testCount = 0;
  let passCount = 0;
  let failCount = 0;
  let errorCount = 0;
  const testResults: Array<TestResult> = [];

  const browser = await openBrowser(config.chromeChannel);
  try {
    for (let r = 0; r < runs; r++) {
      for (const test of tests) {
        testCount++;
        const results = await runSingleBrowserTest(test, browser, runCase, config, r + 1);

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
  const schemaProjections = collectSchemaProjectionsFromResults({ results: testResults });
  return {
    results: testResults,
    testCount,
    passCount,
    failCount,
    errorCount,
    ...(caseMetricsSummary ? { caseMetricsSummary } : {}),
    ...(schemaProjections.length > 0 ? { schemaProjections } : {}),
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
  runCase: (test: Eval, registry: ToolRegistry) => Promise<BrowserEvalResult>,
  config: WebmcpConfig,
  runIndex: number,
): Promise<TestResult[]> {
  let page: BrowserPage | null = null;
  let registry: BrowserToolRegistry | undefined;
  let browserConsoleErrors: BrowserConsoleError[] = [];
  let llm: CaseLlmMetrics | undefined;
  let partialTrajectory: TrajectoryStep[] | undefined;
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

    const evalResult = await runCase(test, registry);
    browserConsoleErrors = evalResult.browserConsoleErrors || [];
    llm = evalResult;
    partialTrajectory = evalResult.steps;

    if (evalResult.error) {
      throw evalResult.error;
    }

    const trajectories = evaluateExecutionTrajectory(test.expectedCall, evalResult.toolCalls, {
      forbiddenTools: test.forbiddenTools,
      matchMode: test.matchMode,
      maxCalls: test.maxCalls,
    });
    const trajectoryMetrics = scoreTrajectoryMetrics(test.expectedCall, evalResult.toolCalls, {
      matchMode: test.matchMode,
      maxCalls: test.maxCalls,
      trajectories,
    });
    const metrics = buildCaseRunMetrics({
      durationMs: Math.round(performance.now() - caseStartedAt),
      llm,
      toolAttempts: registry.getToolAttemptMetrics(),
      ...trajectoryMetrics,
    });

    return buildTestResults(
      test,
      evalResult.toolCalls,
      { text: evalResult.text },
      evalResult.steps || [],
      runIndex,
      browserConsoleErrors,
      metrics,
      trajectories,
      evalResult.termination,
    );
  } catch (e: any) {
    const message = e instanceof Error ? e.message : String(e);
    browserConsoleErrors = registry?.getBrowserConsoleErrors() || browserConsoleErrors;
    logger.warn("Error running browser test:", e);
    const metrics = buildCaseRunMetrics({
      durationMs: Math.round(performance.now() - caseStartedAt),
      llm,
      // Without a registry the page never opened, so the agent made no calls.
      toolAttempts: registry?.getToolAttemptMetrics() ?? [],
    });
    return [
      {
        test,
        response: null as any,
        outcome: "error",
        error: message,
        termination: "error",
        ...(partialTrajectory?.length ? { trajectory: partialTrajectory } : {}),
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
  precomputedTrajectories?: TrajectoryResult[],
  termination?: EvalTermination,
): TestResult[] {
  const testResults: TestResult[] = [];
  const trajectories =
    precomputedTrajectories ??
    evaluateExecutionTrajectory(test.expectedCall, executedCalls, {
      forbiddenTools: test.forbiddenTools,
      matchMode: test.matchMode,
      maxCalls: test.maxCalls,
    });

  if (trajectories.length === 0) {
    const response: any = { text: resultPayload.text };
    testResults.push({
      test,
      response,
      outcome: "pass",
      ...(termination ? { termination } : {}),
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
          ...(test.context ? { context: test.context } : {}),
          ...(test.forbiddenTools ? { forbiddenTools: test.forbiddenTools } : {}),
          ...(test.matchMode ? { matchMode: test.matchMode } : {}),
          ...(test.maxCalls !== undefined ? { maxCalls: test.maxCalls } : {}),
        },
        response,
        outcome: traj.outcome,
        ...(traj.failureReason ? { failureReason: traj.failureReason } : {}),
        ...(termination ? { termination } : {}),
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
