/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Case metrics shared by every command: how the measurements of one case/run
 * are assembled, and how they are rolled up across cases.
 */

import {
  AttemptedToolCallMetric,
  CaseMetricsSummary,
  CaseRunMetrics,
  LlmTokenUsage,
  ToolAttemptCounts,
  ToolMetricsSummary,
} from "../types/evals.js";
import { normalizeTokenUsage, sumTokenUsages } from "../utils/tokenUsage.js";

/** What a backend, an agent turn or a whole case reports about the agent's model. */
export type CaseLlmMetrics = {
  llmSteps?: number;
  tokenUsage?: LlmTokenUsage;
};

/** What was measured for one case/run. Leave out whatever the command cannot measure. */
export type CaseMeasurements = {
  durationMs?: number;
  llm?: CaseLlmMetrics;
  /** Tool call count when tools were not executed on a live page (`local`). */
  toolCalls?: number;
  /**
   * The agent's page tool calls with outcomes and durations. Leave out when
   * the run has no page to observe (`local`): the outcome fields are then
   * absent, instead of reading as zero.
   */
  toolAttempts?: readonly AttemptedToolCallMetric[];
};

/**
 * A result as the rollup needs it. `TestResult` step rows and
 * `SimulationResult`s both fit.
 */
export type CaseMetricsRow = {
  metrics?: CaseRunMetrics;
  outcome: "pass" | "fail" | "error";
};

