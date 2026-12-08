/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LanguageModel } from "ai";
import { Config, WebmcpConfig } from "../types/config.js";
import { CaseRunMetrics, Eval, TestResult, TestResults, TrajectoryStep } from "../types/evals.js";
import { Tool, ToolCall } from "../types/tools.js";
import { evaluateExecutionTrajectory } from "../utils.js";
import { type LocalEvalResult, type RunEvent, runLocalEval } from "./agentRunner.js";
import {
  buildCaseRunMetrics,
  type CaseLlmMetrics,
  scoreTrajectoryMetrics,
  summarizeCaseMetrics,
} from "./caseMetrics.js";
import { collectSchemaProjectionSummaries } from "./mappers.js";
import { MockResolver } from "./mockResolver.js";
import { getModel } from "./models.js";
import { LocalToolRegistry, type ToolRegistry } from "./toolRegistry.js";

export type LocalEvalDependencies = {
  model?: LanguageModel;
  runLocalCase?: (test: Eval, registry: ToolRegistry) => Promise<LocalEvalResult>;
};

interface LocalCaseOutcome {
  rows: TestResult[];
  passCount: number;
  failCount: number;
  errorCount: number;
}

export async function executeLocalEvals(
  tests: Array<Eval>,
  tools: Array<Tool>,
  config: Config | WebmcpConfig,
  onEvent?: (event: RunEvent) => void,
  dependencies: LocalEvalDependencies = {},
): Promise<TestResults> {
  const runs = config.runs || 1;
  const rawConcurrency = "concurrency" in config && config.concurrency ? config.concurrency : 1;
  const concurrency = Math.max(1, Math.floor(rawConcurrency));

  const runCase =
    dependencies.runLocalCase ??
    (() => {
      const model = dependencies.model ?? getModel(config);
      return (test: Eval, registry: ToolRegistry) =>
        runLocalEval(test, registry, {
          model,
          maxSteps: config.maxSteps,
          debug: config.debug,
          systemPrompt: config.systemPrompt,
          today: config.today,
        });
    })();

  const jobs: Array<{ runIndex: number; test: Eval }> = [];
  for (let r = 0; r < runs; r++) {
    for (const test of tests) {
      jobs.push({ runIndex: r + 1, test });
    }
  }

  if (onEvent) {
    onEvent({
      type: "start",
      total: jobs.length,
      message: `Running evals with model: ${config.model} (${runs} runs)`,
    });
  }

  const runSingleJob = async (
    job: { runIndex: number; test: Eval },
    progressNumber: () => number,
  ): Promise<LocalCaseOutcome> => {
    const { runIndex, test } = job;
    const caseStartedAt = performance.now();
    let llm: CaseLlmMetrics | undefined;
    let partialTrajectory: TrajectoryStep[] | undefined;
    let toolCalls: number | undefined;
    let trajectoryMetrics: { callEfficiency?: number; argumentAccuracy?: number } | undefined;
    let metrics: CaseRunMetrics | undefined;
    // Built once: every row of this case shares one object, so the rollup counts the
    // case once, also when an error row follows its step rows. `local` does not
    // execute tools on a real page, so there are no tool outcomes or durations.
    const caseMetrics = () =>
      (metrics ??= buildCaseRunMetrics({
        durationMs: Math.round(performance.now() - caseStartedAt),
        llm,
        toolCalls,
        ...trajectoryMetrics,
      }));

    const rows: TestResult[] = [];
    let passCount = 0;
    let failCount = 0;
    let errorCount = 0;

    try {
      const resolver = new MockResolver(test.expectedCall, test.mocks);
      const registry = new LocalToolRegistry(tools, resolver);
      const response = await runCase(test, registry);
      llm = response;
      partialTrajectory = response.steps;

      if (response.error) {
        throw response.error;
      }

      const executedCalls: ToolCall[] = response.toolCalls;
      toolCalls = executedCalls.length;
      const recordedTrajectory =
        response.steps ??
        (executedCalls.length > 0 || response.text
          ? [
              {
                ...(response.text ? { text: response.text } : {}),
                toolCalls: executedCalls.map((c) => ({ toolName: c.functionName, input: c.args })),
              },
            ]
          : undefined);

      const trajectories = evaluateExecutionTrajectory(test.expectedCall, executedCalls, {
        forbiddenTools: test.forbiddenTools,
        matchMode: test.matchMode,
        maxCalls: test.maxCalls,
      });
      trajectoryMetrics = scoreTrajectoryMetrics(test.expectedCall, executedCalls, {
        matchMode: test.matchMode,
        maxCalls: test.maxCalls,
        trajectories,
      });

      const caseNum = progressNumber();
      if (trajectories.length === 0) {
        const result: TestResult = {
          test,
          response: null,
          outcome: "pass",
          ...(response.termination ? { termination: response.termination } : {}),
          trajectory: recordedTrajectory,
          metrics: caseMetrics(),
          runIndex,
          stepIndex: 1,
        };
        rows.push(result);
        passCount++;
        if (onEvent) {
          onEvent({ type: "progress", testCaseNumber: caseNum, result });
        }
      } else {
        let stepIndex = 1;
        for (const traj of trajectories) {
          const stepResult: TestResult = {
            test: {
              name: test.name,
              messages: test.messages,
              expectedCall: traj.expected ? [traj.expected] : null,
              ...(test.context ? { context: test.context } : {}),
              ...(test.forbiddenTools ? { forbiddenTools: test.forbiddenTools } : {}),
              ...(test.matchMode ? { matchMode: test.matchMode } : {}),
              ...(test.maxCalls !== undefined ? { maxCalls: test.maxCalls } : {}),
            },
            response: traj.actual,
            outcome: traj.outcome,
            ...(traj.failureReason ? { failureReason: traj.failureReason } : {}),
            ...(response.termination ? { termination: response.termination } : {}),
            trajectory: recordedTrajectory,
            metrics: caseMetrics(),
            runIndex,
            stepIndex: stepIndex++,
          };
          rows.push(stepResult);
          if (traj.outcome === "pass") {
            passCount++;
          } else {
            failCount++;
          }

          if (onEvent) {
            onEvent({ type: "progress", testCaseNumber: caseNum, result: stepResult });
          }
        }
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (config.debug) {
        console.error(`\n[eval error] ${test.name ?? "(unnamed)"}:`, e);
      } else {
        console.error(`\n[eval error] ${test.name ?? "(unnamed)"}: ${message}`);
      }

      errorCount++;
      // Keep row metrics aligned with `summarizeCaseMetrics`, which omits trajectory
      // rates on errored cases even if a step row was already emitted before the error.
      trajectoryMetrics = undefined;
      if (metrics) {
        delete metrics.callEfficiency;
        delete metrics.argumentAccuracy;
      }
      const result: TestResult = {
        test,
        response: null as any,
        outcome: "error",
        error: message,
        termination: "error",
        ...(partialTrajectory?.length ? { trajectory: partialTrajectory } : {}),
        metrics: caseMetrics(),
        runIndex,
        stepIndex: rows.length + 1,
      };
      rows.push(result);
      if (onEvent) {
        try {
          onEvent({ type: "progress", testCaseNumber: progressNumber(), result });
        } catch {
          // Avoid double-throwing if onEvent itself caused the catch.
        }
      }
    }

    return { rows, passCount, failCount, errorCount };
  };

  const outcomes = Array.from<LocalCaseOutcome>({ length: jobs.length });
  let completedJobs = 0;

  if (concurrency === 1) {
    for (let i = 0; i < jobs.length; i++) {
      let claimed: number | undefined;
      outcomes[i] = await runSingleJob(jobs[i], () => (claimed ??= ++completedJobs));
    }
  } else {
    let nextIndex = 0;
    const workerCount = Math.min(concurrency, jobs.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (nextIndex < jobs.length) {
        const idx = nextIndex++;
        let claimed: number | undefined;
        outcomes[idx] = await runSingleJob(jobs[idx], () => (claimed ??= ++completedJobs));
      }
    });
    await Promise.all(workers);
  }

  const testResults: Array<TestResult> = [];
  let passCount = 0;
  let failCount = 0;
  let errorCount = 0;
  for (const outcome of outcomes) {
    testResults.push(...outcome.rows);
    passCount += outcome.passCount;
    failCount += outcome.failCount;
    errorCount += outcome.errorCount;
  }

  const caseMetricsSummary = summarizeCaseMetrics(testResults);
  // AI SDK tool mapping attaches `schemaProjection` on these Tool objects.
  // Local evals do not put tools on trajectory.availableTools, so reporters need
  // an explicit top-level carry — only what was actually stripped.
  const schemaProjections = collectSchemaProjectionSummaries(tools);
  return {
    results: testResults,
    testCount: jobs.length,
    passCount,
    failCount,
    errorCount,
    ...(caseMetricsSummary ? { caseMetricsSummary } : {}),
    ...(schemaProjections.length > 0 ? { schemaProjections } : {}),
  };
}
