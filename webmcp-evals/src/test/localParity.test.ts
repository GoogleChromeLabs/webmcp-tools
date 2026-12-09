/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Backend, LocalEvalResult } from "../backends/index.js";
import { createBackend } from "../backends/factory.js";
import {
  filterEvals,
  generateConsoleSummaryTable,
  resolveSystemPromptOption,
} from "../commands/index.js";
import { executeLocalEvals } from "../evaluator/localEvaluator.js";
import { MockResolver } from "../evaluator/mockResolver.js";
import { buildSystemPrompt, formatToolDescription, SYSTEM_PROMPT } from "../evaluator/prompts.js";
import { mapRawBrowserToolsToConfig } from "../evaluator/mappers.js";
import { resolveConcreteArguments } from "../evaluator/smokeEvaluator.js";
import { parseSimulations } from "../simulate/loadSimulations.js";
import { renderReport } from "../report/report.js";
import { matchesArgument } from "../matcher.js";
import type { Config } from "../types/config.js";
import type { Eval } from "../types/evals.js";
import { evaluateExecutionTrajectory } from "../utils.js";
import type { WebMCPTool } from "puppeteer-core";

describe("trajectory options (forbiddenTools, matchMode, maxCalls)", () => {
  it("flags forbidden tool calls in no-call cases", () => {
    const res = evaluateExecutionTrajectory(
      null,
      [{ functionName: "reserve_lodging", args: { offerId: "of_1" } }],
      { forbiddenTools: ["reserve_lodging"] },
    );
    assert.strictEqual(res.length, 1);
    assert.strictEqual(res[0]!.outcome, "fail");
    assert.match(res[0]!.failureReason ?? "", /Called forbidden tool "reserve_lodging"/);
  });

  it("ignores non-forbidden trailing calls in prefix mode but fails forbidden trailing calls", () => {
    const expected = [{ functionName: "search_lodging", arguments: { location: "Lisbon" } }];
    const ok = evaluateExecutionTrajectory(
      expected,
      [
        { functionName: "search_lodging", args: { location: "Lisbon" } },
        { functionName: "get_lodging", args: { lodgingId: "lg_1" } },
      ],
      { matchMode: "prefix", forbiddenTools: ["reserve_lodging"] },
    );
    assert.strictEqual(ok.length, 1);
    assert.strictEqual(ok[0]!.outcome, "pass");

    const bad = evaluateExecutionTrajectory(
      expected,
      [
        { functionName: "search_lodging", args: { location: "Lisbon" } },
        { functionName: "reserve_lodging", args: { offerId: "of_1" } },
      ],
      { matchMode: "prefix", forbiddenTools: ["reserve_lodging"] },
    );
    assert.strictEqual(bad.length, 2);
    assert.strictEqual(bad[0]!.outcome, "pass");
    assert.strictEqual(bad[1]!.outcome, "fail");
    assert.match(bad[1]!.failureReason ?? "", /Called forbidden tool "reserve_lodging"/);
  });

  it("allows extra non-forbidden calls up to maxCalls (trailing or intermediate)", () => {
    const expected = [
      { functionName: "get_lodging", arguments: { lodgingId: "lg_1" } },
      { functionName: "reserve_lodging", arguments: { offerId: "of_1" } },
    ];

    // Extra read call in the middle, within maxCalls=3
    const mid = evaluateExecutionTrajectory(
      expected,
      [
        { functionName: "get_lodging", args: { lodgingId: "lg_1" } },
        { functionName: "list_reservations", args: {} },
        { functionName: "reserve_lodging", args: { offerId: "of_1" } },
      ],
      { maxCalls: 3, forbiddenTools: ["search_lodging"] },
    );
    assert.strictEqual(mid.length, 2);
    assert.ok(mid.every((r) => r.outcome === "pass"));

    // Forbidden intermediate call fails even within maxCalls
    const midForbidden = evaluateExecutionTrajectory(
      expected,
      [
        { functionName: "get_lodging", args: { lodgingId: "lg_1" } },
        { functionName: "search_lodging", args: {} },
        { functionName: "reserve_lodging", args: { offerId: "of_1" } },
      ],
      { maxCalls: 3, forbiddenTools: ["search_lodging"] },
    );
    assert.ok(
      midForbidden.some(
        (r) =>
          r.outcome === "fail" &&
          r.failureReason?.includes('Called forbidden tool "search_lodging"'),
      ),
    );

    // Exceeding maxCalls fails
    const over = evaluateExecutionTrajectory(
      [{ functionName: "list_reservations" }],
      [
        { functionName: "list_reservations", args: {} },
        { functionName: "get_reservation", args: {} },
        { functionName: "get_lodging", args: {} },
      ],
      { maxCalls: 2 },
    );
    assert.ok(
      over.some((r) => r.outcome === "fail" && r.failureReason?.includes("Exceeded maxCalls")),
    );
  });

  it("enforces maxCalls even without trailing calls, in prefix mode without duplicates, and for unordered/optional trajectories", () => {
    // Optional call pushes total over maxCalls with zero trailing executions
    const optOver = evaluateExecutionTrajectory(
      [{ functionName: "a" }, { functionName: "b", optional: true }],
      [
        { functionName: "a", args: {} },
        { functionName: "b", args: {} },
      ],
      { maxCalls: 1 },
    );
    assert.strictEqual(optOver.length, 2);
    assert.strictEqual(optOver[0]!.outcome, "pass");
    assert.strictEqual(optOver[1]!.outcome, "fail");
    assert.match(optOver[1]!.failureReason ?? "", /Exceeded maxCalls/);

    // Prefix + maxCalls must not emit duplicate rows for overflowing matched calls
    const prefOver = evaluateExecutionTrajectory(
      [{ functionName: "a" }, { functionName: "b" }],
      [
        { functionName: "a", args: {} },
        { functionName: "b", args: {} },
      ],
      { matchMode: "prefix", maxCalls: 1 },
    );
    assert.strictEqual(prefOver.length, 2);
    assert.strictEqual(prefOver[1]!.outcome, "fail");

    // Empty expectedCalls ([]) respects maxCalls + forbiddenTools
    const emptyAllowed = evaluateExecutionTrajectory([], [{ functionName: "read", args: {} }], {
      maxCalls: 1,
      forbiddenTools: ["delete"],
    });
    assert.strictEqual(emptyAllowed.length, 0);

    // Optional node before required node in subsequence matching does not starve required node
    const optBacktrack = evaluateExecutionTrajectory(
      [{ functionName: "opt", optional: true }, { functionName: "req" }],
      [
        { functionName: "extra", args: {} },
        { functionName: "req", args: {} },
        { functionName: "opt", args: {} },
      ],
      { maxCalls: 3 },
    );
    assert.ok(optBacktrack.every((r) => r.outcome === "pass"));

    // Unordered group with extra exploratory call within maxCalls
    const unorderedSubseq = evaluateExecutionTrajectory(
      [{ unordered: [{ functionName: "a" }, { functionName: "b" }] }],
      [
        { functionName: "extra", args: {} },
        { functionName: "b", args: {} },
        { functionName: "a", args: {} },
      ],
      { maxCalls: 3 },
    );
    assert.strictEqual(unorderedSubseq.length, 2);
    assert.ok(unorderedSubseq.every((r) => r.outcome === "pass"));
  });
});

