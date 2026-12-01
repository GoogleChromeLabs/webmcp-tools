/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Config, WebmcpConfig } from "../types/config.js";
import { CaseRunMetrics, Eval, TestResult, TestResults } from "../types/evals.js";
import { ToolCall } from "../types/tools.js";
import { evaluateExecutionTrajectory } from "../utils.js";
import { Backend, RunEvent } from "../backends/index.js";

import { Tool } from "../types/tools.js";
import { summarizeCaseMetrics } from "./browserEvaluator.js";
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
  const caseDelayMs = Math.max(0, Number(process.env.WEBMCP_EVALS_CASE_DELAY_MS) || 0);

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
      if (caseDelayMs > 0 && testCount > 1) {
        await new Promise((resolve) => setTimeout(resolve, caseDelayMs));
      }
      const caseStartMs = Date.now();
      const caseKind: "selection" | "abstention" =
        test.expectedCall && test.expectedCall.length > 0 ? "selection" : "abstention";
      try {
        const resolver = new MockResolver(test.expectedCall);
        const registry = new LocalToolRegistry(tools, resolver);
        const response = await backend.executeLocalEvals(test, registry);
        const durationMs = Date.now() - caseStartMs;
        const executedCalls: ToolCall[] = response.toolCalls;
        const metrics: CaseRunMetrics = {
          durationMs,
          ...(response.usage ? { usage: response.usage } : {}),
          toolAttempts: executedCalls.map((call, idx) => ({
            invocationId: `local-${testCount}-${idx + 1}`,
            functionName: call.functionName,
            arguments: (call.args ?? {}) as Record<string, unknown>,
            outcome: "completed",
          })),
          attempted: executedCalls.length,
          completed: executedCalls.length,
          errors: 0,
        };

        const trajectories = test.expectedCall
          ? evaluateExecutionTrajectory(test.expectedCall, executedCalls)
          : evaluateExecutionTrajectory([], executedCalls);

        if (trajectories.length === 0) {
          const result: TestResult = {
            test,
            response: null,
            outcome: "pass",
            caseKind,
            trajectory: response.steps,
            runIndex: r + 1,
            stepIndex: 1,
            metrics,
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
              caseKind,
              trajectory: response.steps,
              runIndex: r + 1,
              stepIndex: stepIndex++,
              metrics,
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
        const durationMs = Date.now() - caseStartMs;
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
          caseKind,
          error: message,
          runIndex: r + 1,
          stepIndex: 1,
          metrics: {
            durationMs,
            toolAttempts: [],
            attempted: 0,
            completed: 0,
            errors: 1,
          },
        };
        testResults.push(result);
        if (onEvent) {
          onEvent({ type: "progress", testCaseNumber: testCount, result });
        }
      }
    }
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
