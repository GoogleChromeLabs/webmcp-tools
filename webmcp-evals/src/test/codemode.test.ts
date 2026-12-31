/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { MockLanguageModelV3 } from "ai/test";
import {
  buildCodeModeSystemPrompt,
  CODEMODE_SYSTEM_PROMPT,
  type CodeModeCallRecord,
  type CodeModeExecuteResult,
  type CodeModeModule,
  type CodeModeSession,
  createCodeModeSession,
  loadCodeModeModule,
  mapCallRecordToMetric,
  mapCallRecordToToolCall,
  runCodeModeTurn,
  wrapToolSourceForPendingForms,
} from "../codemode/index.js";
import { PENDING_FORM_RESULT } from "../evaluator/browser.js";
import { executeCodeModeBrowserEvals } from "../evaluator/codemodeBrowserEvaluator.js";
import { executeSimulations } from "../evaluator/simulationEvaluator.js";
import type { Eval } from "../types/evals.js";
import type { LoadedSimulation } from "../types/simulations.js";

const mockToolDefinitions: CodeModeModule["toolDefinitions"] = (declarations) =>
  [
    {
      name: "webmcp_api",
      description: "Read current page WebMCP declarations.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "webmcp_execute",
      description: `Run JavaScript against WebMCP tools.\n\n${declarations}`,
      inputSchema: {
        type: "object",
        properties: { code: { type: "string", description: "JavaScript to run" } },
        required: ["code"],
        additionalProperties: false,
      },
    },
  ] as const;

const mockFormatResult: CodeModeModule["formatResult"] = (result, options) => {
  const parts = [
    result.ok
      ? `Result:\n${JSON.stringify(result.result ?? null)}`
      : `Error: ${result.error?.name}: ${result.error?.message}`,
    `Calls: ${result.calls.map((c) => `${c.name}->${c.outcome}`).join(", ")}`,
  ];
  if (
    options?.declarations &&
    (result.tools.added.length || result.tools.removed.length || result.tools.changed.length)
  ) {
    parts.push(`Updated API:\n${options.declarations}`);
  }
  return parts.join("\n\n");
};

function makeModelWithSteps(
  responses: Array<{
    content: Array<
      | { type: "text"; text: string }
      | { type: "tool-call"; toolCallId: string; toolName: string; input: string }
    >;
    finishReason: "stop" | "tool-calls";
  }>,
): MockLanguageModelV3 {
  let step = 0;
  return new MockLanguageModelV3({
    doGenerate: async () => {
      const next = responses[Math.min(step++, responses.length - 1)];
      return {
        content: next.content as any,
        finishReason: { unified: next.finishReason, raw: next.finishReason },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 5, text: 5, reasoning: 0 },
        },
        warnings: [],
      };
    },
  });
}

