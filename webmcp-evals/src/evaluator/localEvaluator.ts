/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Config, WebmcpConfig } from "../types/config.js";
import { CaseRunMetrics, Eval, TestResult, TestResults } from "../types/evals.js";
import { ToolCall } from "../types/tools.js";
import { countExpectedCalls, evaluateExecutionTrajectory } from "../utils.js";
import { Backend, RunEvent } from "../backends/index.js";

import { Tool } from "../types/tools.js";
import { buildCaseRunMetrics, type CaseLlmMetrics, summarizeCaseMetrics } from "./caseMetrics.js";
import { collectSchemaProjectionSummaries } from "./mappers.js";
import { MockResolver } from "./mockResolver.js";
import { LocalToolRegistry } from "./toolRegistry.js";

export async function executeLocalEvals(
  tests: Array<Eval>,
  backend: Backend,
  tools: Array<Tool>,
  config: Config | WebmcpConfig,
  onEvent?: (event: RunEvent) => void,
): Promise<TestResults> {
  const runs = config.runs || 1;

  let testCount = 0;
  let passCount = 0;
  let failCount = 0;
  let errorCount = 0;
  const testResults: Array<TestResult> = [];

  if (onEvent) {
    onEvent({
      type: "start",
      total: tests.length * runs,
      message: `Running evals using ${backend.describe()} (${runs} runs)`,
    });
  }

  for (let r = 0; r < runs; r++) {
    for (const test of tests) {
      testCount++;
      const caseStartedAt = performance.now();
      let llm: CaseLlmMetrics | undefined;
      let toolCalls: number | undefined;
      let metrics: CaseRunMetrics | undefined;
      // Built once: every row of this case shares one object, so the rollup counts the
      // case once, also when an error row follows its step rows. `local` does not
      // execute tools on a real page, so there are no tool outcomes or durations.
      const caseMetrics = () =>
        (metrics ??= buildCaseRunMetrics({
          durationMs: Math.round(performance.now() - caseStartedAt),
          llm,
          toolCalls,
        }));
      try {
        const resolver = new MockResolver(test.expectedCall);
        const registry = new LocalToolRegistry(tools, resolver);
        const response = await backend.executeLocalEvals(test, registry);
        llm = response;

        if (response.error) {
          throw response.error;
        }

        const executedCalls: ToolCall[] = response.toolCalls;
        toolCalls = executedCalls.length;

        const trajectories = test.expectedCall
          ? evaluateExecutionTrajectory(test.expectedCall, executedCalls)
          : evaluateExecutionTrajectory([], executedCalls);

        if (trajectories.length === 0) {
          const result: TestResult = {
            test,
            response: null,
            outcome: "pass",
            trajectory: response.steps,
            metrics: caseMetrics(),
            runIndex: r + 1,
            stepIndex: 1,
          };
          testResults.push(result);
          passCount++;
          if (onEvent) {
            onEvent({ type: "progress", testCaseNumber: testCount, result });
          }
        } else {
          let stepIndex = 1;
          for (const traj of trajectories) {
            const stepResult: TestResult = {
              test: {
                name: test.name,
                messages: test.messages,
                expectedCall: traj.expected ? [traj.expected] : null,
              },
              response: traj.actual,
              outcome: traj.outcome,
              trajectory: response.steps,
              metrics: caseMetrics(),
              runIndex: r + 1,
              stepIndex: stepIndex++,
            };
            testResults.push(stepResult);
            if (traj.outcome === "pass") {
              passCount++;
            } else {
              failCount++;
            }

            if (onEvent) {
              onEvent({ type: "progress", testCaseNumber: testCount, result: stepResult });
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
        const result: TestResult = {
          test,
          response: null as any,
          outcome: "error",
          metrics: caseMetrics(),
          runIndex: r + 1,
          stepIndex: 1,
        };
        testResults.push(result);
        if (onEvent) {
          onEvent({ type: "progress", testCaseNumber: testCount, result });
        }
      }
    }
  }

  const caseMetricsSummary = summarizeCaseMetrics(testResults);
  // Vercel (and similar) mapping mutates these Tool objects with schemaProjection.
  // Local evals do not put tools on trajectory.availableTools, so reporters need
  // an explicit top-level carry — only what was actually stripped.
  const schemaProjections = collectSchemaProjectionSummaries(tools);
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
