/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import type { LocalEvalResult, RunEvent } from "../evaluator/agentRunner.js";
import { formatCaseMetricsReport } from "../commands/index.js";
import { executeLocalEvals } from "../evaluator/localEvaluator.js";
import {
  collectSchemaProjectionsFromResults,
  formatSchemaProjectionReport,
} from "../evaluator/mappers.js";
import { caseRunRows } from "../report/caseMetricsFormat.js";
import { renderReport } from "../report/report.js";
import type { Config } from "../types/config.js";
import type { Eval } from "../types/evals.js";
import type { Tool } from "../types/tools.js";
import { mockModelReplying } from "./mockModel.js";

const config: Config = {
  toolSchemaFile: "tools.json",
  evalsFile: "evals.json",
  model: "test",
  chromeChannel: "chrome-canary",
};

/** A runner that answers each case with what `respond` returns for it. */
function runnerThat(respond: (test: Eval) => LocalEvalResult | Promise<LocalEvalResult>) {
  return { runLocalCase: async (test: Eval) => respond(test) };
}

/** A case that expects one `search` call per query. */
function searchCase(name: string, queries: string[]): Eval {
  return {
    name,
    messages: [{ role: "user", type: "message", content: `search ${queries.join(", ")}` }],
    expectedCall: queries.map((q) => ({ functionName: "search", arguments: { q } })),
  };
}

const searchCalls = (queries: string[]) =>
  queries.map((q) => ({ functionName: "search", args: { q } }));