function knownCount(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function emptyToolAttemptCounts(): ToolAttemptCounts {
  return { attempted: 0, completed: 0, errors: 0, reportedFailures: 0, pending: 0, unanswered: 0 };
}

function countToolAttempt(counts: ToolAttemptCounts, attempt: AttemptedToolCallMetric): void {
  counts.attempted += 1;
  if (attempt.outcome === "completed") {
    counts.completed += 1;
    if (attempt.reportedFailure !== undefined) counts.reportedFailures += 1;
  } else if (attempt.outcome === "error") {
    counts.errors += 1;
  } else {
    counts.pending += 1;
    if (attempt.pendingReason !== "form-submission") counts.unanswered += 1;
  }
}

/** An attempt failed when it ended in a protocol error or its answer reported a failure. */
function attemptFailed(attempt: AttemptedToolCallMetric): boolean {
  return attempt.outcome === "error" || attempt.reportedFailure !== undefined;
}

/**
 * The share of the attempts that finished that succeeded, from 0 to 1. An
 * attempt succeeded when the tool answered and its answer did not report a
 * failure. Pending attempts did not finish, so they are in neither number.
 * `null` when no attempt finished, because there is no rate to give.
 */
export function toolSuccessRate(
  counts: Pick<ToolAttemptCounts, "completed" | "errors" | "reportedFailures">,
): number | null {
  const finished = counts.completed + counts.errors;
  return finished === 0 ? null : (counts.completed - counts.reportedFailures) / finished;
}

/**
 * Adds up the LLM steps and token usage of the parts of one case, such as the
 * turns of a conversation. A part that reports neither is skipped. A part
 * whose steps finished without reported usage makes the token total unknown,
 * so the sum then has no token usage instead of a total that leaves that part
 * out.
 */
export function sumLlmMetrics(parts: Iterable<CaseLlmMetrics>): CaseLlmMetrics {
  let llmSteps: number | undefined;
  const tokenUsages: Array<LlmTokenUsage | undefined> = [];
  for (const part of parts) {
    const steps = knownCount(part.llmSteps);
    if (steps !== undefined) llmSteps = (llmSteps ?? 0) + steps;
    // An empty usage tells the sum that this part was measured and reported no counts.
    tokenUsages.push(part.tokenUsage ?? (steps ? {} : undefined));
  }
  const tokenUsage = sumTokenUsages(tokenUsages);
  return {
    ...(llmSteps !== undefined ? { llmSteps } : {}),
    ...(tokenUsage ? { tokenUsage } : {}),
  };
}

/** Builds the metrics of one case/run from what was measured. */
export function buildCaseRunMetrics(measured: CaseMeasurements): CaseRunMetrics {
  const llmSteps = knownCount(measured.llm?.llmSteps);
  const tokenUsage = normalizeTokenUsage(measured.llm?.tokenUsage);
  const toolCalls = knownCount(measured.toolCalls);
  const metrics: CaseRunMetrics = {
    ...(measured.durationMs !== undefined ? { durationMs: measured.durationMs } : {}),
    ...(llmSteps !== undefined ? { llmSteps } : {}),
    ...(tokenUsage ? { tokenUsage } : {}),
  };
  if (!measured.toolAttempts) {
    return toolCalls !== undefined ? { ...metrics, attempted: toolCalls } : metrics;
  }

  // Copied, so a call that is still running keeps the state it had when the case ended.
  const toolAttempts = measured.toolAttempts.map((attempt) => ({ ...attempt }));
  const counts = emptyToolAttemptCounts();
  for (const attempt of toolAttempts) countToolAttempt(counts, attempt);
  return { ...metrics, toolAttempts, ...counts };
}

/**
 * Aggregate metrics once per case/run (first row that carries metrics).
 * Never use trajectory-step `passCount` as a case-success numerator.
 *
 * A case/run is recognized by the identity of its `CaseRunMetrics` object,
 * which all of its step rows share. `Eval.name` cannot be the key: it is
 * optional and need not be unique. Rows parsed back from JSON, or deep-copied
 * one row at a time, no longer share the object, and each step row then
 * counts as a case/run: pass the rows as they were built.
 *
 * Pass `recovery` for goal-oriented runs (`simulate`), where a pass means the
 * goal was reached. The rollup then says how many of the cases that had a
 * failed tool attempt still passed. A case that ended in an error has no
 * verdict and is left out. Where a pass is a trajectory match (`browser`), a
 * retry after a failed call changes the match itself, so the number would
 * describe the matcher and is not reported.
 */
export function summarizeCaseMetrics(
  results: Iterable<CaseMetricsRow>,
  options: { recovery?: boolean } = {},
): CaseMetricsSummary | undefined {
  // A case passed when every one of its rows passed, and has no verdict when any row errored.
  const caseOutcomes = new Map<CaseRunMetrics, CaseMetricsRow["outcome"]>();
  for (const { metrics, outcome } of results) {
    if (!metrics) continue;
    const soFar = caseOutcomes.get(metrics) ?? "pass";
    caseOutcomes.set(
      metrics,
      soFar === "error" || outcome === "error" ? "error" : outcome === "fail" ? "fail" : soFar,
    );
  }
  if (caseOutcomes.size === 0) return undefined;

  let casesWithDuration = 0;
  let totalDurationMs = 0;
  let casesWithLlmSteps = 0;
  let totalLlmSteps = 0;
  const tokenUsages: LlmTokenUsage[] = [];
  let casesWithToolAttempts = 0;
  let casesWithToolOutcomes = 0;
  const counts = emptyToolAttemptCounts();
  let casesWithFailedAttempts = 0;
  let recoveredCases = 0;
  const byTool = new Map<string, ToolMetricsSummary>();
  let attemptsWithPageTiming = 0;
  let eventTimingEntries = 0;
  let hasEventTiming = false;
  let maxEventTimingMs: number | null = null;
  let loafEntries = 0;
  let hasLoaf = false;
  let maxLoafDurationMs: number | null = null;
  let totalLoafBlockingMs = 0;
  let maxPaintSettleMs: number | null = null;

  for (const [metrics, outcome] of caseOutcomes) {
    if (typeof metrics.durationMs === "number") {
      casesWithDuration += 1;
      totalDurationMs += metrics.durationMs;
    }
    if (typeof metrics.llmSteps === "number") {
      casesWithLlmSteps += 1;
      totalLlmSteps += metrics.llmSteps;
    }
    const tokenUsage = normalizeTokenUsage(metrics.tokenUsage);
    if (tokenUsage) tokenUsages.push(tokenUsage);
    if (!metrics.toolAttempts) {
      const attempted = knownCount(metrics.attempted);
      if (attempted !== undefined) {
        casesWithToolAttempts += 1;
        counts.attempted += attempted;
      }
      continue;
    }

    casesWithToolAttempts += 1;
    casesWithToolOutcomes += 1;
    const toolsCalled = new Set<ToolMetricsSummary>();
    let caseHasFailedAttempt = false;
    for (const attempt of metrics.toolAttempts) {
      let tool = byTool.get(attempt.functionName);
      if (!tool) {
        tool = {
          functionName: attempt.functionName,
          ...emptyToolAttemptCounts(),
          successRate: null,
          caseCount: 0,
          attemptsWithDuration: 0,
          totalDurationMs: null,
          maxDurationMs: null,
        };
        byTool.set(attempt.functionName, tool);
      }
      toolsCalled.add(tool);
      countToolAttempt(counts, attempt);
      countToolAttempt(tool, attempt);
      if (typeof attempt.durationMs === "number") {
        tool.attemptsWithDuration += 1;
        tool.totalDurationMs = (tool.totalDurationMs ?? 0) + attempt.durationMs;
        tool.maxDurationMs = Math.max(tool.maxDurationMs ?? 0, attempt.durationMs);
      }
      if (attemptFailed(attempt)) {
        caseHasFailedAttempt = true;
        tool.sampleFailure ??= attempt.error ?? attempt.reportedFailure;
      }
      const pt = attempt.pageTiming;
      if (pt) {
        attemptsWithPageTiming += 1;
        if (pt.eventTimingSupported && typeof pt.eventTimingCount === "number") {
          hasEventTiming = true;
          eventTimingEntries += pt.eventTimingCount;
        }
        if (typeof pt.maxEventTimingMs === "number") {
          maxEventTimingMs =
            maxEventTimingMs === null
              ? pt.maxEventTimingMs
              : Math.max(maxEventTimingMs, pt.maxEventTimingMs);
        }
        if (pt.loafSupported && typeof pt.loafCount === "number") {
          hasLoaf = true;
          loafEntries += pt.loafCount;
        }
        if (typeof pt.maxLoafDurationMs === "number") {
          maxLoafDurationMs =
            maxLoafDurationMs === null
              ? pt.maxLoafDurationMs
              : Math.max(maxLoafDurationMs, pt.maxLoafDurationMs);
        }
        if (typeof pt.totalLoafBlockingMs === "number") {
          hasLoaf = true;
          totalLoafBlockingMs += pt.totalLoafBlockingMs;
        }
        if (typeof pt.paintSettleMs === "number") {
          maxPaintSettleMs =
            maxPaintSettleMs === null
              ? pt.paintSettleMs
              : Math.max(maxPaintSettleMs, pt.paintSettleMs);
        }
      }
    }
    for (const tool of toolsCalled) tool.caseCount += 1;
    if (caseHasFailedAttempt && outcome !== "error") {
      casesWithFailedAttempts += 1;
      if (outcome === "pass") recoveredCases += 1;
    }
  }

  const tokenUsage = sumTokenUsages(tokenUsages);
  const toolBreakdown = [...byTool.values()]
    .map((tool) => ({ ...tool, successRate: toolSuccessRate(tool) }))
    .sort((a, b) => a.functionName.localeCompare(b.functionName));
  return {
    caseCount: caseOutcomes.size,
    casesWithDuration,
    totalDurationMs: casesWithDuration > 0 ? totalDurationMs : null,
    ...(casesWithLlmSteps > 0 ? { casesWithLlmSteps, totalLlmSteps } : {}),
    ...(tokenUsage ? { casesWithTokenUsage: tokenUsages.length, tokenUsage } : {}),
    ...(casesWithToolOutcomes > 0 && casesWithToolOutcomes === casesWithToolAttempts
      ? {
          casesWithToolAttempts,
          ...counts,
          toolSuccessRate: toolSuccessRate(counts),
          toolBreakdown,
          ...(options.recovery
            ? {
                casesWithFailedAttempts,
                recoveredCases,
                recoveryRate:
                  casesWithFailedAttempts > 0 ? recoveredCases / casesWithFailedAttempts : null,
              }
            : {}),
        }
      : casesWithToolAttempts > 0
        ? { casesWithToolAttempts, attempted: counts.attempted }
        : {}),
    ...(attemptsWithPageTiming > 0
      ? {
          pageTimingSummary: {
            attemptsWithPageTiming,
            eventTimingEntries: hasEventTiming ? eventTimingEntries : null,
            maxEventTimingMs,
            loafEntries: hasLoaf ? loafEntries : null,
            maxLoafDurationMs,
            totalLoafBlockingMs: hasLoaf ? Math.round(totalLoafBlockingMs * 10) / 10 : null,
            maxPaintSettleMs,
          },
        }
      : {}),
  };
}
