/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from "node:assert";
import { describe, it, mock } from "node:test";
import {
  formatCaseMetricsReport,
  formatSimulationRubricReport,
  getProgressBar,
  generateConsoleSummaryTable,
  generateSimulationSummaryTable,
  printConsoleSummary,
  printSimulationSummary,
  resolveExtensionCliOptions,
  warnDeprecatedBackendFlag,
  warnIgnoredExtensionFlags,
} from "../commands/index.js";
import { buildCaseRunMetrics, summarizeCaseMetrics } from "../evaluator/caseMetrics.js";
import type { SimulationResult, SimulationResults } from "../evaluator/simulationEvaluator.js";
import { caseRunRows } from "../report/caseMetricsFormat.js";
import type { CaseRunMetrics, TestResult } from "../types/evals.js";

// Helper to remove chalk ansi codes so we can match plain strings
function cleanAnsi(str: any): string {
  return String(str).replace(/\u001b\[\d+m/g, "");
}

describe("getProgressBar", () => {
  it("draws empty bar for 0 ratio", () => {
    const bar = getProgressBar(0, 10);
    assert.strictEqual(cleanAnsi(bar), "──────────");
  });

  it("draws half-filled bar for 0.5 ratio", () => {
    const bar = getProgressBar(0.5, 10);
    assert.strictEqual(cleanAnsi(bar), "━━━━━─────");
  });

  it("draws full bar for 1 ratio", () => {
    const bar = getProgressBar(1, 10);
    assert.strictEqual(cleanAnsi(bar), "━━━━━━━━━━");
  });

  it("clamps ratio values greater than 1", () => {
    const bar = getProgressBar(1.5, 10);
    assert.strictEqual(cleanAnsi(bar), "━━━━━━━━━━");
  });

  it("clamps negative ratio values to 0", () => {
    const bar = getProgressBar(-0.5, 10);
    assert.strictEqual(cleanAnsi(bar), "──────────");
  });

  it("handles NaN ratio gracefully by displaying empty bar", () => {
    const bar = getProgressBar(NaN, 10);
    assert.strictEqual(cleanAnsi(bar), "──────────");
  });

  it("respects custom bar size", () => {
    const bar = getProgressBar(0.5, 6);
    assert.strictEqual(cleanAnsi(bar), "━━━───");
  });
});

describe("generateConsoleSummaryTable", () => {
  it("properly groups and structures results by test case and run index", () => {
    const fakeResults = {
      results: [
        {
          runIndex: 1,
          stepIndex: 1,
          test: { name: "Test A", expectedCall: [{ functionName: "func1" }] },
          response: { functionName: "func1" },
          outcome: "pass",
        },
        {
          runIndex: 1,
          stepIndex: 2,
          test: { name: "Test A", expectedCall: [{ functionName: "func2" }] },
          response: { functionName: "func2" },
          outcome: "pass",
        },
        {
          runIndex: 2,
          stepIndex: 1,
          test: { name: "Test A", expectedCall: [{ functionName: "func1" }] },
          response: { functionName: "func1" },
          outcome: "pass",
        },
        {
          runIndex: 1,
          stepIndex: 1,
          test: { name: "Test B", expectedCall: [{ functionName: "func3" }] },
          response: { functionName: "func4" }, // Mismatch
          outcome: "fail",
        },
        {
          runIndex: 1,
          stepIndex: 2,
          test: { name: "Test B", expectedCall: [{ functionName: "func5" }] },
          response: null,
          outcome: "error",
          error: "Extension agent turn timed out after 120000 ms.",
        },
      ],
      passCount: 3,
    };

    const table = generateConsoleSummaryTable(fakeResults);

    // Let's assert on the row headers and structure
    // Grouping structure inserts:
    // - Overarching Test Case headers: "Test Case: Test A", "Test Case: Test B"
    // - Run grouping headers: " • [Run 1]", " • [Run 2]"
    // - Individual step entries
    const rows = Array.from(table as any).map((row: any) => {
      if (Array.isArray(row)) {
        return row.map((cell) => {
          if (cell && typeof cell === "object" && "content" in cell) {
            return cleanAnsi(cell.content);
          }
          return cleanAnsi(cell);
        });
      }
      return cleanAnsi(row);
    });

    const flatStrings = rows.flat();

    // Check we have grouped headers and the rows in correct order
    assert.ok(flatStrings.includes("Test Case: Test A"));
    assert.ok(flatStrings.includes(" • [Run 1]"));
    assert.ok(flatStrings.includes(" • [Run 2]"));
    assert.ok(flatStrings.includes("Test Case: Test B"));

    // Check content inside rows (excluding the headers)
    const stepRows = rows.filter((r) => r.length > 1) as string[][];
    assert.strictEqual(stepRows.length, 5);

    // Row 1: Step 1 of Test A, Run 1
    assert.strictEqual(stepRows[0][0], "1"); // stepIndex
    assert.strictEqual(stepRows[0][1], "PASS");
    assert.strictEqual(stepRows[0][2], "func1");
    assert.strictEqual(stepRows[0][3], "func1");

    // Row 4: Step 1 of Test B, Run 1 (failed)
    assert.strictEqual(stepRows[3][0], "1"); // stepIndex
    assert.strictEqual(stepRows[3][1], "FAIL");
    assert.strictEqual(stepRows[3][2], "func3");
    assert.strictEqual(stepRows[3][3], "func4");
    assert.match(stepRows[3][4], /Function mismatch/);

    // Row 5: Step 2 of Test B, Run 1 (error with response: null)
    assert.strictEqual(stepRows[4][0], "2");
    assert.strictEqual(stepRows[4][1], "ERROR");
    assert.strictEqual(stepRows[4][2], "func5");
    assert.strictEqual(stepRows[4][3], "-");
    assert.match(stepRows[4][4], /Extension agent turn timed out after 120000 ms/);
  });

  it("shortens long error messages to their first line and falls back when there is none", () => {
    const errorRow = (name: string, error?: string) => ({
      runIndex: 1,
      stepIndex: 1,
      test: { name, expectedCall: [{ functionName: "func1" }] },
      response: null,
      outcome: "error",
      ...(error !== undefined ? { error } : {}),
    });
    const table = generateConsoleSummaryTable({
      results: [errorRow("Long error", `${"x".repeat(100)}\nsecond line`), errorRow("No message")],
      passCount: 0,
    });

    const details = Array.from(table as any)
      .filter((row: any) => Array.isArray(row) && row.length > 1)
      .map((row: any) => cleanAnsi(row[4]));
    assert.deepStrictEqual(details, [`${"x".repeat(57)}...`, "Execution error"]);
  });

  it("annotates failed rows with (step-limit) when the agent loop hit maxSteps", () => {
    const table = generateConsoleSummaryTable({
      results: [
        {
          runIndex: 1,
          stepIndex: 1,
          test: { name: "Capped", expectedCall: [{ functionName: "func1" }] },
          response: { missing: "Did not execute this step" },
          outcome: "fail",
          termination: "step-limit",
        },
      ],
      passCount: 0,
    });

    const details = Array.from(table as any)
      .filter((row: any) => Array.isArray(row) && row.length > 1)
      .map((row: any) => cleanAnsi(row[4]));
    assert.deepStrictEqual(details, ["No tool called (step-limit)"]);
  });

  it("says no tool was called when the agent only replied with text or never reached a step", () => {
    const failedRow = (name: string, response: unknown) => ({
      runIndex: 1,
      stepIndex: 1,
      test: { name, expectedCall: [{ functionName: "func1" }] },
      response,
      outcome: "fail",
    });
    const table = generateConsoleSummaryTable({
      results: [
        failedRow("Text only", { text: "Done!" }),
        failedRow("Step not reached", { missing: "Did not execute this step" }),
      ],
      passCount: 0,
    });

    const cells = Array.from(table as any)
      .filter((row: any) => Array.isArray(row) && row.length > 1)
      .map((row: any) => [cleanAnsi(row[3]), cleanAnsi(row[4])]);
    assert.deepStrictEqual(cells, [
      ["-", "No tool called"],
      ["-", "No tool called"],
    ]);
  });
});

/** A case that carries its metrics on one result row, as `summarizeCaseMetrics` needs it. */
function metricsRow(name: string, metrics: CaseRunMetrics, runIndex = 1): TestResult {
  return {
    test: { name, messages: [], expectedCall: null },
    response: null,
    outcome: "pass",
    runIndex,
    stepIndex: 1,
    metrics,
  };
}

const TOKENS = { inputTokens: 100, outputTokens: 40, totalTokens: 140 };

/** What a run against a live page records: two cases, one failed call. */
function pageRows(): TestResult[] {
  return [
    metricsRow(
      "first case",
      buildCaseRunMetrics({
        durationMs: 120,
        llm: { llmSteps: 2, tokenUsage: TOKENS },
        toolAttempts: [
          {
            invocationId: "inv-1",
            functionName: "search",
            arguments: {},
            outcome: "completed",
            durationMs: 20,
          },
          {
            invocationId: "inv-2",
            functionName: "book",
            arguments: {},
            outcome: "error",
            durationMs: 5,
            error: `Tool execution error: boom\n${"x".repeat(300)}`,
          },
        ],
      }),
    ),
    metricsRow(
      "second case",
      buildCaseRunMetrics({
        durationMs: 130,
        llm: { llmSteps: 1, tokenUsage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 } },
        toolAttempts: [
          {
            invocationId: "inv-1",
            functionName: "search",
            arguments: {},
            outcome: "completed",
            durationMs: 40,
          },
        ],
      }),
    ),
  ];
}