describe("executeLocalEvals case metrics", () => {
  it("shares one metrics object across the step rows of a case and counts the case once", async () => {
    const deps = runnerThat(() => ({
      toolCalls: searchCalls(["a", "b"]),
      // Three agent-loop steps: two tool calls, then the final text.
      steps: [{}, {}, { text: "Done." }],
      llmSteps: 3,
      tokenUsage: { inputTokens: 300, outputTokens: 40, totalTokens: 340 },
    }));

    const results = await executeLocalEvals(
      [searchCase("two calls", ["a", "b"])],
      [],
      config,
      undefined,
      deps,
    );

    const rows = results.results;
    assert.strictEqual(rows.length, 2);
    const metrics = rows[0]!.metrics;
    assert.ok(metrics);
    assert.strictEqual(rows[1]!.metrics, metrics);

    const { durationMs, ...measured } = metrics;
    assert.ok(typeof durationMs === "number" && durationMs >= 0);
    // Tools are not executed on a real page in local runs, so calls are counted
    // under `attempted` with no outcome or duration fields.
    assert.deepStrictEqual(measured, {
      llmSteps: 3,
      tokenUsage: { inputTokens: 300, outputTokens: 40, totalTokens: 340 },
      callEfficiency: 1,
      argumentAccuracy: 1,
      attempted: 2,
    });

    // Two step rows, one case: step `passCount` is 2 while the case count is 1.
    assert.strictEqual(results.passCount, 2);
    assert.deepStrictEqual(results.caseMetricsSummary, {
      caseCount: 1,
      casesWithDuration: 1,
      totalDurationMs: durationMs,
      casesWithLlmSteps: 1,
      totalLlmSteps: 3,
      casesWithTokenUsage: 1,
      tokenUsage: { inputTokens: 300, outputTokens: 40, totalTokens: 340 },
      casesWithCallEfficiency: 1,
      callEfficiency: 1,
      casesWithArgumentAccuracy: 1,
      argumentAccuracy: 1,
      casesWithToolAttempts: 1,
      attempted: 2,
    });
  });

  it("measures how long each case took, and adds the cases up", async () => {
    const waits: Record<string, number> = { quick: 0, slow: 60 };
    const deps = runnerThat(async (test) => {
      await sleep(waits[test.name!]);
      return { toolCalls: searchCalls(["a"]), llmSteps: 1 };
    });

    const results = await executeLocalEvals(
      [searchCase("quick", ["a"]), searchCase("slow", ["a"])],
      [],
      config,
      undefined,
      deps,
    );

    const [quick, slow] = results.results.map((row) => row.metrics?.durationMs);
    assert.ok(typeof quick === "number" && typeof slow === "number");
    // Timers may fire a little early, so the bound is below the 60 ms wait.
    assert.ok(slow >= 50, `expected the slow case to take at least 50 ms, got ${slow}`);
    assert.ok(quick < slow, `expected ${quick} ms to be less than ${slow} ms`);
    assert.strictEqual(results.caseMetricsSummary?.casesWithDuration, 2);
    assert.strictEqual(results.caseMetricsSummary?.totalDurationMs, quick + slow);
  });

  it("leaves token usage out, not zero, when the runner reports none", async () => {
    const deps = runnerThat(() => ({ toolCalls: [], text: "Hi", llmSteps: 1 }));
    const greeting: Eval = {
      name: "greeting",
      messages: [{ role: "user", type: "message", content: "Hello" }],
      expectedCall: null,
    };

    const results = await executeLocalEvals([greeting], [], config, undefined, deps);

    const metrics = results.results[0]!.metrics;
    assert.ok(metrics);
    assert.deepStrictEqual(Object.keys(metrics).sort(), [
      "argumentAccuracy",
      "attempted",
      "callEfficiency",
      "durationMs",
      "llmSteps",
    ]);
    assert.strictEqual(metrics.llmSteps, 1);
    assert.strictEqual(metrics.callEfficiency, 1);
    assert.strictEqual(metrics.argumentAccuracy, 1);
    // The model answered with text: it made no tool calls, which is a real zero.
    assert.strictEqual(metrics.attempted, 0);

    const summary = results.caseMetricsSummary;
    assert.ok(summary);
    assert.strictEqual(summary.totalLlmSteps, 1);
    assert.strictEqual(summary.casesWithToolAttempts, 1);
    assert.strictEqual(summary.attempted, 0);
    assert.strictEqual("completed" in summary, false);
    assert.strictEqual("casesWithTokenUsage" in summary, false);
    assert.strictEqual("tokenUsage" in summary, false);
  });

  it("reports zero LLM steps when the first request fails", async (t) => {
    t.mock.method(console, "error", () => {});
    const deps = runnerThat(() => ({
      toolCalls: [],
      llmSteps: 0,
      error: new Error("invalid API key"),
    }));

    const results = await executeLocalEvals(
      [searchCase("no key", ["a"])],
      [],
      config,
      undefined,
      deps,
    );

    assert.strictEqual(results.errorCount, 1);
    const row = results.results[0]!;
    assert.strictEqual(row.outcome, "error");
    assert.ok(row.metrics);
    assert.deepStrictEqual(Object.keys(row.metrics).sort(), ["durationMs", "llmSteps"]);
    assert.strictEqual(row.metrics.llmSteps, 0);
    assert.strictEqual(results.caseMetricsSummary?.casesWithLlmSteps, 1);
    assert.strictEqual(results.caseMetricsSummary?.totalLlmSteps, 0);
  });

  it("keeps the steps and tokens of the steps that finished when the runner reports a failed run", async (t) => {
    t.mock.method(console, "error", () => {});
    const deps = runnerThat(() => ({
      toolCalls: [],
      steps: [
        {
          text: "",
          finishReason: "tool-calls",
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          toolCalls: [{ toolName: "search", input: { q: "a" } }],
          toolResults: [{ toolName: "search", result: {} }],
        },
      ],
      llmSteps: 1,
      tokenUsage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      termination: "error",
      error: new Error("rate limited"),
    }));

    const results = await executeLocalEvals(
      [searchCase("fails part-way", ["a"])],
      [],
      config,
      undefined,
      deps,
    );

    assert.strictEqual(results.errorCount, 1);
    assert.strictEqual(results.results.length, 1);
    const row = results.results[0]!;
    assert.strictEqual(row.outcome, "error");
    assert.strictEqual(row.termination, "error");
    assert.strictEqual(row.trajectory?.length, 1);
    assert.strictEqual(row.trajectory?.[0]?.finishReason, "tool-calls");
    assert.ok(row.metrics);
    assert.strictEqual(typeof row.metrics.durationMs, "number");
    assert.strictEqual(row.metrics.llmSteps, 1);
    assert.deepStrictEqual(row.metrics.tokenUsage, {
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
    });
    // The run failed, so which tool calls the model made is not known.
    assert.strictEqual("attempted" in row.metrics, false);
    assert.deepStrictEqual(results.caseMetricsSummary?.tokenUsage, {
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
    });
  });

  it("keeps the duration of a case whose runner throws", async (t) => {
    t.mock.method(console, "error", () => {});
    const deps = runnerThat(() => {
      throw new Error("no network");
    });

    const results = await executeLocalEvals(
      [searchCase("throws", ["a"])],
      [],
      config,
      undefined,
      deps,
    );

    assert.strictEqual(results.errorCount, 1);
    const row = results.results[0]!;
    assert.strictEqual(row.outcome, "error");
    assert.ok(row.metrics);
    assert.deepStrictEqual(Object.keys(row.metrics), ["durationMs"]);
    assert.strictEqual(results.caseMetricsSummary?.caseCount, 1);
  });

  it("counts a case once when an error row follows its step rows", async (t) => {
    t.mock.method(console, "error", () => {});
    const deps = runnerThat(() => ({
      toolCalls: searchCalls(["a", "b"]),
      llmSteps: 2,
      tokenUsage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    }));
    let failed = false;
    const failOnFirstProgress = (event: RunEvent) => {
      if (event.type === "progress" && !failed) {
        failed = true;
        throw new Error("the progress reporter broke");
      }
    };

    const results = await executeLocalEvals(
      [searchCase("two calls", ["a", "b"])],
      [],
      config,
      failOnFirstProgress,
      deps,
    );

    assert.deepStrictEqual(
      results.results.map((row) => row.outcome),
      ["pass", "error"],
    );
    assert.strictEqual(results.results[0]!.metrics, results.results[1]!.metrics);
    assert.strictEqual(results.results[0]!.metrics?.callEfficiency, undefined);
    assert.strictEqual(results.results[0]!.metrics?.argumentAccuracy, undefined);
    const summary = results.caseMetricsSummary;
    assert.strictEqual(summary?.caseCount, 1);
    assert.strictEqual(summary?.totalLlmSteps, 2);
    assert.strictEqual(summary?.tokenUsage?.totalTokens, 120);
    assert.strictEqual("callEfficiency" in (summary ?? {}), false);
    assert.strictEqual("argumentAccuracy" in (summary ?? {}), false);
  });

  it("rolls up every case of every run, and only the usage that was reported", async () => {
    const responses: Record<string, LocalEvalResult> = {
      "with usage": {
        toolCalls: searchCalls(["a"]),
        llmSteps: 2,
        tokenUsage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
      },
      "without usage": { toolCalls: searchCalls(["b"]), llmSteps: 1 },
    };
    const deps = runnerThat((test) => responses[test.name!]!);

    const results = await executeLocalEvals(
      [searchCase("with usage", ["a"]), searchCase("without usage", ["b"])],
      [],
      { ...config, runs: 2 },
      undefined,
      deps,
    );

    const summary = results.caseMetricsSummary;
    assert.ok(summary);
    assert.strictEqual(summary.caseCount, 4);
    assert.strictEqual(summary.casesWithDuration, 4);
    assert.strictEqual(summary.casesWithLlmSteps, 4);
    assert.strictEqual(summary.totalLlmSteps, 6);
    // Two of the four case runs reported usage. The other two are not counted as zero.
    assert.strictEqual(summary.casesWithTokenUsage, 2);
    assert.deepStrictEqual(summary.tokenUsage, {
      inputTokens: 200,
      outputTokens: 20,
      totalTokens: 220,
    });
  });

  it("prints a console summary without tool outcomes or durations", async () => {
    const deps = runnerThat(() => ({
      toolCalls: searchCalls(["a"]),
      llmSteps: 2,
      tokenUsage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
    }));

    const results = await executeLocalEvals(
      [searchCase("one call", ["a"])],
      [],
      config,
      undefined,
      deps,
    );
    assert.ok(results.caseMetricsSummary);
    const report = stripVTControlCharacters(
      formatCaseMetricsReport(
        results.caseMetricsSummary,
        caseRunRows(results.results, (row) => row.test.name ?? ""),
      ),
    );

    const lines = report.split("\n");
    assert.strictEqual(lines[0], "Case metrics (per case run)");
    assert.ok(lines.includes("  tool calls: total 1, average 1.0 (1/1 case runs)"));
    assert.ok(lines.includes("  call efficiency: average 100.0% (1/1 case runs)"));
    assert.ok(lines.includes("  argument accuracy: average 100.0% (1/1 case runs)"));
    assert.ok(lines.includes("  LLM steps: total 2, average 2.0 (1/1 case runs)"));
    assert.ok(lines.includes("  tokens: total 110 (in 100 / out 10), average 110 (1/1 case runs)"));
    assert.match(
      report,
      /Case.*Run.*Duration.*Tool calls.*Call efficiency.*Arg accuracy.*LLM steps.*Tokens/,
    );
    assert.match(report, /one call.*1.*\d+ ms.*1.*100\.0%.*100\.0%.*2.*110 \(in 100 \/ out 10\)/);
    assert.doesNotMatch(report, /Tool metrics|success rate|succeeded/i);
  });

  it("computes call efficiency and argument accuracy across mixed local cases and omits errored runs", async (t) => {
    t.mock.method(console, "error", () => {});
    const cases: Eval[] = [
      {
        name: "extra call and partial args",
        messages: [{ role: "user", type: "message", content: "find cheap shoes" }],
        expectedCall: [
          { functionName: "search", arguments: { q: "shoes", maxPrice: { $lte: 100 } } },
        ],
        maxCalls: 2,
      },
      {
        name: "prefix match",
        messages: [{ role: "user", type: "message", content: "find hats" }],
        expectedCall: [{ functionName: "search", arguments: { q: "hats" } }],
        matchMode: "prefix",
      },
      {
        name: "errored run",
        messages: [{ role: "user", type: "message", content: "boom" }],
        expectedCall: [{ functionName: "search", arguments: { q: "boom" } }],
      },
    ];
    const deps = runnerThat((test) => {
      if (test.name === "extra call and partial args") {
        return {
          toolCalls: [
            { functionName: "get_categories", args: {} },
            { functionName: "search", args: { q: "shoes", maxPrice: 150 } },
          ],
          llmSteps: 2,
        };
      }
      if (test.name === "prefix match") {
        return {
          toolCalls: [
            { functionName: "search", args: { q: "hats" } },
            { functionName: "get_cart", args: {} },
          ],
          llmSteps: 2,
        };
      }
      return { toolCalls: [], llmSteps: 0, error: new Error("upstream failure") };
    });

    const results = await executeLocalEvals(cases, [], config, undefined, deps);
    const byName = new Map(results.results.map((r) => [r.test.name, r.metrics]));

    assert.strictEqual(byName.get("extra call and partial args")?.callEfficiency, 0.5);
    assert.strictEqual(byName.get("extra call and partial args")?.argumentAccuracy, 0.5);
    assert.strictEqual(byName.get("prefix match")?.callEfficiency, 1);
    assert.strictEqual(byName.get("prefix match")?.argumentAccuracy, 1);
    assert.strictEqual(byName.get("errored run")?.callEfficiency, undefined);
    assert.strictEqual(byName.get("errored run")?.argumentAccuracy, undefined);

    assert.strictEqual(results.caseMetricsSummary?.casesWithCallEfficiency, 2);
    assert.strictEqual(results.caseMetricsSummary?.callEfficiency, 0.75);
    assert.strictEqual(results.caseMetricsSummary?.casesWithArgumentAccuracy, 2);
    assert.strictEqual(results.caseMetricsSummary?.argumentAccuracy, 0.75);
  });

  it("propagates runner termination status onto local result rows", async () => {
    const deps = runnerThat(() => ({
      toolCalls: searchCalls(["a"]),
      steps: [{ finishReason: "tool-calls" }],
      llmSteps: 1,
      termination: "step-limit",
    }));

    const results = await executeLocalEvals(
      [searchCase("capped", ["a"])],
      [],
      config,
      undefined,
      deps,
    );

    assert.strictEqual(results.results[0]?.termination, "step-limit");
  });

  it("propagates termination status when no tool calls are expected", async () => {
    const deps = runnerThat(() => ({
      toolCalls: [],
      text: "Hello!",
      steps: [{ text: "Hello!", finishReason: "stop" }],
      llmSteps: 1,
      termination: "completed",
    }));

    const results = await executeLocalEvals(
      [
        {
          name: "no tool needed",
          messages: [{ role: "user", type: "message", content: "Hi" }],
          expectedCall: null,
        },
      ],
      [],
      config,
      undefined,
      deps,
    );

    assert.strictEqual(results.results.length, 1);
    assert.strictEqual(results.results[0]?.outcome, "pass");
    assert.strictEqual(results.results[0]?.termination, "completed");
  });
});