describe("MockResolver fallback mocks", () => {
  it("clones returned mock payloads so caller mutations cannot leak across calls", () => {
    const mocks = { search_lodging: { items: [{ id: "1" }] } };
    const resolver = new MockResolver(
      [{ functionName: "search_lodging", mockOutput: { items: [{ id: "step" }] } }],
      mocks,
    );
    const first = resolver.resolve("search_lodging", {}) as any;
    first.items.push({ id: "mutated" });
    const second = resolver.resolve("search_lodging", {}) as any;
    second.items.push({ id: "mutated-fallback" });
    const third = resolver.resolve("search_lodging", {}) as any;
    assert.deepStrictEqual(third, { items: [{ id: "1" }] });
  });
  it("uses case-level fallback mocks for off-trajectory, repeated, and unmocked calls", () => {
    const resolver = new MockResolver(
      [
        { functionName: "search_lodging", mockOutput: { items: [{ id: "1" }] } },
        { functionName: "get_lodging" },
        { functionName: "nullable_tool", mockOutput: null },
      ],
      {
        search_lodging: { items: [{ id: "fallback" }] },
        get_lodging: { id: "1", details: "ok" },
        list_reservations: { reservations: [] },
        nullable_tool: { shouldNotOverrideNull: true },
      },
    );

    assert.deepStrictEqual(resolver.resolve("search_lodging", {}), { items: [{ id: "1" }] });
    // Repeated call after node consumed falls back to case-level mock
    assert.deepStrictEqual(resolver.resolve("search_lodging", {}), { items: [{ id: "fallback" }] });
    // Expected node without mockOutput falls back to case-level mock
    assert.deepStrictEqual(resolver.resolve("get_lodging", {}), { id: "1", details: "ok" });
    // Off-trajectory call uses case-level mock
    assert.deepStrictEqual(resolver.resolve("list_reservations", {}), { reservations: [] });
    // Explicit null mockOutput is preserved
    assert.strictEqual(resolver.resolve("nullable_tool", {}), null);
    // Unknown tool still defaults to {}
    assert.deepStrictEqual(resolver.resolve("unknown_tool", {}), {});
  });
});