describe("codemode call record mapping", () => {
  it("maps completed, navigated, pending, and failed call records cleanly", () => {
    const base: Omit<CodeModeCallRecord, "outcome" | "result" | "error"> = {
      name: "search_products",
      args: { query: "grinder" },
      url: "https://shop.example/",
      startedAt: 100,
      durationMs: 12.4,
    };

    assert.deepStrictEqual(
      mapCallRecordToToolCall({ ...base, outcome: "completed", result: [{ id: 1 }] }),
      { functionName: "search_products", args: { query: "grinder" }, result: [{ id: 1 }] },
    );
    assert.deepStrictEqual(
      mapCallRecordToToolCall({
        ...base,
        name: "open_product",
        outcome: "navigated",
        result: { navigated: true, url: "https://shop.example/p/1" },
      }),
      {
        functionName: "open_product",
        args: { query: "grinder" },
        result: { navigated: true, url: "https://shop.example/p/1" },
      },
    );
    assert.deepStrictEqual(mapCallRecordToToolCall({ ...base, outcome: "pending" }), {
      functionName: "search_products",
      args: { query: "grinder" },
      result: PENDING_FORM_RESULT,
    });
    assert.deepStrictEqual(
      mapCallRecordToToolCall({ ...base, outcome: "unavailable", error: "not registered" }),
      {
        functionName: "search_products",
        args: { query: "grinder" },
        result: { error: "not registered" },
      },
    );

    assert.deepStrictEqual(
      mapCallRecordToMetric({ ...base, outcome: "completed", result: [] }, "cm-1"),
      {
        invocationId: "cm-1",
        functionName: "search_products",
        arguments: { query: "grinder" },
        outcome: "completed",
        durationMs: 12,
      },
    );
    assert.deepStrictEqual(
      mapCallRecordToMetric(
        { ...base, outcome: "completed", result: { success: false, message: "Sold out" } },
        "cm-2",
      ),
      {
        invocationId: "cm-2",
        functionName: "search_products",
        arguments: { query: "grinder" },
        outcome: "completed",
        reportedFailure: "tool reported failure: Sold out",
        durationMs: 12,
      },
    );
    assert.deepStrictEqual(
      mapCallRecordToMetric(
        { ...base, outcome: "completed", result: { isError: true, error: "Invalid filter" } },
        "cm-3",
      ),
      {
        invocationId: "cm-3",
        functionName: "search_products",
        arguments: { query: "grinder" },
        outcome: "error",
        error: "Invalid filter",
        durationMs: 12,
      },
    );
    assert.deepStrictEqual(
      mapCallRecordToMetric(
        { ...base, outcome: "completed", result: PENDING_FORM_RESULT, durationMs: 1005 },
        "cm-4",
      ),
      {
        invocationId: "cm-4",
        functionName: "search_products",
        arguments: { query: "grinder" },
        outcome: "pending",
        pendingReason: "form-submission",
      },
    );
    assert.deepStrictEqual(mapCallRecordToMetric({ ...base, outcome: "pending" }, "cm-5"), {
      invocationId: "cm-5",
      functionName: "search_products",
      arguments: { query: "grinder" },
      outcome: "pending",
      pendingReason: "no-response",
    });
    assert.deepStrictEqual(
      mapCallRecordToMetric({ ...base, outcome: "error", error: "boom" }, "cm-6"),
      {
        invocationId: "cm-6",
        functionName: "search_products",
        arguments: { query: "grinder" },
        outcome: "error",
        durationMs: 12,
        error: "boom",
      },
    );
  });
});

describe("createCodeModeSession", () => {
  it("restricts browser.goto() navigation to the starting page origin by default", async () => {
    let capturedOptions: any;
    const fakeSession: CodeModeSession = {
      declarations: () => "declare const tools: {};",
      execute: async () => ({
        ok: true,
        logs: [],
        calls: [],
        url: { before: "https://shop.example/", after: "https://shop.example/" },
        tools: { before: [], after: [], added: [], removed: [], changed: [] },
        durationMs: 1,
      }),
    };
    const fakeModule: CodeModeModule = {
      CodeMode: {
        create: async (_page, opts) => {
          capturedOptions = opts;
          return fakeSession;
        },
      },
      formatResult: mockFormatResult,
      toolDefinitions: mockToolDefinitions,
    };

    const { session } = await createCodeModeSession(
      {} as any,
      "https://shop.example/catalog",
      { toolTimeoutMs: 5000 },
      async () => fakeModule,
    );

    assert.strictEqual(session, fakeSession);
    assert.strictEqual(capturedOptions.toolTimeoutMs, 5000);
    assert.strictEqual(capturedOptions.canNavigate(new URL("https://shop.example/cart")), true);
    assert.strictEqual(capturedOptions.canNavigate(new URL("https://evil.example/")), false);
  });
});