describe("executeLocalEvals schema projection reporting", () => {
  it("surfaces stripped oneOf/anyOf from a mock-model local eval in results and HTML", async () => {
    const tools: Tool[] = [
      {
        functionName: "read_palette",
        description: "Read a sample",
        parameters: {
          type: "object",
          properties: {
            ink: { oneOf: [{ const: "ochre" }, { const: "teal" }] },
            label: { anyOf: [{ type: "string" }, { type: "null" }] },
          },
        },
        outputSchema: {
          type: "object",
          properties: { label: { type: "string" } },
          required: ["label"],
        },
      },
      {
        functionName: "plain",
        description: "No unions",
        parameters: {
          type: "object",
          properties: { q: { type: "string" } },
        },
      },
    ];
    const results = await executeLocalEvals(
      [
        {
          name: "static palette",
          messages: [{ role: "user", type: "message", content: "Read the sample." }],
          expectedCall: [],
        },
      ],
      tools,
      config,
      undefined,
      { model: mockModelReplying("Done") },
    );

    assert.strictEqual(results.errorCount, 0);
    // Caller-owned tools must not be mutated in place.
    assert.strictEqual(tools[0]!.schemaProjection, undefined);
    assert.strictEqual(tools[1]!.schemaProjection, undefined);
    assert.ok(results.schemaProjections);
    assert.strictEqual(results.schemaProjections!.length, 1);
    assert.strictEqual(results.schemaProjections![0]!.functionName, "read_palette");
    assert.ok(results.schemaProjections![0]!.strippedOneOfPaths.some((p) => p.includes("ink")));
    assert.ok(results.schemaProjections![0]!.strippedAnyOfPaths.some((p) => p.includes("label")));

    const reportSummaries = collectSchemaProjectionsFromResults(results);
    assert.strictEqual(reportSummaries.length, 1);
    const lines = formatSchemaProjectionReport(reportSummaries);
    assert.match(lines[0]!, /read_palette: stripped/);

    const html = renderReport(config, results);
    assert.match(html, /Schema projection diagnostics/);
    assert.match(html, /read_palette/);
    assert.match(html, /oneOf@/);
    assert.match(html, /anyOf@/);
  });

  it("sorts and deduplicates results.schemaProjections deterministically", async () => {
    const tools: Tool[] = [
      Object.freeze({
        functionName: "zeta_tool",
        description: "Zeta",
        parameters: { type: "object", properties: { a: { oneOf: [{ type: "string" }] } } },
      }),
      Object.freeze({
        functionName: "alpha_tool",
        description: "Alpha",
        parameters: { type: "object", properties: { b: { anyOf: [{ type: "number" }] } } },
      }),
    ];
    const results = await executeLocalEvals([], tools, config);
    assert.deepStrictEqual(
      results.schemaProjections?.map((s) => s.functionName),
      ["alpha_tool", "zeta_tool"],
    );
  });
});
