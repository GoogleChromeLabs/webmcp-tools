/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LanguageModel, ModelMessage } from "ai";
import chalk from "chalk";
import type { ChromeReleaseChannel } from "puppeteer-core";
import { WebmcpConfig } from "../types/config.js";
import {
  BrowserConsoleError,
  CaseRunMetrics,
  Eval,
  EvalTermination,
  EvalTurn,
  ExpectedCallNode,
  FunctionCall,
  TestResult,
  TestResults,
  TrajectoryStep,
} from "../types/evals.js";
import { ToolCall } from "../types/tools.js";
import {
  evaluateExecutionTrajectory,
  isFunctionCall,
  isOrderedGroup,
  isUnorderedGroup,
  type TrajectoryResult,
} from "../utils.js";

import { type BrowserEvalResult, type RunEvent, runBrowserEval } from "./agentRunner.js";
import { collectSchemaProjectionsFromResults } from "./mappers.js";
import {
  Browser,
  BrowserPage,
  BrowserToolRegistry,
  DEFAULT_SETTLE_TIMEOUT_MS,
  launchBrowser,
  PUPPETEER_FLAGS,
} from "./browser.js";
import {
  buildCaseRunMetrics,
  type CaseLlmMetrics,
  scoreTrajectoryMetrics,
  sumLlmMetrics,
  summarizeCaseMetrics,
} from "./caseMetrics.js";
import { isTurnsEval } from "./evalsLoader.js";
import { getModel } from "./models.js";
import { buildSystemPrompt } from "./prompts.js";
import type { ToolRegistry } from "./toolRegistry.js";
import { runAgentTurn, type AgentTurnResult } from "../simulate/agentTurn.js";
import { DEFAULT_TOOL_TIMEOUT_MS } from "../simulate/toolSequence.js";
import { logger } from "../utils/logger.js";

/**
 * Default `--timeout` for `browser` and `simulate`: the limit for each page navigation,
 * extension panel readiness wait, setup call, built-in browser tool call, and simulation judge request.
 */
export const DEFAULT_TIMEOUT_MS = DEFAULT_TOOL_TIMEOUT_MS;

/** Cap on tool-calling steps within one turn; matches `local` and `simulate`. */
export const DEFAULT_MAX_STEPS = 6;

/**
 * Optional test-only hooks. Production CLI leaves these unset. Injecting a
 * LanguageModel or runAgentTurn here is how keyless regressions drive the real
 * browser path without a public CLI flag.
 */
export type BrowserEvalDependencies = {
  launchBrowser?: (chromeChannel?: ChromeReleaseChannel) => Promise<Browser>;
  model?: LanguageModel;
  getModel?: (config: WebmcpConfig) => LanguageModel;
  runBrowserCase?: (test: Eval, registry: ToolRegistry) => Promise<BrowserEvalResult>;
  runAgentTurn?: typeof runAgentTurn;
};