describe("runCodeModeTurn", () => {
  it("executes scripts in the sandbox and surfaces underlying page tool calls and console errors", async () => {
    const executedScripts: string[] = [];
    const pageEmitter = new EventEmitter();
    const fakePage: any = {
      on: (event: string, fn: (...args: any[]) => void) => pageEmitter.on(event, fn),
      off: (event: string, fn: (...args: any[]) => void) => pageEmitter.off(event, fn),
    };

    let pageDecls = "declare const tools: { set_values(args: any): Promise<unknown>; };";
    const session: CodeModeSession = {
      registry: { settle: async () => undefined },
      declarations: () => pageDecls,
      execute: async (code): Promise<CodeModeExecuteResult> => {
        executedScripts.push(code);
        pageEmitter.emit("pageerror", new Error("rendered warning"));
        pageDecls = "declare const tools: { format_cells(args: any): Promise<unknown>; };";
        return {
          ok: true,
          result: { done: true },
          logs: [],
          calls: [
            {
              name: "set_values",
              args: { range: "A1", values: [["Region", "Q1"]] },
              url: "https://demo.example/",
              startedAt: 1000,
              durationMs: 8,
              outcome: "completed",
              invoked: true,
              result: { ok: true },
            },
            {
              name: "format_cells",
              args: { range: "A1:B1", bold: true },
              url: "https://demo.example/",
              startedAt: 1010,
              durationMs: 6,
              outcome: "completed",
              invoked: true,
              result: { ok: true },
            },
          ],
          url: { before: "https://demo.example/", after: "https://demo.example/" },
          tools: {
            before: ["set_values"],
            after: ["format_cells"],
            added: ["format_cells"],
            removed: ["set_values"],
            changed: [],
          },
          durationMs: 16,
        };
      },
    };

    const model = makeModelWithSteps([
      {
        content: [
          {
            type: "tool-call",
            toolCallId: "tc-1",
            toolName: "webmcp_execute",
            input: JSON.stringify({
              code: 'await tools.set_values({ range: "A1", values: [["Region", "Q1"]] }); await tools.format_cells({ range: "A1:B1", bold: true }); return { done: true };',
            }),
          },
        ],
        finishReason: "tool-calls",
      },
      {
        content: [{ type: "text", text: "Entered headers and made them bold." }],
        finishReason: "stop",
      },
    ]);

    const registry: any = {
      getCurrentTools: () => [
        { functionName: "set_values", description: "Set values", parameters: {} },
      ],
      executeTool: async () => ({}),
    };

    const turn = await runCodeModeTurn(
      {
        messages: [{ role: "user", content: "Put Region and Q1 in A1:B1 and make them bold." }],
        session,
        model,
        maxSteps: 6,
        registry,
        page: fakePage,
      },
      { formatResult: mockFormatResult, toolDefinitions: mockToolDefinitions },
    );

    assert.strictEqual(turn.error, undefined);
    assert.strictEqual(executedScripts.length, 1);
    assert.strictEqual(turn.text, "Entered headers and made them bold.");
    assert.deepStrictEqual(
      turn.toolCalls.map((c) => c.functionName),
      ["set_values", "format_cells"],
    );
    assert.strictEqual(turn.toolAttempts.length, 2);
    assert.strictEqual(turn.toolAttempts[0].invocationId, "cm-1");
    assert.strictEqual(turn.toolAttempts[1].invocationId, "cm-2");
    assert.strictEqual(turn.browserConsoleErrors?.length, 1);
    assert.strictEqual(turn.browserConsoleErrors?.[0].kind, "pageerror");
    assert.deepStrictEqual(
      turn.browserConsoleErrors?.[0].toolCalls.map((c) => c.functionName),
      ["set_values", "format_cells"],
    );
    assert.strictEqual(turn.steps.length, 2);
  });
});

