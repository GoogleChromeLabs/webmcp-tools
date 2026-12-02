/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { describe, it } from "node:test";
import { buildTestResults } from "../evaluator/browserEvaluator.js";
import { buildCaseRunMetrics, summarizeCaseMetrics } from "../evaluator/caseMetrics.js";
import { caseMetricsSummaryItems } from "../report/caseMetricsFormat.js";
import { renderReport } from "../report/report.js";
import type { Config } from "../types/config.js";
import type { AttemptedToolCallMetric, Eval, TestResult } from "../types/evals.js";

const mockConfig: Config = {
  toolSchemaFile: "tools.json",
  evalsFile: "evals.json",
  backend: "vercel",
  model: "test",
  chromeChannel: "chrome-canary",
};

describe("page-side interaction timing metrics", () => {
  it("preserves null for unsupported APIs and rolls up LoAF, Event Timing, and paint settle", () => {
    const a1: AttemptedToolCallMetric = {
      invocationId: "inv-1",
      functionName: "searchFlights",
      arguments: { origin: "LON", destination: "NYC" },
      outcome: "completed",
      durationMs: 205,
      pageTiming: {
        eventTimingSupported: true,
        eventTimingCount: 0,
        maxEventTimingMs: null,
        loafSupported: true,
        loafCount: 1,
        maxLoafDurationMs: 100.2,
        totalLoafBlockingMs: 50.1,
        loafInvokers: ["TimerHandler:setTimeout"],
        paintSettleMs: 16.4,
        toolActivatedDeltaMs: -201.1,
      },
    };
    const a2: AttemptedToolCallMetric = {
      invocationId: "inv-2",
      functionName: "listFlights",
      arguments: {},
      outcome: "completed",
      durationMs: 12,
      pageTiming: {
        eventTimingSupported: true,
        eventTimingCount: 0,
        maxEventTimingMs: null,
        loafSupported: false,
        loafCount: null,
        maxLoafDurationMs: null,
        totalLoafBlockingMs: null,
        loafInvokers: [],
        paintSettleMs: 8.2,
        toolActivatedDeltaMs: null,
      },
    };

    const evalCase: Eval = {
      name: "flight-search-readiness",
      messages: [{ role: "user", type: "message", content: "Search LON to NYC" }],
      expectedCall: [{ functionName: "searchFlights" }],
    };
    const metrics = buildCaseRunMetrics({ toolAttempts: [a1, a2], durationMs: 240 });
    const rows = buildTestResults(
      evalCase,
      [{ functionName: "searchFlights", args: {}, result: {} }],
      {},
      [],
      1,
      [],
      metrics,
    );

    const summary = summarizeCaseMetrics(rows as TestResult[]);
    assert.ok(summary?.pageTimingSummary);
    assert.strictEqual(summary!.pageTimingSummary!.attemptsWithPageTiming, 2);
    assert.strictEqual(summary!.pageTimingSummary!.eventTimingEntries, 0);
    assert.strictEqual(summary!.pageTimingSummary!.maxEventTimingMs, null);
    assert.strictEqual(summary!.pageTimingSummary!.loafEntries, 1);
    assert.strictEqual(summary!.pageTimingSummary!.maxLoafDurationMs, 100.2);
    assert.strictEqual(summary!.pageTimingSummary!.totalLoafBlockingMs, 50.1);
    assert.strictEqual(summary!.pageTimingSummary!.maxPaintSettleMs, 16.4);

    const items = new Map(
      caseMetricsSummaryItems(summary!).map((item) => [item.label, item.value]),
    );
    assert.strictEqual(items.get("page timing attempts"), "2");
    assert.strictEqual(items.get("event timing entries"), "0");
    assert.strictEqual(items.get("long animation frames"), "1 (max 100.2 ms, blocking 50.1 ms)");
    assert.strictEqual(items.get("max paint settle"), "16.4 ms");

    const html = renderReport(mockConfig, {
      results: rows as TestResult[],
      testCount: 1,
      passCount: 1,
      failCount: 0,
      errorCount: 0,
      caseMetricsSummary: summary,
    });
    assert.match(html, /page timing attempts: 2/);
    assert.match(html, /event timing entries: 0/);
    assert.match(html, /long animation frames: 1 \(max 100\.2 ms, blocking 50\.1 ms\)/);
    assert.match(html, /max paint settle: 16\.4 ms/);
  });

  it("omits pageTimingSummary when no attempts captured page timing", () => {
    const evalCase: Eval = {
      name: "no-page-timing",
      messages: [{ role: "user", type: "message", content: "hi" }],
      expectedCall: [{ functionName: "ping" }],
    };
    const metrics = buildCaseRunMetrics({
      toolAttempts: [
        {
          invocationId: "inv-1",
          functionName: "ping",
          arguments: {},
          outcome: "completed",
          durationMs: 5,
        },
      ],
      durationMs: 10,
    });
    const rows = buildTestResults(
      evalCase,
      [{ functionName: "ping", args: {}, result: {} }],
      {},
      [],
      1,
      [],
      metrics,
    );
    const summary = summarizeCaseMetrics(rows as TestResult[]);
    assert.strictEqual(summary?.pageTimingSummary, undefined);
  });
});