export async function executeInBrowserEvals(
  tests: Array<Eval>,
  config: WebmcpConfig,
  onEvent?: (event: RunEvent) => void,
  dependencies: BrowserEvalDependencies = {},
): Promise<TestResults> {
  const runs = config.runs || 1;
  const openBrowser = dependencies.launchBrowser ?? launchBrowser;
  let cachedModel: LanguageModel | undefined;
  const resolveModel = () =>
    (cachedModel ??=
      dependencies.model ??
      (dependencies.getModel ? dependencies.getModel(config) : getModel(config)));
  const runCase =
    dependencies.runBrowserCase ??
    ((test: Eval, registry: ToolRegistry) =>
      runBrowserEval(test, registry, {
        model: resolveModel(),
        maxSteps: config.maxSteps,
        debug: config.debug,
        timeoutMs: config.timeoutMs,
        systemPrompt: config.systemPrompt,
        today: config.today,
      }));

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
        const results = await runSingleBrowserTest(
          test,
          browser,
          runCase,
          config,
          r + 1,
          dependencies,
          resolveModel,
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

async function runSingleBrowserTest(
  test: Eval,
  browser: Browser,
  runCase: (test: Eval, registry: ToolRegistry) => Promise<BrowserEvalResult>,
  config: WebmcpConfig,
  runIndex: number,
  dependencies: BrowserEvalDependencies,
  resolveModel: () => LanguageModel,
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

    if (isTurnsEval(test)) {
      return await runTurnsBrowserTest(
        test,
        registry,
        config,
        runIndex,
        caseStartedAt,
        dependencies,
        resolveModel,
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

/**
 * Aggregates per-turn trajectory metrics into a case-level rate without ever
 * aligning calls across turn boundaries. When any turn errored or was left
 * unexecuted, returns `{}` so case metrics never fabricate or skew rates for
 * missing turns.
 */
function aggregateTurnTrajectoryMetrics(
  perTurnScores: Array<{ callEfficiency?: number; argumentAccuracy?: number }>,
  hasErrorOrUnexecuted: boolean,
): { callEfficiency?: number; argumentAccuracy?: number } {
  if (hasErrorOrUnexecuted || perTurnScores.length === 0) {
    return {};
  }
  const efficiencies = perTurnScores
    .map((s) => s.callEfficiency)
    .filter((v): v is number => typeof v === "number");
  const accuracies = perTurnScores
    .map((s) => s.argumentAccuracy)
    .filter((v): v is number => typeof v === "number");
  return {
    ...(efficiencies.length > 0
      ? { callEfficiency: efficiencies.reduce((a, b) => a + b, 0) / efficiencies.length }
      : {}),
    ...(accuracies.length > 0
      ? { argumentAccuracy: accuracies.reduce((a, b) => a + b, 0) / accuracies.length }
      : {}),
  };
}

async function runTurnsBrowserTest(
  test: Eval,
  registry: BrowserToolRegistry,
  config: WebmcpConfig,
  runIndex: number,
  caseStartedAt: number,
  dependencies: BrowserEvalDependencies,
  resolveModel: () => LanguageModel,
): Promise<TestResult[]> {
  const turns = test.turns!;
  const runTurn = dependencies.runAgentTurn ?? runAgentTurn;
  const model =
    dependencies.model || dependencies.getModel || !dependencies.runAgentTurn
      ? resolveModel()
      : ({} as LanguageModel);
  const systemPrompt = buildSystemPrompt({
    systemPrompt: test.systemPrompt ?? config.systemPrompt,
    today: config.today,
    context: test.context,
  });
  const maxSteps = config.maxSteps ?? DEFAULT_MAX_STEPS;

  let history: ModelMessage[] = [];
  const results: TestResult[] = [];
  const llmParts: CaseLlmMetrics[] = [];
  const perTurnScores: Array<{ callEfficiency?: number; argumentAccuracy?: number }> = [];
  let stopReason: "fail" | "error" | null = null;
  let firstFailingTurn: number | undefined;
  let hasErrorOrUnexecuted = false;
  let stepIndex = 1;
  let consoleErrorOffset = 0;

  for (let turnOffset = 0; turnOffset < turns.length; turnOffset++) {
    const turnIndex = turnOffset + 1;
    const turn = turns[turnOffset];

    if (stopReason) {
      hasErrorOrUnexecuted = true;
      const unexecutedRows = buildUnexecutedTurnResults(
        test,
        turn,
        turnIndex,
        runIndex,
        stepIndex,
        stopReason,
        firstFailingTurn,
      );
      results.push(...unexecutedRows);
      stepIndex += unexecutedRows.length;
      continue;
    }

    if (turnOffset > 0) {
      await registry.waitForToolsToSettle(
        config.timeoutMs !== undefined && config.timeoutMs > 0
          ? { timeoutMs: Math.min(config.timeoutMs, DEFAULT_SETTLE_TIMEOUT_MS) }
          : undefined,
      );
    }

    history = [...history, { role: "user", content: turn.message }];

    const turnResult: AgentTurnResult = await runTurn({
      messages: history,
      registry,
      model,
      systemPrompt,
      maxSteps,
      toolTimeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });

    const allConsoleErrors = registry.getBrowserConsoleErrors();
    const turnConsoleErrors = allConsoleErrors.slice(consoleErrorOffset);
    consoleErrorOffset = allConsoleErrors.length;

    llmParts.push({
      llmSteps: turnResult.llmSteps,
      tokenUsage: turnResult.tokenUsage,
    });

    if (turnResult.error) {
      stopReason = "error";
      hasErrorOrUnexecuted = true;
      firstFailingTurn = turnIndex;
      const message =
        turnResult.error instanceof Error ? turnResult.error.message : String(turnResult.error);
      results.push({
        test: turnScopedTest(test, turn),
        response: null as any,
        outcome: "error",
        error: message,
        termination: "error",
        failureReason: `Turn ${turnIndex} failed before trajectory matching: ${message}`,
        ...(turnResult.steps?.length ? { trajectory: turnResult.steps } : {}),
        runIndex,
        stepIndex: stepIndex++,
        turnIndex,
        turnStatus: "executed",
        ...(turnConsoleErrors.length > 0 ? { browserConsoleErrors: turnConsoleErrors } : {}),
      });
      continue;
    }

    // Carry the real generated history (tool calls + results + text) forward.
    history = [...history, ...turnResult.responseMessages];

    const scopedTest = turnScopedTest(test, turn);
    const turnTrajectories = evaluateExecutionTrajectory(
      scopedTest.expectedCall,
      turnResult.toolCalls,
      {
        forbiddenTools: scopedTest.forbiddenTools,
        matchMode: scopedTest.matchMode,
        maxCalls: scopedTest.maxCalls,
      },
    );
    perTurnScores.push(
      scoreTrajectoryMetrics(scopedTest.expectedCall, turnResult.toolCalls, {
        matchMode: scopedTest.matchMode,
        maxCalls: scopedTest.maxCalls,
        trajectories: turnTrajectories,
      }),
    );

    const turnRows = buildTestResults(
      scopedTest,
      turnResult.toolCalls,
      { text: turnResult.text },
      turnResult.steps || [],
      runIndex,
      turnConsoleErrors,
      undefined,
      turnTrajectories,
      turnResult.termination,
      { turnIndex, turnStatus: "executed", startingStepIndex: stepIndex },
    );
    stepIndex += turnRows.length || 1;
    results.push(...turnRows);

    if (turnRows.some((row) => row.outcome === "fail")) {
      stopReason = "fail";
      firstFailingTurn = turnIndex;
    }
  }

  const trajectoryMetrics = aggregateTurnTrajectoryMetrics(perTurnScores, hasErrorOrUnexecuted);
  const metrics = buildCaseRunMetrics({
    durationMs: Math.round(performance.now() - caseStartedAt),
    llm: sumLlmMetrics(llmParts),
    toolAttempts: registry.getToolAttemptMetrics(),
    ...trajectoryMetrics,
  });

  // Attach case metrics once (shared object) so summarizeCaseMetrics counts the case once.
  for (const row of results) {
    row.metrics = metrics;
  }

  return results;
}

function flattenRequiredExpectedCalls(nodes: ExpectedCallNode[]): FunctionCall[] {
  const leaves: FunctionCall[] = [];
  for (const node of nodes) {
    if (isFunctionCall(node)) {
      if (!node.optional) {
        leaves.push(node);
      }
    } else if (isOrderedGroup(node)) {
      leaves.push(...flattenRequiredExpectedCalls(node.ordered));
    } else if (isUnorderedGroup(node)) {
      leaves.push(...flattenRequiredExpectedCalls(node.unordered));
    }
  }
  return leaves;
}

function turnScopedTest(test: Eval, turn: EvalTurn): Eval {
  return {
    name: test.name,
    messages: [{ role: "user", type: "message", content: turn.message }],
    expectedCall: turn.expectedCall,
    ...(test.context ? { context: test.context } : {}),
    ...(test.systemPrompt ? { systemPrompt: test.systemPrompt } : {}),
    ...(test.forbiddenTools ? { forbiddenTools: test.forbiddenTools } : {}),
    ...(test.matchMode ? { matchMode: test.matchMode } : {}),
    ...(test.maxCalls !== undefined ? { maxCalls: test.maxCalls } : {}),
    ...(test.turns ? { turns: test.turns } : {}),
  };
}

function buildUnexecutedTurnResults(
  test: Eval,
  turn: EvalTurn,
  turnIndex: number,
  runIndex: number,
  startingStepIndex: number,
  stopReason: "fail" | "error",
  firstFailingTurn?: number,
): TestResult[] {
  const outcome = stopReason === "error" ? "error" : "fail";
  const verb = stopReason === "error" ? "errored" : "did not pass";
  const reason = firstFailingTurn
    ? `Turn ${turnIndex} was not executed because turn ${firstFailingTurn} ${verb}.`
    : `Turn ${turnIndex} was not executed because an earlier turn ${verb}.`;
  const scoped = turnScopedTest(test, turn);
  const requiredCalls = turn.expectedCall ? flattenRequiredExpectedCalls(turn.expectedCall) : [];
  if (requiredCalls.length === 0) {
    return [
      {
        test: scoped,
        response: { missing: "Turn not executed" } as any,
        outcome,
        ...(outcome === "error" ? { error: reason } : {}),
        failureReason: reason,
        runIndex,
        stepIndex: startingStepIndex,
        turnIndex,
        turnStatus: "unexecuted",
      },
    ];
  }
  return requiredCalls.map((call, offset) => ({
    test: {
      ...scoped,
      expectedCall: [call],
    },
    response: { missing: "Turn not executed" } as any,
    outcome,
    ...(outcome === "error" ? { error: reason } : {}),
    failureReason: reason,
    runIndex,
    stepIndex: startingStepIndex + offset,
    turnIndex,
    turnStatus: "unexecuted" as const,
  }));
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
  turnMeta?: {
    turnIndex: number;
    turnStatus: "executed" | "unexecuted";
    startingStepIndex?: number;
  },
): TestResult[] {
  const testResults: TestResult[] = [];
  const trajectories =
    precomputedTrajectories ??
    evaluateExecutionTrajectory(test.expectedCall, executedCalls, {
      forbiddenTools: test.forbiddenTools,
      matchMode: test.matchMode,
      maxCalls: test.maxCalls,
    });
  const startingStepIndex = turnMeta?.startingStepIndex ?? 1;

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
      stepIndex: startingStepIndex,
      ...(turnMeta ? { turnIndex: turnMeta.turnIndex, turnStatus: turnMeta.turnStatus } : {}),
    });
  } else {
    let stepIndex = startingStepIndex;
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
          ...(test.turns ? { turns: test.turns } : {}),
        },
        response,
        outcome: traj.outcome,
        ...(traj.failureReason ? { failureReason: traj.failureReason } : {}),
        ...(termination ? { termination } : {}),
        trajectory,
        ...(currentStepIndex === startingStepIndex && browserConsoleErrors.length > 0
          ? { browserConsoleErrors }
          : {}),
        ...(metrics ? { metrics } : {}),
        runIndex,
        stepIndex: currentStepIndex,
        ...(turnMeta ? { turnIndex: turnMeta.turnIndex, turnStatus: turnMeta.turnStatus } : {}),
      });
    }
  }
  return testResults;
}