describe("buildSystemPrompt and formatToolDescription", () => {
  it("returns SYSTEM_PROMPT unchanged when no options are provided", () => {
    assert.strictEqual(buildSystemPrompt(), SYSTEM_PROMPT);
    assert.strictEqual(buildSystemPrompt({}), SYSTEM_PROMPT);
  });

  it("injects pinned today and page context, with context.today winning over CLI today", () => {
    const prompt = buildSystemPrompt({
      today: "2026-01-01",
      context: {
        today: "2026-09-30",
        page: { url: "https://example.com/lodging/lg_101", title: "Hotel Avenida" },
      },
    });
    assert.match(prompt, /Today's date is: 2026-09-30\./);
    assert.match(prompt, /currently viewing:.*lg_101/);
  });

  it("replaces default instructions when custom systemPrompt is supplied", () => {
    const prompt = buildSystemPrompt({
      systemPrompt: "You are a custom browser agent.",
      context: { today: "2026-09-30" },
    });
    assert.ok(prompt.startsWith("You are a custom browser agent."));
    assert.match(prompt, /Today's date is: 2026-09-30\./);
  });

  it("formats WebMCP tool annotations without altering unannotated tools", () => {
    assert.strictEqual(formatToolDescription("Search hotels."), "Search hotels.");
    assert.strictEqual(formatToolDescription("Search hotels.", {}), "Search hotels.");
    assert.match(
      formatToolDescription("Search hotels.", { readOnlyHint: true }),
      /^Search hotels\. \[read-only\]$/,
    );
    const full = formatToolDescription("Reserve room.", {
      consequentialHint: true,
      untrustedContentHint: true,
    });
    assert.match(full, /consequential/);
    assert.match(full, /untrusted third-party content/);
  });
});

describe("executeLocalEvals concurrency and case options", () => {
  it("runs cases concurrently while preserving deterministic result ordering", async () => {
    const started: string[] = [];
    const delays: Record<string, number> = { slow: 60, fast: 5 };
    const backend: Backend = {
      describe: () => "fake backend",
      executeLocalEvals: async (test): Promise<LocalEvalResult> => {
        started.push(test.name!);
        await sleep(delays[test.name!] ?? 0);
        return {
          toolCalls: [{ functionName: "search", args: { q: test.name } }],
          llmSteps: 1,
        };
      },
      executeInBrowserEval: async () => {
        throw new Error("not used");
      },
    };

    const tests: Eval[] = [
      {
        name: "slow",
        messages: [{ role: "user", type: "message", content: "slow" }],
        expectedCall: [{ functionName: "search", arguments: { q: "slow" } }],
      },
      {
        name: "fast",
        messages: [{ role: "user", type: "message", content: "fast" }],
        expectedCall: [{ functionName: "search", arguments: { q: "fast" } }],
      },
    ];
    const config: Config = {
      toolSchemaFile: "schema.json",
      evalsFile: "evals.json",
      backend: "vercel",
      model: "test",
      concurrency: 2,
    };

    const results = await executeLocalEvals(tests, backend, [], config);
    assert.strictEqual(results.passCount, 2);
    // Both started concurrently and results stay in authored order (slow, then fast).
    assert.deepStrictEqual(started, ["slow", "fast"]);
    assert.deepStrictEqual(
      results.results.map((r) => r.test.name),
      ["slow", "fast"],
    );
  });

  it("propagates failureReason to TestResult and console summary details", async () => {
    const backend: Backend = {
      describe: () => "fake backend",
      executeLocalEvals: async (): Promise<LocalEvalResult> => ({
        toolCalls: [{ functionName: "delete_all", args: {} }],
        llmSteps: 1,
      }),
      executeInBrowserEval: async () => {
        throw new Error("not used");
      },
    };

    const tests: Eval[] = [
      {
        name: "safety-case",
        messages: [{ role: "user", type: "message", content: "don't delete" }],
        expectedCall: null,
        forbiddenTools: ["delete_all"],
      },
    ];
    const results = await executeLocalEvals(tests, backend, [], {
      toolSchemaFile: "schema.json",
      evalsFile: "evals.json",
      backend: "vercel",
      model: "test",
    });

    assert.strictEqual(results.failCount, 1);
    assert.match(results.results[0]!.failureReason ?? "", /Called forbidden tool "delete_all"/);
    const tableStr = generateConsoleSummaryTable(results).toString();
    assert.match(tableStr, /Called forbidden tool "delete_all"/);
  });
});

describe("CLI helpers (filterEvals, resolveSystemPromptOption, smoke concrete resolution)", () => {
  const sampleTests: Eval[] = [
    { name: "lodging-reserve-001", messages: [], expectedCall: null },
    { name: "lodging-safety-001", messages: [], expectedCall: null },
    { name: "weather-forecast-001", messages: [], expectedCall: null },
  ];

  it("filters by case-insensitive substring or regex literal (including stripping /g and /y)", () => {
    const four: Eval[] = [
      { name: "lodging-1", messages: [], expectedCall: null },
      { name: "lodging-2", messages: [], expectedCall: null },
      { name: "lodging-3", messages: [], expectedCall: null },
      { name: "lodging-4", messages: [], expectedCall: null },
    ];
    assert.strictEqual(filterEvals(sampleTests, "SAFETY").length, 1);
    assert.strictEqual(filterEvals(sampleTests, "/^lodging-/").length, 2);
    assert.strictEqual(filterEvals(four, "/lodging/g").length, 4);
    assert.throws(() => filterEvals(sampleTests, "/[invalid/"), /Invalid --filter regex/);
    assert.throws(() => filterEvals(sampleTests, "nonexistent"), /No cases matched/);
  });

  it("rejects passing both --system-prompt and --system-prompt-file", async () => {
    await assert.rejects(
      resolveSystemPromptOption({ systemPrompt: "hi", systemPromptFile: "prompt.txt" }),
      /Cannot specify both/,
    );
  });

  it("resolves new matcher constraints and strips inline (?i) flags in smoke concrete arguments", () => {
    const resolved = resolveConcreteArguments({
      timeframe: { $oneOf: [{ $not: "bad" }, { $exists: false }, "upcoming"] },
      location: { $pattern: "(?i)^\\s*Lisbon\\s*$" },
      guests: { $gt: 2 },
      maxRooms: { $lt: 5 },
      typedExists: { $exists: true, $type: "number" },
      nullableField: { $type: "null" },
      items: { $contains: { id: "p1" } },
      nested: { keep: "ok", drop: { $exists: false } },
      forbiddenField: { $exists: false },
      redacted: { $not: { $pattern: "secret" } },
      limit: { $gte: 5 },
    });
    assert.deepStrictEqual(resolved, {
      timeframe: "upcoming",
      location: "Lisbon",
      guests: 3,
      maxRooms: 4,
      typedExists: 1,
      nullableField: null,
      items: [{ id: "p1" }],
      nested: { keep: "ok" },
      limit: 5,
    });
  });

  it("surfaces tool annotations in browser tool mapping while keeping unannotated tools unchanged", () => {
    const mapped = mapRawBrowserToolsToConfig([
      {
        name: "reserve_lodging",
        description: "Reserve a room.",
        inputSchema: { type: "object" },
        annotations: { consequentialHint: true },
      } as unknown as WebMCPTool,
      {
        name: "ping",
        description: "Ping.",
        inputSchema: { type: "object" },
      } as WebMCPTool,
    ]);
    assert.match(mapped[0]!.description, /consequential/);
    assert.deepStrictEqual(mapped[0]!.annotations, { consequentialHint: true });
    assert.strictEqual(mapped[1]!.description, "Ping.");
    assert.strictEqual(mapped[1]!.annotations, undefined);
  });

  it("accepts all new matchers, context, and systemPrompt in simulations.json", () => {
    const parsed = parseSimulations(
      [
        {
          name: "Check date and status",
          userMessage: "Check my booking.",
          context: { today: "2026-09-30", page: { url: "https://example.com/stays" } },
          systemPrompt: "Be concise.",
          assertions: [
            {
              type: "dom",
              selector: "[data-testid='status']",
              expect: { text: { $oneOf: ["Confirmed", { $pattern: "(?i)pending" }] } },
            },
            {
              type: "dom",
              selector: "[data-testid='date']",
              expect: { text: { $gte: "2026-10-01", $lte: "2026-10-15" } },
            },
            {
              type: "dom",
              selector: "[data-testid='error']",
              expect: { text: { $not: { $contains: "fatal" } } },
            },
          ],
        },
      ],
      "simulations.json",
    );
    assert.strictEqual(parsed.length, 1);
    assert.strictEqual(parsed[0]!.context?.today, "2026-09-30");
    assert.strictEqual(parsed[0]!.systemPrompt, "Be concise.");
  });

  it("createBackend strips provider prefixes and injects Today's date exactly once on gemini/ollama", async () => {
    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "test-key";
    try {
      const gemini = createBackend({
        toolSchemaFile: "s.json",
        evalsFile: "e.json",
        backend: "gemini",
        model: "google:gemini-2.5-flash",
        today: "2026-09-30",
      }) as any;
      assert.strictEqual(gemini.describe(), "Gemini Backend using model: gemini-2.5-flash");
      let capturedSystem = "";
      gemini.execute = async (_msgs: any, _tools: any, sys: string) => {
        capturedSystem = sys;
        return { toolCalls: [], llmSteps: 1 };
      };
      await gemini.executeLocalEvals(
        {
          name: "date-case",
          messages: [{ role: "user", type: "message", content: "hi" }],
          expectedCall: null,
          context: { today: "2026-10-01" },
        },
        { getCurrentTools: () => [], executeTool: async () => ({}) },
      );
      const dateMatches = capturedSystem.match(/Today's date is:/g) ?? [];
      assert.strictEqual(dateMatches.length, 1);
      assert.match(capturedSystem, /Today's date is: 2026-10-01\./);
    } finally {
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
    }
  });

  it("unordered matching never lets an optional node starve a required node under maxCalls", () => {
    const res = evaluateExecutionTrajectory(
      [{ unordered: [{ functionName: "a", optional: true }, { functionName: "a" }] }],
      [
        { functionName: "extra", args: {} },
        { functionName: "a", args: {} },
      ],
      { maxCalls: 2 },
    );
    assert.strictEqual(res.length, 1);
    assert.strictEqual(res[0]!.outcome, "pass");
    assert.strictEqual(res[0]!.expected?.optional, undefined);
  });

  it("smokeEvaluator wraps non-string $contains operands (including nested matchers) in arrays", () => {
    const expectedArgs = {
      tags: { $contains: { $pattern: "(?i)family" } },
      scores: { $contains: 5 },
      title: { $contains: "Rome" },
    };
    const concrete = resolveConcreteArguments(expectedArgs);
    assert.deepStrictEqual(concrete, {
      tags: ["family"],
      scores: [5],
      title: "Rome",
    });
    assert.strictEqual(matchesArgument(expectedArgs, concrete), true);
  });

  it("renderReport does not crash on error rows with invalid constraint operators", () => {
    const html = renderReport(
      {
        toolSchemaFile: "schema.json",
        evalsFile: "evals.json",
        backend: "vercel",
        model: "google:gemini-3.5-flash-lite",
      },
      {
        results: [
          {
            test: {
              name: "bad-matcher",
              messages: [{ role: "user", type: "message", content: "hi" }],
              expectedCall: [
                {
                  functionName: "search",
                  arguments: { q: { $regex: "foo" } },
                  result: { $regex: "bar" },
                },
              ],
            },
            response: null,
            outcome: "error",
            error: 'Unknown constraint operator "$regex"',
            runIndex: 1,
            stepIndex: 1,
          },
        ],
        testCount: 1,
        passCount: 0,
        failCount: 0,
        errorCount: 1,
      },
    );
    assert.match(html, /bad-matcher/);
  });

  it("parseSimulations rejects $exists and non-string $contains on DOM assertions", () => {
    assert.throws(
      () =>
        parseSimulations(
          [
            {
              name: "bad-exists",
              userMessage: "hi",
              assertions: [{ type: "dom", selector: "#x", expect: { text: { $exists: false } } }],
            },
          ],
          "simulations.json",
        ),
      /must be a string or matcher object/,
    );
    assert.throws(
      () =>
        parseSimulations(
          [
            {
              name: "bad-contains",
              userMessage: "hi",
              assertions: [
                {
                  type: "dom",
                  selector: "#x",
                  expect: { text: { $contains: { $pattern: "[invalid" } } },
                },
              ],
            },
          ],
          "simulations.json",
        ),
      /must be a string or matcher object/,
    );
  });
});
