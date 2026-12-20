/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `browser --codemode`: runs the same `evals.json` cases as `executeInBrowserEvals`,
 * but gives the built-in agent `@swissspidy/webmcp-codemode`'s `webmcp_execute` and
 * `webmcp_api` tools instead of one tool per page tool. Underlying page tool calls
 * from each sandbox script are reconciled against `expectedCall` and reported in
 * `CaseRunMetrics` the same way as classic mode.
 */

import chalk from "chalk";
import type { LanguageModel } from "ai";
import type { RunEvent } from "./agentRunner.js";
import {
  buildCodeModeSystemPrompt,
  type CodeModeCreateOptions,
  type CodeModeModule,
  type CodeModeSession,
  createCodeModeSession,
  DEFAULT_CODEMODE_MAX_STEPS,
  runCodeModeTurn,
} from "../codemode/index.js";
import type { WebmcpConfig } from "../types/config.js";
import type {
  AttemptedToolCallMetric,
  BrowserConsoleError,
  Eval,
  TestResult,
  TestResults,
  TrajectoryStep,
} from "../types/evals.js";
import { evaluateExecutionTrajectory } from "../utils.js";
import { logger } from "../utils/logger.js";
import {
  type Browser,
  type BrowserPage,
  BrowserToolRegistry,
  launchBrowser,
  PUPPETEER_FLAGS,
} from "./browser.js";
import { buildTestResults, DEFAULT_TIMEOUT_MS } from "./browserEvaluator.js";
import {
  buildCaseRunMetrics,
  type CaseLlmMetrics,
  scoreTrajectoryMetrics,
  summarizeCaseMetrics,
} from "./caseMetrics.js";
import { isTurnsEval } from "./evalsLoader.js";
import { mapMessages } from "./mappers.js";
import { getModel } from "./models.js";
import type { ToolRegistry } from "./toolRegistry.js";

/** Injection points for tests so `browser --codemode` runs without Chrome or QuickJS. */
export interface CodeModeBrowserEvalDependencies {
  launchBrowser?: () => Promise<Browser>;
  createRegistry?: (page: BrowserPage) => ToolRegistry;
  createSession?: (
    page: BrowserPage,
    url: string,
    options?: CodeModeCreateOptions,
  ) => Promise<{
    session: CodeModeSession;
    module: Pick<CodeModeModule, "formatResult" | "toolDefinitions">;
  }>;
  model?: LanguageModel;
}

