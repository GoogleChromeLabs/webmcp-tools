/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The wording of case metrics. The HTML reports and the console summaries both
 * render these items, so every surface says the same thing in the same words.
 * An item appears only when its measurement exists: page tool attempts need a
 * page (`local` has none), LLM steps and tokens need a model the harness can
 * observe (`--extension` has none).
 */

import type {
  AttemptedToolCallMetric,
  CaseMetricsSummary,
  CaseRunMetrics,
  ToolAttemptCounts,
} from "../types/evals.js";
import { formatTokenUsage } from "../utils/tokenUsage.js";

export type MetricItem = { label: string; value: string };

/** One case/run as a table row needs it. */
export type CaseRunRow = { name: string; runIndex: number; metrics: CaseRunMetrics };

export type MetricsTable = { headers: string[]; rows: string[][] };

/** A share from 0 to 1 as a percentage with one decimal, for example `66.7%`. */
function formatPercent(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

/** A known duration in milliseconds, or `unavailable`. */
export function formatMs(durationMs: number | null | undefined): string {
  return typeof durationMs === "number" ? `${durationMs} ms` : "unavailable";
}

/** `2/3 case runs`: how many of the case runs reported the measurement. */
function coverage(casesWith: number, summary: CaseMetricsSummary): string {
  return `${casesWith}/${summary.caseCount} case runs`;
}

/**
 * The page tool call outcome counts of one case's metrics or of a rollup.
 * `undefined` when tools were not executed on a real page (`local`).
 */
function toolAttemptCountsOf(metrics: Partial<ToolAttemptCounts>): ToolAttemptCounts | undefined {
  if (metrics.completed === undefined) return undefined;
  const completed = metrics.completed;
  const errors = metrics.errors ?? 0;
  const pending = metrics.pending ?? 0;
  return {
    attempted: completed + errors + pending,
    completed,
    errors,
    reportedFailures: metrics.reportedFailures ?? 0,
    pending,
    unanswered: metrics.unanswered ?? 0,
  };
}

/**
 * Attempt counts as groups that add up to the total: an attempt succeeded,
 * reported a failure in its answer, ended in a protocol error, or was still
 * pending. The second and the last group are left out when they are empty.
 */
function formatToolAttemptCounts(counts: ToolAttemptCounts): string {
  const groups = [`succeeded ${counts.completed - counts.reportedFailures}`];
  if (counts.reportedFailures > 0) groups.push(`reported a failure ${counts.reportedFailures}`);
  groups.push(`errors ${counts.errors}`);
  if (counts.pending > 0) groups.push(`pending ${counts.pending}`);
  return `${counts.attempted} (${groups.join(", ")})`;
}

/** How one attempt ended, for the list of a case run's attempts. */
export function formatToolAttemptOutcome(attempt: AttemptedToolCallMetric): string {
  if (attempt.outcome === "pending") {
    return attempt.pendingReason === "form-submission"
      ? "pending — the form waits to be submitted"
      : "pending — no response before the case run ended";
  }
  const problem = attempt.error ?? attempt.reportedFailure;
  return `${attempt.outcome} (${formatMs(attempt.durationMs)})${problem ? ` — ${problem}` : ""}`;
}

/** "Case / tool metrics" when page tool outcomes were observed, "Case metrics" otherwise. */
export function caseMetricsHeading(summary: CaseMetricsSummary): string {
  return summary.completed === undefined ? "Case metrics" : "Case / tool metrics";
}

/**
 * What a reader has to know to read the rollup. Pass `extensionAgent` when a
 * browser extension was the agent, which the rollup itself cannot tell.
 */
export function caseMetricsNotes(
  summary: CaseMetricsSummary,
  options: { extensionAgent?: boolean } = {},
): string[] {
  const notes = ["A case run is one case in one run, however many steps it has."];
  if (summary.completed === undefined) {
    notes.push(
      "Tools are not executed on a real page in local runs, so there are no tool outcomes or durations.",
    );
  } else {
    notes.push(
      "A tool call succeeded when the tool answered and its answer did not report a failure.",
      "A pending tool call had not finished when its case run ended, so it is not part of the success rate.",
    );
  }
  if (Number.isFinite(summary.callEfficiency) || Number.isFinite(summary.argumentAccuracy)) {
    notes.push(
      "Call efficiency compares expected calls to calls made; argument accuracy is the share of expected argument fields matched.",
    );
  }
  if (options.extensionAgent) {
    notes.push(
      "The extension uses its own model, so its LLM steps and token usage cannot be observed.",
    );
  }
  notes.push(
    "A measurement that is not available is left out or shown as unavailable, never as zero.",
  );
  return notes;
}

/** The rollup across case runs, one item per measurement that exists. */
export function caseMetricsSummaryItems(summary: CaseMetricsSummary): MetricItem[] {
  const items: MetricItem[] = [
    { label: "case runs", value: `${summary.caseCount}` },
    {
      label: "case duration",
      value:
        summary.totalDurationMs === null
          ? "unavailable"
          : `total ${summary.totalDurationMs} ms, average ${Math.round(summary.totalDurationMs / summary.casesWithDuration)} ms (${coverage(summary.casesWithDuration, summary)})`,
    },
  ];

  const attempts = toolAttemptCountsOf(summary);
  if (attempts) {
    const finished = attempts.completed + attempts.errors;
    items.push({ label: "tool calls", value: formatToolAttemptCounts(attempts) });
    items.push({
      label: "tool success rate",
      value:
        typeof summary.toolSuccessRate === "number"
          ? `${formatPercent(summary.toolSuccessRate)} (${attempts.completed - attempts.reportedFailures} of ${finished} calls that finished)`
          : "unavailable (no call finished)",
    });
    if (attempts.unanswered > 0) {
      items.push({
        label: "tool calls without a response",
        value: `${attempts.unanswered} (the tool had not answered when the case run ended; it may hang)`,
      });
    }
  } else if (summary.attempted !== undefined && summary.casesWithToolAttempts) {
    items.push({
      label: "tool calls",
      value: `total ${summary.attempted}, average ${(summary.attempted / summary.casesWithToolAttempts).toFixed(1)} (${coverage(summary.casesWithToolAttempts, summary)})`,
    });
  }
  // With no failed call there is nothing to recover from, so there is no rate to give.
  if (summary.casesWithFailedAttempts && typeof summary.recoveryRate === "number") {
    items.push({
      label: "recovery",
      value: `${summary.recoveredCases ?? 0}/${summary.casesWithFailedAttempts} case runs with a failed tool call still passed (${formatPercent(summary.recoveryRate)})`,
    });
  }
  if (Number.isFinite(summary.callEfficiency) && summary.casesWithCallEfficiency) {
    items.push({
      label: "call efficiency",
      value: `average ${formatPercent(summary.callEfficiency!)} (${coverage(summary.casesWithCallEfficiency, summary)})`,
    });
  }
  if (Number.isFinite(summary.argumentAccuracy) && summary.casesWithArgumentAccuracy) {
    items.push({
      label: "argument accuracy",
      value: `average ${formatPercent(summary.argumentAccuracy!)} (${coverage(summary.casesWithArgumentAccuracy, summary)})`,
    });
  }
  if (summary.totalLlmSteps !== undefined && summary.casesWithLlmSteps) {
    items.push({
      label: "LLM steps",
      value: `total ${summary.totalLlmSteps}, average ${(summary.totalLlmSteps / summary.casesWithLlmSteps).toFixed(1)} (${coverage(summary.casesWithLlmSteps, summary)})`,
    });
  }
  const tokens = formatTokenUsage(summary.tokenUsage);
  if (tokens && summary.casesWithTokenUsage) {
    // Without a total there is nothing to call the total or to average.
    const total = summary.tokenUsage?.totalTokens;
    const totals =
      total === undefined
        ? tokens
        : `total ${tokens}, average ${Math.round(total / summary.casesWithTokenUsage)}`;
    items.push({
      label: "tokens",
      value: `${totals} (${coverage(summary.casesWithTokenUsage, summary)})`,
    });
  }
  const pt = summary.pageTimingSummary;
  if (pt) {
    items.push(
      { label: "page timing attempts", value: `${pt.attemptsWithPageTiming}` },
      {
        label: "event timing entries",
        value:
          pt.eventTimingEntries === null
            ? "unavailable"
            : `${pt.eventTimingEntries}${pt.maxEventTimingMs !== null ? ` (max ${pt.maxEventTimingMs} ms)` : ""}`,
      },
      {
        label: "long animation frames",
        value:
          pt.loafEntries === null
            ? "unavailable"
            : `${pt.loafEntries}${pt.maxLoafDurationMs !== null ? ` (max ${pt.maxLoafDurationMs} ms, blocking ${pt.totalLoafBlockingMs ?? 0} ms)` : ""}`,
      },
      {
        label: "max paint settle",
        value: pt.maxPaintSettleMs === null ? "unavailable" : `${pt.maxPaintSettleMs} ms`,
      },
    );
  }
  return items;
}

/** The metrics of one case run, one item per measurement that exists. */
export function caseRunMetricsItems(metrics: CaseRunMetrics): MetricItem[] {
  const items: MetricItem[] = [{ label: "duration", value: formatMs(metrics.durationMs) }];
  const attempts = toolAttemptCountsOf(metrics);
  if (attempts) {
    items.push({ label: "tool calls", value: formatToolAttemptCounts(attempts) });
  } else if (typeof metrics.attempted === "number") {
    items.push({ label: "tool calls", value: `${metrics.attempted}` });
  }
  if (Number.isFinite(metrics.callEfficiency)) {
    items.push({ label: "call efficiency", value: formatPercent(metrics.callEfficiency!) });
  }
  if (Number.isFinite(metrics.argumentAccuracy)) {
    items.push({ label: "argument accuracy", value: formatPercent(metrics.argumentAccuracy!) });
  }
  if (typeof metrics.llmSteps === "number") {
    items.push({ label: "LLM steps", value: `${metrics.llmSteps}` });
  }
  const tokens = formatTokenUsage(metrics.tokenUsage);
  if (tokens) {
    items.push({ label: "tokens", value: tokens });
  }
  return items;
}

/**
 * One row per case/run, in the order the results were produced. The step rows
 * of one case share one metrics object, which is how each case is listed once
 * even when two cases share a name.
 */
export function caseRunRows<T extends { metrics?: CaseRunMetrics; runIndex?: number }>(
  results: readonly T[],
  nameOf: (result: T) => string,
): CaseRunRow[] {
  const listed = new Set<CaseRunMetrics>();
  const rows: CaseRunRow[] = [];
  for (const result of results) {
    if (!result.metrics || listed.has(result.metrics)) continue;
    listed.add(result.metrics);
    rows.push({ name: nameOf(result), runIndex: result.runIndex ?? 1, metrics: result.metrics });
  }
  return rows;
}

/** The columns of `caseRunMetricsTable`, in order, by the label of their item. */
const CASE_RUN_COLUMNS = [
  ["duration", "Duration"],
  ["tool calls", "Tool calls"],
  ["call efficiency", "Call efficiency"],
  ["argument accuracy", "Arg accuracy"],
  ["LLM steps", "LLM steps"],
  ["tokens", "Tokens"],
] as const;

/**
 * One row per case run, so a reader can tell which case is slow or expensive.
 * A column appears when at least one case run has its measurement; a case run
 * without it shows `-`.
 */
export function caseRunMetricsTable(caseRuns: readonly CaseRunRow[]): MetricsTable {
  const cells = caseRuns.map(
    (caseRun) =>
      new Map(caseRunMetricsItems(caseRun.metrics).map((item) => [item.label, item.value])),
  );
  const columns = CASE_RUN_COLUMNS.filter(([label]) => cells.some((row) => row.has(label)));
  return {
    headers: ["Case", "Run", ...columns.map(([, header]) => header)],
    rows: caseRuns.map((caseRun, index) => [
      caseRun.name,
      `${caseRun.runIndex}`,
      ...columns.map(([label]) => cells[index].get(label) ?? "-"),
    ]),
  };
}

/** The per-tool breakdown, one row per tool. No rows when no page tool attempt was observed. */
export function toolMetricsTable(summary: CaseMetricsSummary): MetricsTable {
  return {
    headers: [
      "Tool",
      "Calls",
      "Succeeded",
      "Reported a failure",
      "Errors",
      "Pending",
      "Success rate",
      "Avg duration",
      "Max duration",
      "Case runs",
    ],
    rows: (summary.toolBreakdown ?? []).map((tool) => [
      tool.functionName,
      `${tool.attempted}`,
      `${tool.completed - tool.reportedFailures}`,
      `${tool.reportedFailures}`,
      `${tool.errors}`,
      tool.unanswered > 0
        ? `${tool.pending} (${tool.unanswered} without a response)`
        : `${tool.pending}`,
      tool.successRate === null ? "unavailable" : formatPercent(tool.successRate),
      tool.totalDurationMs === null
        ? "unavailable"
        : formatMs(Math.round(tool.totalDurationMs / tool.attemptsWithDuration)),
      formatMs(tool.maxDurationMs),
      `${tool.caseCount}`,
    ]),
  };
}

/** For each tool with a failed attempt, what one of those attempts said. */
export function toolFailureExamples(summary: CaseMetricsSummary): MetricItem[] {
  return (summary.toolBreakdown ?? []).flatMap((tool) =>
    tool.sampleFailure === undefined
      ? []
      : [{ label: tool.functionName, value: tool.sampleFailure }],
  );
}