/** What `local` records: tools are not executed on a live page, so only the call count is known. */
function localRows(): TestResult[] {
  return [
    metricsRow(
      "local case",
      buildCaseRunMetrics({
        durationMs: 80,
        llm: { llmSteps: 2, tokenUsage: TOKENS },
        toolCalls: 1,
      }),
    ),
  ];
}

function reportOf(rows: TestResult[]): string {
  const summary = summarizeCaseMetrics(rows);
  assert.ok(summary);
  return cleanAnsi(
    formatCaseMetricsReport(
      summary,
      caseRunRows(rows, (row) => row.test.name ?? ""),
    ),
  );
}

describe("formatCaseMetricsReport", () => {
  it("prints the rollup, one row per case run and one row per tool for runs with a page", () => {
    const report = reportOf(pageRows());
    const lines = report.split("\n");

    assert.deepStrictEqual(lines.slice(0, 7), [
      "Case / tool metrics (per case run)",
      "  case runs: 2",
      "  case duration: total 250 ms, average 125 ms (2/2 case runs)",
      "  tool calls: 3 (succeeded 2, errors 1)",
      "  tool success rate: 66.7% (2 of 3 calls that finished)",
      "  LLM steps: total 3, average 1.5 (2/2 case runs)",
      "  tokens: total 220 (in 160 / out 60), average 110 (2/2 case runs)",
    ]);
    // Which case is slow or expensive.
    assert.match(report, /Case.*Run.*Duration.*Tool calls.*LLM steps.*Tokens/);
    assert.match(
      report,
      /first case.*1.*120 ms.*2 \(succeeded 1, errors 1\).*2.*140 \(in 100 \/ out 40\)/,
    );
    assert.match(report, /second case.*1.*130 ms.*1 \(succeeded 1, errors 0\).*1.*80 \(in 60/);
    // Which tool is slow or broken.
    assert.ok(lines.includes("Tool metrics"));
    assert.match(report, /Tool.*Calls.*Succeeded.*Errors.*Pending.*Success rate.*Avg duration/);
    assert.match(report, /book.*1.*0.*0.*1.*0.*0\.0%.*5 ms.*5 ms.*1/);
    assert.match(report, /search.*2.*2.*0.*0.*0.*100\.0%.*30 ms.*40 ms.*2/);
  });

  it("keeps a tool's failure example on one line", () => {
    const lines = reportOf(pageRows()).split("\n");
    const heading = lines.indexOf("Failed tool calls, one example per tool");
    assert.notStrictEqual(heading, -1);
    assert.deepStrictEqual(lines.slice(heading + 1), ["  book: Tool execution error: boom"]);

    const longFailure = pageRows();
    longFailure[0].metrics!.toolAttempts![1].error = "y".repeat(300);
    const longLine = reportOf(longFailure).split("\n").at(-1);
    assert.strictEqual(longLine, `  book: ${"y".repeat(159)}…`);
  });

  it("prints tool calls without outcomes or durations for local runs", () => {
    const report = reportOf(localRows());
    assert.deepStrictEqual(report.split("\n").slice(0, 6), [
      "Case metrics (per case run)",
      "  case runs: 1",
      "  case duration: total 80 ms, average 80 ms (1/1 case runs)",
      "  tool calls: total 1, average 1.0 (1/1 case runs)",
      "  LLM steps: total 2, average 2.0 (1/1 case runs)",
      "  tokens: total 140 (in 100 / out 40), average 140 (1/1 case runs)",
    ]);
    assert.match(report, /Case.*Run.*Duration.*Tool calls.*LLM steps.*Tokens/);
    assert.match(report, /local case.*1.*80 ms.*1.*2.*140 \(in 100 \/ out 40\)/);
    assert.doesNotMatch(report, /Tool metrics/);
    assert.doesNotMatch(report, /success rate|succeeded/i);
  });

  it("lists a case with several step rows once", () => {
    // What the evaluators build: every step row of a case carries the same metrics object.
    const metrics = buildCaseRunMetrics({
      durationMs: 50,
      llm: { llmSteps: 3 },
      toolCalls: 2,
    });
    const rows = [
      { ...metricsRow("two steps", metrics), stepIndex: 1 },
      { ...metricsRow("two steps", metrics), stepIndex: 2 },
    ];

    const caseRuns = caseRunRows(rows, (row) => row.test.name ?? "");
    assert.deepStrictEqual(caseRuns, [{ name: "two steps", runIndex: 1, metrics }]);

    const report = reportOf(rows);
    assert.ok(report.split("\n").includes("  case runs: 1"));
    assert.strictEqual(report.split("two steps").length - 1, 1, "one table row for the case");
  });

  it("says the duration is unavailable, and leaves out what no case reported", () => {
    const report = reportOf([metricsRow("bare case", {})]);
    assert.deepStrictEqual(report.split("\n").slice(0, 3), [
      "Case metrics (per case run)",
      "  case runs: 1",
      "  case duration: unavailable",
    ]);
    assert.doesNotMatch(report, /LLM steps|tokens|tool/i);
  });
});

/** Everything the given function writes with `console.log`, without colors. */
function consoleOutputOf(print: () => void): string {
  const log = mock.method(console, "log", () => undefined);
  try {
    print();
    return log.mock.calls.map((call) => cleanAnsi(call.arguments[0])).join("\n");
  } finally {
    log.mock.restore();
  }
}

describe("printConsoleSummary", () => {
  const resultsOf = (rows: TestResult[]) => ({
    results: rows,
    testCount: rows.length,
    passCount: rows.length,
    failCount: 0,
    errorCount: 0,
    caseMetricsSummary: summarizeCaseMetrics(rows),
  });

  it("prints case and tool metrics under the step table for runs with a page", () => {
    const output = consoleOutputOf(() => printConsoleSummary(resultsOf(pageRows())));
    assert.match(output, /Pass count \(steps\): 2\/2/);
    assert.match(output, /Case \/ tool metrics \(per case run\)/);
    assert.match(output, /tool success rate: 66\.7%/);
    assert.match(output, /Tool metrics/);
  });

  it("prints case metrics without tool outcomes for local runs", () => {
    const output = consoleOutputOf(() => printConsoleSummary(resultsOf(localRows())));
    assert.match(output, /\nCase metrics \(per case run\)\n/);
    assert.match(output, /tool calls: total 1/);
    assert.doesNotMatch(output, /Case \/ tool metrics/);
    assert.doesNotMatch(output, /success rate|succeeded/i);
  });

  it("prints no metrics section when the results carry none", () => {
    const rows = [{ ...metricsRow("plain case", {}), metrics: undefined }];
    const output = consoleOutputOf(() =>
      printConsoleSummary({
        results: rows,
        testCount: 1,
        passCount: 1,
        failCount: 0,
        errorCount: 0,
      }),
    );
    assert.match(output, /Pass count \(steps\): 1\/1/);
    assert.doesNotMatch(output, /metrics/i);
  });
});

describe("resolveExtensionCliOptions", () => {
  it("returns no extension options without --extension, and defaults the confirm policy", () => {
    assert.deepStrictEqual(resolveExtensionCliOptions({}), {});
    assert.deepStrictEqual(
      resolveExtensionCliOptions({
        extension: "WebMCP Agent",
        userDataDir: "/tmp/chrome-profile",
        headless: true,
      }),
      {
        extension: "WebMCP Agent",
        userDataDir: "/tmp/chrome-profile",
        headless: true,
        confirmPolicy: "allow-once",
      },
    );
  });

  it("rejects extension-only flags without --extension and conflicting combinations", () => {
    for (const opts of [
      { browserUrl: "http://127.0.0.1:9222" },
      { confirmPolicy: "deny" as const },
      { turnTimeout: 60_000 },
    ]) {
      assert.throws(
        () => resolveExtensionCliOptions(opts),
        /--extension <id-or-name-or-path> is required/,
      );
    }
    assert.throws(
      () =>
        resolveExtensionCliOptions({
          extension: "WebMCP Agent",
          browserUrl: "http://127.0.0.1:9222",
          userDataDir: "/tmp/profile",
        }),
      /Cannot specify both --browser-url and --user-data-dir/,
    );
    assert.throws(
      () =>
        resolveExtensionCliOptions({
          extension: "WebMCP Agent",
          browserUrl: "http://127.0.0.1:9222",
          headless: true,
        }),
      /only applies when launching Chrome/,
    );
  });

  it("rejects an empty --extension value instead of falling back to the built-in agent", () => {
    for (const extension of ["", "   "]) {
      assert.throws(() => resolveExtensionCliOptions({ extension }), /--extension needs a value/);
    }
  });
});

describe("warnIgnoredExtensionFlags", () => {
  const warningsFor = (
    extOptions: Parameters<typeof warnIgnoredExtensionFlags>[0],
    cliKeys: string[],
    extraIgnored: Parameters<typeof warnIgnoredExtensionFlags>[2] = [],
  ): string[] => {
    const warn = mock.method(console, "warn", () => undefined);
    try {
      warnIgnoredExtensionFlags(
        extOptions,
        {
          getOptionValueSourceWithGlobals: (key: string) =>
            cliKeys.includes(key) ? "cli" : "default",
        },
        extraIgnored,
      );
      return warn.mock.calls.map((call) => cleanAnsi(call.arguments[0]));
    } finally {
      warn.mock.restore();
    }
  };

  it("names the global flags that an extension run ignores", () => {
    assert.deepStrictEqual(
      warningsFor(
        { extension: "WebMCP Agent", browserUrl: "http://127.0.0.1:9222" },
        ["model", "maxSteps", "chromeChannel"],
        [{ key: "model", flag: "--model" }],
      ),
      [
        "⚠ Warning: --model, --max-steps are ignored when --extension is set.",
        "⚠ Warning: --chrome-channel is ignored with --browser-url, because webmcp-evals attaches to the running Chrome instead of launching one.",
      ],
    );
  });

  it("stays quiet without --extension, for defaults, and for --chrome-channel when Chrome is launched", () => {
    assert.deepStrictEqual(warningsFor({}, ["maxSteps"]), []);
    assert.deepStrictEqual(warningsFor({ extension: "WebMCP Agent" }, []), []);
    assert.deepStrictEqual(warningsFor({ extension: "WebMCP Agent" }, ["chromeChannel"]), []);
  });
});

describe("warnDeprecatedBackendFlag", () => {
  const warnFor = (value?: string): string[] => {
    const warn = mock.method(console, "warn", () => undefined);
    try {
      warnDeprecatedBackendFlag(value);
      return warn.mock.calls.map((call) => cleanAnsi(call.arguments[0]));
    } finally {
      warn.mock.restore();
    }
  };

  it("stays quiet when --backend is not passed", () => {
    assert.deepStrictEqual(warnFor(undefined), []);
  });

  it("prints provider-specific migration hints for gemini and ollama, and a generic warning otherwise", () => {
    assert.deepStrictEqual(warnFor("gemini"), [
      "⚠ Warning: --backend is deprecated and ignored. Gemini models run through the built-in AI SDK by default (e.g. --model google:gemini-3.5-flash).",
    ]);
    assert.deepStrictEqual(warnFor("  OLLAMA "), [
      "⚠ Warning: --backend is deprecated and ignored. Select Ollama models with --model ollama:<model> instead (e.g. --model ollama:qwen2.5:14b).",
    ]);
    assert.deepStrictEqual(warnFor("vercel"), [
      "⚠ Warning: --backend is deprecated and ignored. All models now run through the built-in AI SDK via --model.",
    ]);
  });
});

describe("generateSimulationSummaryTable", () => {
  const simulationResult = (overrides: Partial<SimulationResult> = {}): SimulationResult =>
    ({
      simulation: {
        name: "Removes the cap",
        userScenario: "You want the hat gone.",
        maxTurns: 4,
        rubrics: [{ id: "cap-out", criterion: "The cap is out of the cart." }],
      },
      runIndex: 1,
      outcome: "pass",
      verdict: {
        passed: true,
        rubricResults: [
          {
            id: "cap-out",
            criterion: "The cap is out of the cart.",
            passed: true,
            reasoning: "removeFromCart came back without the cap.",
            evidence: ["removeFromCart -> ok"],
            evaluator: "llm",
          },
        ],
        turnsUsed: 2,
        durationMs: 500,
        endedBy: "user",
      },
      ...overrides,
    }) as SimulationResult;

  const rowsOf = (results: SimulationResults): string[][] =>
    Array.from(generateSimulationSummaryTable(results) as any).map((row: any) =>
      (row as any[]).map((cell) =>
        cell && typeof cell === "object" && "content" in cell
          ? cleanAnsi(cell.content)
          : cleanAnsi(cell),
      ),
    );

  it("groups runs of one simulation under it with an aggregate pass rate", () => {
    const rows = rowsOf({
      results: [
        simulationResult({ runIndex: 1 }),
        simulationResult({
          runIndex: 2,
          outcome: "fail",
          verdict: {
            passed: false,
            rubricResults: [
              {
                id: "cap-out",
                criterion: "The cap is out of the cart.",
                passed: false,
                reasoning: "The cart still contained the cap.",
                evidence: ["getCart -> cap present"],
                evaluator: "llm",
              },
            ],
            turnsUsed: 4,
            durationMs: 900,
            endedBy: "maxTurns",
          },
        }),
      ],
      simulationCount: 1,
      passCount: 1,
      failCount: 1,
      errorCount: 0,
    });

    assert.strictEqual(rows[0][0], "Simulation: Removes the cap (1/2 passed)");
    const runRows = rows.filter((row) => row.length > 1);
    assert.strictEqual(runRows.length, 2);
    assert.deepStrictEqual(runRows[0], [
      "1",
      "PASS",
      "2",
      "user",
      "removeFromCart came back without the cap.",
    ]);
    assert.deepStrictEqual(runRows[1], [
      "2",
      "FAIL",
      "4",
      "maxTurns",
      "The cart still contained the cap.",
    ]);
  });

  it("states a reason on every row, so a failure is legible without the report", () => {
    const runRows = rowsOf({
      results: [
        simulationResult({
          outcome: "error",
          verdict: undefined,
          error: "setup call 1 (addToCart) failed: out of stock",
        }),
      ],
      simulationCount: 1,
      passCount: 0,
      failCount: 0,
      errorCount: 1,
    }).filter((row) => row.length > 1);

    assert.strictEqual(runRows[0][1], "ERROR");
    assert.match(runRows[0][4], /setup call 1 \(addToCart\) failed/);
  });

  it("shows a decision model's probability against the threshold when it writes no reasoning", () => {
    const runRows = rowsOf({
      results: [
        simulationResult({
          outcome: "fail",
          verdict: {
            passed: false,
            rubricResults: [
              {
                id: "cap-out",
                criterion: "The cap is out of the cart.",
                passed: false,
                probability: 0.2,
                threshold: 0.5,
                evaluator: "decision-model",
              },
            ],
            turnsUsed: 2,
            durationMs: 500,
            endedBy: "user",
          },
        }),
      ],
      simulationCount: 1,
      passCount: 0,
      failCount: 1,
      errorCount: 0,
    }).filter((row) => row.length > 1);

    assert.match(runRows[0][4], /The cap is out of the cart\. \(p=0\.2 >= 0\.5\)/);
  });

  it("summarizes the first failed DOM assertion without requiring the HTML report", () => {
    const assertion = {
      type: "dom" as const,
      selector: "[data-testid='cart-item']",
      expect: { count: 1 },
    };
    const runRows = rowsOf({
      results: [
        simulationResult({
          outcome: "fail",
          verdict: undefined,
          assertionResults: [
            {
              assertion,
              outcome: "fail",
              expected: 1,
              actual: 2,
            },
          ],
        }),
      ],
      simulationCount: 1,
      passCount: 0,
      failCount: 1,
      errorCount: 0,
    }).filter((row) => row.length > 1);

    assert.match(runRows[0][4], /DOM \[data-testid='cart-item'\] count: expected 1, got 2/);
  });

  it("states how many deterministic checks passed when no judge was used", () => {
    const runRows = rowsOf({
      results: [
        simulationResult({
          verdict: undefined,
          assertionResults: [
            {
              assertion: { type: "dom", selector: "#status", expect: { exists: true } },
              outcome: "pass",
              expected: true,
              actual: true,
            },
            {
              assertion: { type: "dom", selector: ".item", expect: { count: 1 } },
              outcome: "pass",
              expected: 1,
              actual: 1,
            },
          ],
        }),
      ],
      simulationCount: 1,
      passCount: 1,
      failCount: 0,
      errorCount: 0,
    }).filter((row) => row.length > 1);

    assert.strictEqual(runRows[0][4], "2 DOM assertions passed");
  });

  it("truncates reasoning to its first line", () => {
    const runRows = rowsOf({
      results: [
        simulationResult({
          verdict: {
            passed: true,
            rubricResults: [
              {
                id: "cap-out",
                criterion: "The cap is out of the cart.",
                passed: true,
                reasoning: `Short first line.\nA second paragraph the console has no room for.`,
                evidence: ["x"],
                evaluator: "llm",
              },
            ],
            turnsUsed: 1,
            durationMs: 1,
            endedBy: "user",
          },
        }),
      ],
      simulationCount: 1,
      passCount: 1,
      failCount: 0,
      errorCount: 0,
    }).filter((row) => row.length > 1);

    assert.strictEqual(runRows[0][4], "Short first line.");
  });

  it("names the pass count and first failing rubric on multi-rubric runs", () => {
    const runRows = rowsOf({
      results: [
        simulationResult({
          outcome: "fail",
          verdict: {
            passed: false,
            rubricResults: [
              {
                id: "cap-out",
                criterion: "The cap is out of the cart.",
                passed: true,
                reasoning: "Cap was removed.",
                evidence: ["removeFromCart -> ok"],
              },
              {
                id: "jacket-kept",
                criterion: "The jacket is still in the cart.",
                passed: false,
                reasoning: "Jacket disappeared.",
                evidence: ["getCart -> []"],
              },
            ],
            turnsUsed: 2,
            durationMs: 200,
            endedBy: "user",
          },
        }),
        simulationResult({
          runIndex: 2,
          outcome: "pass",
          verdict: {
            passed: true,
            rubricResults: [
              {
                id: "cap-out",
                criterion: "The cap is out of the cart.",
                passed: true,
                reasoning: "Cap was removed.",
                evidence: ["removeFromCart -> ok"],
              },
              {
                criterion: "The jacket is still in the cart.",
                passed: true,
                reasoning: "Jacket kept.",
                evidence: ["getCart -> [jacket]"],
              },
            ],
            turnsUsed: 2,
            durationMs: 200,
            endedBy: "user",
          },
        }),
      ],
      simulationCount: 1,
      passCount: 1,
      failCount: 1,
      errorCount: 0,
    }).filter((row) => row.length > 1);

    assert.strictEqual(runRows[0][4], "1/2 rubrics (jacket-kept): Jacket disappeared.");
    assert.strictEqual(runRows[1][4], "2/2 rubrics passed: Cap was removed.");
  });

  it("falls back to the failed rubric criterion when reasoning is omitted or blank", () => {
    const domAssertions = [
      {
        assertion: { type: "dom" as const, selector: "#cart", expect: { exists: true } },
        outcome: "pass" as const,
        expected: true,
        actual: true,
      },
    ];
    const runRows = rowsOf({
      results: [
        simulationResult({
          outcome: "fail",
          assertionResults: domAssertions,
          verdict: {
            passed: false,
            rubricResults: [
              {
                id: "cap-out",
                criterion: "The cap is out of the cart.",
                passed: false,
                reasoning: "   ",
              },
            ],
            turnsUsed: 1,
            durationMs: 100,
            endedBy: "user",
          },
        }),
        simulationResult({
          runIndex: 2,
          outcome: "fail",
          assertionResults: domAssertions,
          verdict: {
            passed: false,
            rubricResults: [
              {
                id: "cap-out",
                criterion: "The cap is out of the cart.",
                passed: false,
              },
            ],
            turnsUsed: 1,
            durationMs: 100,
            endedBy: "user",
          },
        }),
      ],
      simulationCount: 1,
      passCount: 0,
      failCount: 2,
      errorCount: 0,
    }).filter((row) => row.length > 1);

    assert.strictEqual(runRows[0][4], "The cap is out of the cart.");
    assert.strictEqual(runRows[1][4], "The cap is out of the cart.");
  });

  it("uses positional #N labels for unnamed failing rubrics and truncates long reasons", () => {
    const longReasoning =
      "The cart still contained the cap even after the assistant claimed success.";
    const runRows = rowsOf({
      results: [
        simulationResult({
          outcome: "fail",
          verdict: {
            passed: false,
            rubricResults: [
              {
                criterion: "First rubric.",
                passed: true,
                reasoning: "Passed.",
                evidence: ["toolA -> ok"],
              },
              {
                criterion: "Second rubric.",
                passed: false,
                reasoning: longReasoning,
                evidence: ["getCart -> cap"],
              },
              {
                id: "third",
                criterion: "Third rubric.",
                passed: false,
                reasoning: "Also failed.",
                evidence: ["getCart -> missing jacket"],
              },
            ],
            turnsUsed: 2,
            durationMs: 200,
            endedBy: "user",
          },
        }),
      ],
      simulationCount: 1,
      passCount: 0,
      failCount: 1,
      errorCount: 0,
    }).filter((row) => row.length > 1);

    assert.strictEqual(runRows[0][4].length, 64);
    assert.ok(runRows[0][4].startsWith("1/3 rubrics (#2): The cart still"));
    assert.ok(runRows[0][4].endsWith("…"));
  });

  it("falls back to the conversation when there is no verdict to read turns from", () => {
    const runRows = rowsOf({
      results: [
        simulationResult({
          outcome: "error",
          verdict: undefined,
          error: "the conversation broke off: the model hung up",
          conversation: {
            turns: [],
            turnsUsed: 3,
            agentTurnsStarted: 3,
            durationMs: 10,
            endedBy: "error",
          },
        }),
      ],
      simulationCount: 1,
      passCount: 0,
      failCount: 0,
      errorCount: 1,
    }).filter((row) => row.length > 1);

    assert.strictEqual(runRows[0][2], "3");
    assert.strictEqual(runRows[0][3], "error");
  });

  it("prints the case metrics of a simulation run in the words every command uses", () => {
    const failedCall = buildCaseRunMetrics({
      durationMs: 900,
      llm: { llmSteps: 3, tokenUsage: TOKENS },
      toolAttempts: [
        {
          invocationId: "inv-1",
          functionName: "removeFromCart",
          arguments: {},
          outcome: "completed",
          durationMs: 30,
          reportedFailure: "tool reported failure: Unknown item",
        },
        {
          invocationId: "inv-2",
          functionName: "removeFromCart",
          arguments: {},
          outcome: "completed",
          durationMs: 20,
        },
      ],
    });
    const results = [simulationResult({ metrics: failedCall })];
    const output = consoleOutputOf(() =>
      printSimulationSummary(
        {
          results,
          simulationCount: 1,
          passCount: 1,
          failCount: 0,
          errorCount: 0,
          caseMetricsSummary: summarizeCaseMetrics(results, { recovery: true }),
        },
        "http://localhost:5173",
      ),
    );

    assert.match(output, /Passed: 1\/1 \(100\.0%\) across 1 simulation\(s\)/);
    assert.match(output, /Case \/ tool metrics \(per case run\)/);
    assert.match(output, /case duration: total 900 ms, average 900 ms \(1\/1 case runs\)/);
    assert.match(output, /tool calls: 2 \(succeeded 1, reported a failure 1, errors 0\)/);
    assert.match(output, /tool success rate: 50\.0% \(1 of 2 calls that finished\)/);
    assert.match(
      output,
      /recovery: 1\/1 case runs with a failed tool call still passed \(100\.0%\)/,
    );
    assert.match(output, /LLM steps: total 3, average 3\.0 \(1\/1 case runs\)/);
    assert.match(output, /Removes the cap.*1.*900 ms.*2 \(succeeded 1, reported a failure 1/);
    assert.match(output, /removeFromCart: tool reported failure: Unknown item/);
  });

  it("prints no metrics section when the simulation results carry none", () => {
    const output = consoleOutputOf(() =>
      printSimulationSummary(
        {
          results: [simulationResult()],
          simulationCount: 1,
          passCount: 1,
          failCount: 0,
          errorCount: 0,
        },
        "http://localhost:5173",
      ),
    );
    assert.match(output, /Passed: 1\/1/);
    assert.match(output, /Rubric details/);
    assert.match(output, /PASS \[cap-out\] The cap is out of the cart\./);
    assert.match(output, /Reasoning: removeFromCart came back without the cap\./);
    assert.match(output, /removeFromCart -> ok/);
    assert.doesNotMatch(output, /metrics/i);
  });

  it("prints all rubrics, cited evidence, and cross-run pass rates in formatSimulationRubricReport", () => {
    const baseSimulation = {
      name: "Removes the cap and keeps the jacket",
      userScenario: "Remove the cap.",
      maxTurns: 4,
      rubrics: [
        { id: "cap-out", criterion: "The cap is out of the cart." },
        { criterion: "The jacket is still in the cart." },
      ],
    };
    const rendered = cleanAnsi(
      formatSimulationRubricReport({
        results: [
          simulationResult({
            simulation: baseSimulation,
            runIndex: 1,
            outcome: "fail",
            verdict: {
              passed: false,
              rubricResults: [
                {
                  id: "cap-out",
                  criterion: "The cap is out of the cart.",
                  passed: false,
                  reasoning: "Cap remained in cart.\nSecond detail line.",
                  evidence: ["getCart -> [cap]"],
                },
                {
                  criterion: "The jacket is still in the cart.",
                  passed: false,
                  reasoning: "Jacket was dropped.",
                  evidence: ["removeFromCart -> jacket", "getCart -> [cap]"],
                },
              ],
              turnsUsed: 2,
              durationMs: 400,
              endedBy: "user",
            },
          }),
          simulationResult({
            simulation: baseSimulation,
            runIndex: 2,
            outcome: "pass",
            verdict: {
              passed: true,
              rubricResults: [
                {
                  id: "cap-out",
                  criterion: "The cap is out of the cart.",
                  passed: true,
                  reasoning: "Cap removed.",
                  evidence: ["removeFromCart -> cap"],
                },
                {
                  criterion: "The jacket is still in the cart.",
                  passed: true,
                  reasoning: "Jacket still there.",
                  evidence: ["getCart -> [jacket]"],
                },
              ],
              turnsUsed: 2,
              durationMs: 350,
              endedBy: "user",
            },
          }),
        ],
        simulationCount: 1,
        passCount: 1,
        failCount: 1,
        errorCount: 0,
      }),
    );

    assert.match(rendered, /Rubric pass rates across 2 judged runs:/);
    assert.match(rendered, /\[cap-out\] 1\/2 passed — The cap is out of the cart\./);
    assert.match(rendered, /\[#2\] 1\/2 passed — The jacket is still in the cart\./);
    assert.match(rendered, /Run #1\/2:/);
    assert.match(rendered, /FAIL \[cap-out\] The cap is out of the cart\./);
    assert.match(rendered, /FAIL \[#2\] The jacket is still in the cart\./);
    assert.match(rendered, /Reasoning: Cap remained in cart\./);
    assert.match(rendered, /Second detail line\./);
    assert.match(rendered, /- getCart -> \[cap\]/);
    assert.match(rendered, /- removeFromCart -> jacket/);
    assert.match(rendered, /Run #2\/2:/);
    assert.match(rendered, /PASS \[cap-out\] The cap is out of the cart\./);

    const noVerdicts = formatSimulationRubricReport({
      results: [simulationResult({ verdict: undefined })],
      simulationCount: 1,
      passCount: 1,
      failCount: 0,
      errorCount: 0,
    });
    assert.strictEqual(noVerdicts, "");

    const oneJudgedOfTwo = cleanAnsi(
      formatSimulationRubricReport({
        results: [
          simulationResult({
            simulation: baseSimulation,
            runIndex: 1,
            outcome: "error",
            verdict: undefined,
            error: "setup failed",
          }),
          simulationResult({
            simulation: baseSimulation,
            runIndex: 2,
            outcome: "pass",
            verdict: {
              passed: true,
              rubricResults: [
                {
                  id: "cap-out",
                  criterion: "The cap is out of the cart.",
                  passed: true,
                  reasoning: "Cap removed.",
                  evidence: ["removeFromCart -> cap"],
                },
              ],
              turnsUsed: 1,
              durationMs: 200,
              endedBy: "user",
            },
          }),
        ],
        simulationCount: 1,
        passCount: 1,
        failCount: 0,
        errorCount: 1,
      }),
    );
    assert.doesNotMatch(oneJudgedOfTwo, /Rubric pass rates across/);
    assert.match(oneJudgedOfTwo, /Run #2\/2:/);
    assert.match(oneJudgedOfTwo, /PASS \[cap-out\]/);
  });

  it("prints schema projection diagnostics in console and simulation summaries", () => {
    const evalOutput = consoleOutputOf(() =>
      printConsoleSummary({
        results: [
          {
            test: {
              name: "palette",
              messages: [{ role: "user", type: "message", content: "Read" }],
              expectedCall: null,
            },
            response: null,
            outcome: "pass",
            runIndex: 1,
            stepIndex: 1,
          },
        ],
        testCount: 1,
        passCount: 1,
        failCount: 0,
        errorCount: 0,
        schemaProjections: [
          {
            functionName: "read_palette",
            strippedOneOfPaths: ["properties.ink"],
            strippedAnyOfPaths: ["properties.label"],
          },
        ],
      }),
    );
    assert.match(evalOutput, /Schema projection diagnostics/);
    assert.match(
      evalOutput,
      /read_palette: stripped oneOf@properties\.ink; anyOf@properties\.label/,
    );

    const simOutput = consoleOutputOf(() =>
      printSimulationSummary(
        {
          results: [
            simulationResult({
              conversation: {
                turns: [
                  {
                    index: 1,
                    userMessage: "Search",
                    agentText: "Done",
                    toolCalls: [],
                    steps: [
                      {
                        availableTools: [
                          {
                            functionName: "search_flights",
                            description: "Search",
                            parameters: {},
                            schemaProjection: {
                              strippedOneOfPaths: ["properties.cabin"],
                              strippedAnyOfPaths: [],
                            },
                          },
                        ],
                      },
                    ],
                  },
                ],
                turnsUsed: 1,
                agentTurnsStarted: 1,
                endedBy: "user",
                durationMs: 100,
              },
            }),
          ],
          simulationCount: 1,
          passCount: 1,
          failCount: 0,
          errorCount: 0,
        },
        "http://localhost:5173",
      ),
    );
    assert.match(simOutput, /Schema projection diagnostics/);
    assert.match(simOutput, /search_flights: stripped oneOf@properties\.cabin/);
  });
});