describe("executeCodeModeBrowserEvals", () => {
  it("evaluates underlying page tool calls against expectedCall and aggregates CaseRunMetrics", async () => {
    const tests: Eval[] = [
      {
        name: "Chain two spreadsheet calls",
        messages: [{ role: "user", type: "message", content: "Write A1 then bold A1." }],
        expectedCall: [
          { functionName: "set_values", arguments: { range: "A1", values: [["Hi"]] } },
          { functionName: "format_cells", arguments: { range: "A1", bold: true } },
        ],
      },
    ];

    const fakePage: any = {
      goto: async () => undefined,
      close: async () => undefined,
    };
    const fakeBrowser: any = {
      newPage: async () => fakePage,
      close: async () => undefined,
    };
    const fakeRegistry: any = {
      getCurrentTools: () => [
        { functionName: "set_values", description: "Set values", parameters: {} },
        { functionName: "format_cells", description: "Format cells", parameters: {} },
      ],
      executeTool: async () => ({}),
    };
    const fakeSession: CodeModeSession = {
      declarations: () => "declare const tools: {};",
      execute: async () => ({
        ok: true,
        result: "ok",
        logs: [],
        calls: [
          {
            name: "set_values",
            args: { range: "A1", values: [["Hi"]] },
            url: "https://demo.example/",
            startedAt: 100,
            durationMs: 5,
            outcome: "completed",
            result: { ok: true },
          },
          {
            name: "format_cells",
            args: { range: "A1", bold: true },
            url: "https://demo.example/",
            startedAt: 110,
            durationMs: 4,
            outcome: "completed",
            result: { ok: true },
          },
        ],
        url: { before: "https://demo.example/", after: "https://demo.example/" },
        tools: { before: [], after: [], added: [], removed: [], changed: [] },
        durationMs: 12,
      }),
    };

    const model = makeModelWithSteps([
      {
        content: [
          {
            type: "tool-call",
            toolCallId: "tc-1",
            toolName: "webmcp_execute",
            input: JSON.stringify({
              code: "await tools.set_values(...); await tools.format_cells(...);",
            }),
          },
        ],
        finishReason: "tool-calls",
      },
      {
        content: [{ type: "text", text: "Done." }],
        finishReason: "stop",
      },
    ]);

    const results = await executeCodeModeBrowserEvals(
      tests,
      {
        url: "https://demo.example/",
        evalsFile: "evals.json",
        model: "google:gemini-3.5-flash",
        codemode: true,
        runs: 1,
      },
      undefined,
      {
        launchBrowser: async () => fakeBrowser,
        createRegistry: () => fakeRegistry,
        createSession: async () => ({
          session: fakeSession,
          module: { formatResult: mockFormatResult, toolDefinitions: mockToolDefinitions },
        }),
        model,
      },
    );

    assert.strictEqual(results.passCount, 2);
    assert.strictEqual(results.failCount, 0);
    assert.strictEqual(results.errorCount, 0);
    assert.strictEqual(results.caseMetricsSummary?.caseCount, 1);
    assert.strictEqual(results.caseMetricsSummary?.attempted, 2);
    assert.strictEqual(results.caseMetricsSummary?.completed, 2);
    assert.strictEqual(results.caseMetricsSummary?.totalLlmSteps, 2);
    assert.strictEqual(results.caseMetricsSummary?.casesWithLlmSteps, 1);
    assert.deepStrictEqual(results.caseMetricsSummary?.tokenUsage, {
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
    });
  });

  it("rejects multi-turn browser cases before launching a browser", async () => {
    let launched = false;
    await assert.rejects(
      () =>
        executeCodeModeBrowserEvals(
          [
            {
              name: "Multi-turn",
              messages: [],
              expectedCall: null,
              turns: [{ message: "Hi", expectedCall: null }],
            },
          ],
          {
            url: "https://demo.example/",
            evalsFile: "evals.json",
            model: "google:gemini-3.5-flash",
            codemode: true,
          },
          undefined,
          {
            launchBrowser: async () => {
              launched = true;
              throw new Error("should not launch");
            },
          },
        ),
      /not supported with --codemode yet/,
    );
    assert.strictEqual(launched, false);
  });
});