export async function executeCodeModeBrowserEvals(
  tests: Array<Eval>,
  config: WebmcpConfig,
  onEvent?: (event: RunEvent) => void,
  dependencies: CodeModeBrowserEvalDependencies = {},
): Promise<TestResults> {
  if (tests.some(isTurnsEval)) {
    throw new Error(
      'Browser "turns" cases are not supported with --codemode yet. ' +
        "Run without --codemode, or convert the case to legacy messages/expectedCall.",
    );
  }

  const runs = config.runs || 1;
  const model = dependencies.model ?? getModel(config);
  const createRegistry =
    dependencies.createRegistry ?? ((page: BrowserPage) => new BrowserToolRegistry(page));
  const createSession = dependencies.createSession ?? createCodeModeSession;

  onEvent?.({
    type: "start",
    total: tests.length * runs,
    message: `Running evals in code mode using model: ${config.model} (${runs} runs)`,
  });

  let testCount = 0;
  let passCount = 0;
  let failCount = 0;
  let errorCount = 0;
  const testResults: Array<TestResult> = [];

  const openBrowser = dependencies.launchBrowser ?? (() => launchBrowser(config.chromeChannel));
  const browser = await openBrowser();
  try {
    for (let r = 0; r < runs; r++) {
      for (const test of tests) {
        testCount++;
        const results = await runSingleCodeModeBrowserTest(
          test,
          browser,
          model,
          config,
          r + 1,
          createRegistry,
          createSession,
        );

        for (const result of results) {
          testResults.push(result);
          if (result.outcome === "pass") {
            passCount++;
          } else if (result.outcome === "fail") {
            failCount++;
          } else {
            errorCount++;
          }
          onEvent?.({ type: "progress", testCaseNumber: testCount, result });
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

async function runSingleCodeModeBrowserTest(
  test: Eval,
  browser: Browser,
  model: LanguageModel,
  config: WebmcpConfig,
  runIndex: number,
  createRegistry: (page: BrowserPage) => ToolRegistry,
  createSession: NonNullable<CodeModeBrowserEvalDependencies["createSession"]>,
): Promise<TestResult[]> {
  let page: BrowserPage | null = null;
  let toolAttempts: AttemptedToolCallMetric[] = [];
  let browserConsoleErrors: BrowserConsoleError[] = [];
  let llmMetrics: CaseLlmMetrics | undefined;
  let partialTrajectory: TrajectoryStep[] | undefined;
  const caseStartedAt = performance.now();
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  try {
    if (config.verbose) {
      console.log(
        chalk.cyan(
          `\n[Browser/CodeMode] Opening fresh page for "${test.name || "eval"}" at ${config.url}...`,
        ),
      );
    }

    page = await browser.newPage();
    await page.goto(config.url, {
      waitUntil: "networkidle2",
      timeout: timeoutMs,
    });

    const registry = createRegistry(page);
    const currentTools = registry.getCurrentTools();
    if (currentTools.length === 0) {
      throw new Error(
        `WebMCP Tools are not available on ${config.url} (0 tools registered on page). Debug info: [URL="${config.url}", Channel="${config.chromeChannel || "chrome-canary"}", Flags="${PUPPETEER_FLAGS.join(" ")}"]`,
      );
    }

    const { session, module } = await createSession(page, config.url, {
      toolTimeoutMs: timeoutMs,
    });

    const systemPrompt =
      config.systemPrompt || config.today || test.context
        ? buildCodeModeSystemPrompt({
            systemPrompt: config.systemPrompt,
            today: config.today,
            context: test.context,
          })
        : undefined;

    const turnResult = await runCodeModeTurn(
      {
        messages: mapMessages(test.messages),
        session,
        model,
        ...(systemPrompt !== undefined ? { systemPrompt } : {}),
        maxSteps: config.maxSteps ?? DEFAULT_CODEMODE_MAX_STEPS,
        registry,
        page,
      },
      {
        formatResult: module.formatResult,
        toolDefinitions: module.toolDefinitions,
      },
    );

    toolAttempts = turnResult.toolAttempts;
    browserConsoleErrors = turnResult.browserConsoleErrors ?? [];
    llmMetrics = turnResult;
    partialTrajectory = turnResult.steps;

    if (turnResult.error) {
      throw turnResult.error;
    }

    const trajectories = evaluateExecutionTrajectory(test.expectedCall, turnResult.toolCalls, {
      forbiddenTools: test.forbiddenTools,
      matchMode: test.matchMode,
      maxCalls: test.maxCalls,
    });
    const trajectoryMetrics = scoreTrajectoryMetrics(test.expectedCall, turnResult.toolCalls, {
      matchMode: test.matchMode,
      maxCalls: test.maxCalls,
      trajectories,
    });
    const metrics = buildCaseRunMetrics({
      durationMs: Math.round(performance.now() - caseStartedAt),
      llm: llmMetrics,
      toolAttempts,
      ...trajectoryMetrics,
    });
    return buildTestResults(
      test,
      turnResult.toolCalls,
      { text: turnResult.text },
      turnResult.steps,
      runIndex,
      browserConsoleErrors,
      metrics,
      trajectories,
      turnResult.termination,
    );
  } catch (e: unknown) {
    logger.warn("Error running code-mode browser test:", e);
    const metrics = buildCaseRunMetrics({
      durationMs: Math.round(performance.now() - caseStartedAt),
      llm: llmMetrics,
      toolAttempts,
    });
    const message = e instanceof Error ? e.message : String(e);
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