describe("executeSimulations with codemode", () => {
  it("runs setup before attaching CodeMode and passes page tool calls to the conversation transcript", async () => {
    const order: string[] = [];
    const simulation: LoadedSimulation = {
      name: "Code mode simulation",
      setup: [{ functionName: "seed_cart", arguments: { item: "hat" } }],
      userMessage: "Add a jacket to my cart.",
      maxTurns: 1,
      rubrics: [],
      assertions: [{ type: "dom", selector: ".cart-count", expect: { text: "2" } }],
    };

    const fakePage: any = {
      goto: async () => undefined,
    };
    const fakeContext: any = {
      newPage: async () => fakePage,
      close: async () => undefined,
    };
    const fakeBrowser: any = {
      createBrowserContext: async () => fakeContext,
      close: async () => undefined,
    };
    const fakeRegistry: any = {
      getCurrentTools: () => [
        { functionName: "seed_cart", description: "Seed cart", parameters: {} },
        { functionName: "add_to_cart", description: "Add item", parameters: {} },
      ],
      executeTool: async () => ({ ok: true }),
      executeToolChecked: async (name: string) => {
        order.push(`setup:${name}`);
        return { success: true as const, result: { ok: true } };
      },
      waitForToolsToSettle: async () => undefined,
    };

    let sessionCreates = 0;
    const fakeSession: CodeModeSession = {
      declarations: () =>
        "declare const tools: { add_to_cart(args: { item: string }): Promise<unknown>; };",
      execute: async () => {
        order.push("codemode:execute");
        return {
          ok: true,
          result: { count: 2 },
          logs: [],
          calls: [
            {
              name: "add_to_cart",
              args: { item: "jacket" },
              url: "https://shop.example/",
              startedAt: 200,
              durationMs: 7,
              outcome: "completed",
              result: { count: 2 },
            },
          ],
          url: { before: "https://shop.example/", after: "https://shop.example/" },
          tools: {
            before: ["add_to_cart"],
            after: ["add_to_cart"],
            added: [],
            removed: [],
            changed: [],
          },
          durationMs: 9,
        };
      },
    };

    const agentModel = makeModelWithSteps([
      {
        content: [
          {
            type: "tool-call",
            toolCallId: "tc-sim-1",
            toolName: "webmcp_execute",
            input: JSON.stringify({ code: 'return await tools.add_to_cart({ item: "jacket" });' }),
          },
        ],
        finishReason: "tool-calls",
      },
      {
        content: [{ type: "text", text: "Added the jacket to your cart." }],
        finishReason: "stop",
      },
    ]);

    const results = await executeSimulations(
      [simulation],
      {
        url: "https://shop.example/",
        simulationsFile: "simulations.json",
        model: "google:gemini-3.5-flash",
        codemode: true,
        runs: 1,
      },
      undefined,
      {
        launchBrowser: async () => fakeBrowser,
        createRegistry: () => fakeRegistry,
        createCodeModeSession: async () => {
          sessionCreates++;
          order.push("codemode:create");
          return {
            session: fakeSession,
            module: { formatResult: mockFormatResult, toolDefinitions: mockToolDefinitions },
          };
        },
        evaluateDomAssertions: async () => [
          {
            assertion: simulation.assertions![0],
            outcome: "pass",
            expected: "2",
            actual: "2",
          },
        ],
        models: { agent: agentModel },
      },
    );

    assert.strictEqual(results.passCount, 1);
    assert.strictEqual(results.failCount, 0);
    assert.strictEqual(results.errorCount, 0);
    assert.strictEqual(sessionCreates, 1);
    assert.deepStrictEqual(order, ["setup:seed_cart", "codemode:create", "codemode:execute"]);
    assert.deepStrictEqual(
      results.results[0].conversation?.turns[0].toolCalls.map((c) => c.functionName),
      ["add_to_cart"],
    );
    assert.strictEqual(results.results[0].conversation?.turns[0].llmSteps, 2);
    assert.deepStrictEqual(results.results[0].conversation?.turns[0].tokenUsage, {
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
    });
    // Setup calls are not the agent's and stay out of toolAttempts.
    assert.deepStrictEqual(results.results[0].metrics?.toolAttempts, [
      {
        invocationId: "cm-1",
        functionName: "add_to_cart",
        arguments: { item: "jacket" },
        outcome: "completed",
        durationMs: 7,
      },
    ]);
    assert.strictEqual(results.results[0].metrics?.attempted, 1);
    assert.strictEqual(results.results[0].metrics?.completed, 1);
    assert.strictEqual(results.results[0].metrics?.llmSteps, 2);
    assert.deepStrictEqual(results.results[0].metrics?.tokenUsage, {
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
    });
    assert.strictEqual(results.caseMetricsSummary?.caseCount, 1);
    assert.strictEqual(results.caseMetricsSummary?.attempted, 1);
    assert.strictEqual(results.caseMetricsSummary?.completed, 1);
    assert.strictEqual(results.caseMetricsSummary?.toolSuccessRate, 1);
    assert.strictEqual(results.caseMetricsSummary?.totalLlmSteps, 2);
    assert.deepStrictEqual(results.caseMetricsSummary?.tokenUsage, {
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
    });
  });

  it("tracks reported failures and recovery metrics across code-mode simulation runs", async () => {
    const simulation: LoadedSimulation = {
      name: "Recover after reported failure in code mode",
      userMessage: "Book the last available room.",
      maxTurns: 1,
      rubrics: [],
      assertions: [{ type: "dom", selector: ".booking-status", expect: { text: "confirmed" } }],
    };

    const fakePage: any = { goto: async () => undefined };
    const fakeContext: any = {
      newPage: async () => fakePage,
      close: async () => undefined,
    };
    const fakeBrowser: any = {
      createBrowserContext: async () => fakeContext,
      close: async () => undefined,
    };
    const fakeRegistry: any = {
      getCurrentTools: () => [{ functionName: "book_room", description: "Book", parameters: {} }],
      executeTool: async () => ({ ok: true }),
      executeToolChecked: async () => ({ success: true as const, result: { ok: true } }),
      waitForToolsToSettle: async () => undefined,
    };
    const fakeSession: CodeModeSession = {
      declarations: () =>
        "declare const tools: { book_room(args: { room: string }): Promise<unknown>; };",
      execute: async () => ({
        ok: true,
        result: { booked: true },
        logs: [],
        calls: [
          {
            name: "book_room",
            args: { room: "deluxe" },
            url: "https://hotel.example/",
            startedAt: 100,
            durationMs: 8,
            outcome: "completed",
            result: { success: false, message: "Sold out" },
          },
          {
            name: "book_room",
            args: { room: "standard" },
            url: "https://hotel.example/",
            startedAt: 120,
            durationMs: 6,
            outcome: "completed",
            result: { success: true },
          },
        ],
        url: { before: "https://hotel.example/", after: "https://hotel.example/" },
        tools: { before: ["book_room"], after: ["book_room"], added: [], removed: [], changed: [] },
        durationMs: 20,
      }),
    };

    const agentModel = makeModelWithSteps([
      {
        content: [
          {
            type: "tool-call",
            toolCallId: "tc-rec-1",
            toolName: "webmcp_execute",
            input: JSON.stringify({
              code: 'await tools.book_room({ room: "deluxe" }); return await tools.book_room({ room: "standard" });',
            }),
          },
        ],
        finishReason: "tool-calls",
      },
      {
        content: [{ type: "text", text: "Booked the standard room instead." }],
        finishReason: "stop",
      },
    ]);

    const results = await executeSimulations(
      [simulation],
      {
        url: "https://hotel.example/",
        simulationsFile: "simulations.json",
        model: "google:gemini-3.5-flash",
        codemode: true,
        runs: 1,
      },
      undefined,
      {
        launchBrowser: async () => fakeBrowser,
        createRegistry: () => fakeRegistry,
        createCodeModeSession: async () => ({
          session: fakeSession,
          module: { formatResult: mockFormatResult, toolDefinitions: mockToolDefinitions },
        }),
        evaluateDomAssertions: async () => [
          {
            assertion: simulation.assertions![0],
            outcome: "pass",
            expected: "confirmed",
            actual: "confirmed",
          },
        ],
        models: { agent: agentModel },
      },
    );

    assert.strictEqual(results.passCount, 1);
    assert.strictEqual(results.caseMetricsSummary?.attempted, 2);
    assert.strictEqual(results.caseMetricsSummary?.completed, 2);
    assert.strictEqual(results.caseMetricsSummary?.reportedFailures, 1);
    assert.strictEqual(results.caseMetricsSummary?.toolSuccessRate, 0.5);
    assert.strictEqual(results.caseMetricsSummary?.casesWithFailedAttempts, 1);
    assert.strictEqual(results.caseMetricsSummary?.recoveredCases, 1);
    assert.strictEqual(results.caseMetricsSummary?.recoveryRate, 1);
    assert.strictEqual(
      results.caseMetricsSummary?.toolBreakdown?.[0]?.sampleFailure,
      "tool reported failure: Sold out",
    );
  });
});

describe("loadCodeModeModule", () => {
  it("lazily imports the installed @swissspidy/webmcp-codemode package with full exports", async () => {
    const mod = await loadCodeModeModule();
    assert.strictEqual(typeof mod.CodeMode?.create, "function");
    assert.strictEqual(typeof mod.formatResult, "function");
    assert.strictEqual(typeof mod.toolDefinitions, "function");
    assert.strictEqual(typeof mod.sessionFor, "function");
    assert.strictEqual(typeof mod.ToolRegistry, "function");
  });
});

describe("wrapToolSourceForPendingForms", () => {
  function createFakeCdpHarness() {
    const emitter = new EventEmitter();
    const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const baseInvokes: Array<{ name: string; input: Record<string, unknown> }> = [];
    let nextId = 1;

    const session = {
      on(event: string, handler: (params: any) => void) {
        emitter.on(event, handler);
      },
      async send(method: string, params?: Record<string, unknown>) {
        sent.push({ method, params });
        if (method === "WebMCP.invokeTool") {
          return { invocationId: `inv-${nextId++}` };
        }
        return {};
      },
    };

    const baseRegistry = {
      async start() {
        // Simulate WebMCP.enable replaying already-registered tools.
        emitter.emit("WebMCP.toolsAdded", {
          tools: [
            { frameId: "F1", name: "complete_booking", backendNodeId: 42 },
            {
              frameId: "F1",
              name: "quick_filter",
              backendNodeId: 43,
              annotations: { autosubmit: true },
            },
            { frameId: "F1", name: "search_location" },
          ],
        });
      },
      url: () => "https://hotel.example/book",
      list: () => [],
      get: () => undefined,
      onChange: () => () => undefined,
      waitForTool: async () => undefined,
      settle: async () => undefined,
      navigate: async () => undefined,
      back: async () => false,
      reload: async () => undefined,
      async invoke(tool: { name: string }, input: Record<string, unknown>) {
        baseInvokes.push({ name: tool.name, input });
        return { status: "completed" as const, output: { ok: true } };
      },
    };

    return { emitter, sent, baseInvokes, session, baseRegistry };
  }

  it("resolves unanswered declarative non-autosubmit forms to pending form submission without canceling", async () => {
    const { sent, baseInvokes, session, baseRegistry } = createFakeCdpHarness();
    const source = wrapToolSourceForPendingForms(session, baseRegistry, 25);
    await source.start?.();

    const outcome = await source.invoke(
      { frameId: "F1", name: "complete_booking", description: "Book" },
      { firstName: "Maya" },
      5_000,
    );

    assert.deepStrictEqual(outcome, { status: "completed", output: PENDING_FORM_RESULT });
    assert.strictEqual(baseInvokes.length, 0);
    assert.deepStrictEqual(
      sent.map((entry) => entry.method),
      ["WebMCP.invokeTool"],
    );
  });

  it("returns immediate responses from declarative non-autosubmit forms when toolResponded arrives", async () => {
    const { emitter, session, baseRegistry } = createFakeCdpHarness();
    const source = wrapToolSourceForPendingForms(session, baseRegistry, 200);
    await source.start?.();

    const promise = source.invoke(
      { frameId: "F1", name: "complete_booking", description: "Book" },
      { firstName: "" },
      5_000,
    );
    await Promise.resolve();
    emitter.emit("WebMCP.toolResponded", {
      invocationId: "inv-1",
      status: "Error",
      errorText: "First name is required",
    });

    const outcome = await promise;
    assert.deepStrictEqual(outcome, { status: "error", error: "First name is required" });
  });

  it("delegates autosubmit declarative forms and imperative tools to baseRegistry.invoke", async () => {
    const { sent, baseInvokes, session, baseRegistry } = createFakeCdpHarness();
    const source = wrapToolSourceForPendingForms(session, baseRegistry, 25);
    await source.start?.();

    const autosubmitOutcome = await source.invoke(
      { frameId: "F1", name: "quick_filter", description: "Filter" },
      { q: "spa" },
      5_000,
    );
    const imperativeOutcome = await source.invoke(
      { frameId: "F1", name: "search_location", description: "Search" },
      { query: "Tokyo" },
      5_000,
    );

    assert.deepStrictEqual(autosubmitOutcome, { status: "completed", output: { ok: true } });
    assert.deepStrictEqual(imperativeOutcome, { status: "completed", output: { ok: true } });
    assert.strictEqual(sent.length, 0);
    assert.deepStrictEqual(
      baseInvokes.map((entry) => entry.name),
      ["quick_filter", "search_location"],
    );
  });

  it("resolves pending declarative form invocation as navigated when the frame navigates", async () => {
    const { emitter, session, baseRegistry } = createFakeCdpHarness();
    const source = wrapToolSourceForPendingForms(session, baseRegistry, 500);
    await source.start?.();

    const promise = source.invoke(
      { frameId: "F1", name: "complete_booking", description: "Book" },
      { firstName: "Maya" },
      5_000,
    );
    await Promise.resolve();
    emitter.emit("Page.frameNavigated", {
      frame: { id: "F1", url: "https://hotel.example/confirmed" },
    });

    const outcome = await promise;
    assert.deepStrictEqual(outcome, {
      status: "navigated",
      url: "https://hotel.example/confirmed",
    });
  });
});

describe("buildCodeModeSystemPrompt", () => {
  it("returns CODEMODE_SYSTEM_PROMPT unchanged when no options are set", () => {
    assert.strictEqual(buildCodeModeSystemPrompt(), CODEMODE_SYSTEM_PROMPT);
  });

  it("preserves code-mode instructions when overriding today or page context", () => {
    const prompt = buildCodeModeSystemPrompt({
      today: "2026-09-30",
      context: { page: { url: "https://shop.example/", title: "Shop" } },
    });
    assert.match(prompt, /webmcp_execute/);
    assert.match(prompt, /Today's date is: 2026-09-30\./);
    assert.match(prompt, /https:\/\/shop\.example\//);
  });

  it("uses custom systemPrompt when provided", () => {
    const prompt = buildCodeModeSystemPrompt({
      systemPrompt: "Custom instructions.",
      today: "2026-09-30",
    });
    assert.match(prompt, /^Custom instructions\./);
    assert.match(prompt, /Today's date is: 2026-09-30\./);
    assert.doesNotMatch(prompt, /webmcp_execute/);
  });
});
