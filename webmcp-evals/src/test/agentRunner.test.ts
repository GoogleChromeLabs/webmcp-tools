/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { describe, it } from "node:test";
import * as ai from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { executeBrowserTool, runBrowserEval, runLocalEval } from "../evaluator/agentRunner.js";
import { DEFAULT_SETTLE_TIMEOUT_MS } from "../evaluator/browser.js";
import { MockResolver } from "../evaluator/mockResolver.js";
import {
  LocalToolRegistry,
  type SettleToolsOptions,
  type ToolRegistry,
} from "../evaluator/toolRegistry.js";
import { runAgentTurn } from "../simulate/agentTurn.js";
import type { Eval } from "../types/evals.js";
import type { Tool } from "../types/tools.js";

const usage = (input: number, output: number) => ({
  inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: output, text: output, reasoning: 0 },
});

/** What a provider sends when it reports no token counts for a request. */
const noUsage = {
  inputTokens: {
    total: undefined,
    noCache: undefined,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
};

const dummyModel = new MockLanguageModelV3({
  doGenerate: async () => ({
    content: [{ type: "text", text: "ok" }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: usage(10, 5),
    warnings: [],
  }),
});

describe("agentRunner", () => {
  describe("runLocalEval prompt generation", () => {
    it("should map multi-turn message arrays and inject today's date once", async () => {
      const dummyTools: Tool[] = [
        {
          functionName: "add_topping",
          description: "Adds a topping",
          parameters: {
            type: "object",
            properties: { topping: { type: "string" } },
          },
        },
      ];

      let capturedPrompt: any[] = [];
      const model = new MockLanguageModelV3({
        doGenerate: async (options) => {
          capturedPrompt = options.prompt;
          return {
            content: [{ type: "text", text: "Removed." }],
            finishReason: { unified: "stop", raw: "stop" },
            usage: usage(20, 5),
            warnings: [],
          };
        },
      });

      const evalTest: Eval = {
        name: "Multi-turn local test case",
        messages: [
          { role: "user", type: "message", content: "Add one onion" },
          {
            role: "model",
            type: "functioncall",
            name: "add_topping",
            arguments: { topping: "onion" },
          },
          {
            role: "user",
            type: "functionresponse",
            name: "add_topping",
            response: { result: "Added." },
          },
          { role: "user", type: "message", content: "Remove it." },
        ],
        context: { today: "2026-10-01" },
        expectedCall: [],
      };

      const registry = new LocalToolRegistry(dummyTools, new MockResolver(evalTest.expectedCall));
      await runLocalEval(evalTest, registry, { model, today: "2026-09-30" });

      // System message + 4 conversation messages
      assert.strictEqual(capturedPrompt.length, 5);
      assert.strictEqual(capturedPrompt[0].role, "system");
      const systemText = String(capturedPrompt[0].content);
      assert.strictEqual((systemText.match(/Today's date is:/g) ?? []).length, 1);
      assert.match(systemText, /Today's date is: 2026-10-01\./);

      assert.strictEqual(capturedPrompt[1].role, "user");
      assert.strictEqual(capturedPrompt[2].role, "assistant");
      assert.strictEqual(capturedPrompt[2].content[0].type, "tool-call");
      assert.strictEqual(capturedPrompt[3].role, "tool");
      assert.strictEqual(capturedPrompt[3].content[0].type, "tool-result");
      assert.strictEqual(capturedPrompt[4].role, "user");
    });
  });

  describe("runLocalEval LLM metrics and termination", () => {
    const toppingTool: Tool = {
      functionName: "add_topping",
      description: "Adds a topping",
      parameters: { type: "object", properties: { topping: { type: "string" } } },
    };
    const evalCase: Eval = {
      name: "Local usage tracking",
      messages: [{ role: "user", type: "message", content: "Add onion" }],
      expectedCall: [{ functionName: "add_topping" }],
    };

    /**
     * A model that calls `add_topping` first, and then answers or fails.
     * With `firstStep: "fails"`, its first request fails.
     */
    function twoStepModel(
      secondStep: "answers" | "answers without usage" | "fails",
      firstStep: "calls the tool" | "fails" = "calls the tool",
    ): MockLanguageModelV3 {
      let requests = 0;
      return new MockLanguageModelV3({
        doGenerate: async () => {
          requests += 1;
          if (firstStep === "fails") {
            throw new Error("invalid API key");
          }
          if (requests === 1) {
            return {
              content: [
                {
                  type: "tool-call",
                  toolCallId: "call-1",
                  toolName: "add_topping",
                  input: JSON.stringify({ topping: "onion" }),
                },
              ],
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: usage(100, 20),
              warnings: [],
            };
          }
          if (secondStep === "fails") {
            throw new Error("provider failure");
          }
          return {
            content: [{ type: "text", text: "Added." }],
            finishReason: { unified: "stop", raw: "stop" },
            usage: secondStep === "answers" ? usage(150, 30) : noUsage,
            warnings: [],
          };
        },
      });
    }

    it("reports the steps and the token total of a multi-step run", async () => {
      const registry = new LocalToolRegistry(
        [toppingTool],
        new MockResolver(evalCase.expectedCall),
      );
      const result = await runLocalEval(evalCase, registry, { model: twoStepModel("answers") });

      assert.strictEqual(result.error, undefined);
      assert.deepStrictEqual(
        result.toolCalls.map((call) => call.functionName),
        ["add_topping"],
      );
      assert.strictEqual(result.steps?.length, 2);
      assert.strictEqual(result.termination, "completed");
      assert.strictEqual(result.steps?.[0]?.finishReason, "tool-calls");
      assert.deepStrictEqual(result.steps?.[0]?.usage, {
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
      });
      assert.strictEqual(result.steps?.[1]?.finishReason, "stop");
      assert.deepStrictEqual(result.steps?.[1]?.usage, {
        inputTokens: 150,
        outputTokens: 30,
        totalTokens: 180,
      });
      assert.strictEqual(result.llmSteps, 2);
      assert.deepStrictEqual(result.tokenUsage, {
        inputTokens: 250,
        outputTokens: 50,
        totalTokens: 300,
      });
    });

    it("returns the steps and tokens of the steps that finished when a later request fails", async () => {
      const registry = new LocalToolRegistry(
        [toppingTool],
        new MockResolver(evalCase.expectedCall),
      );
      const result = await runLocalEval(evalCase, registry, { model: twoStepModel("fails") });

      assert.ok(result.error instanceof Error);
      assert.strictEqual(result.error.message, "provider failure");
      assert.strictEqual(result.termination, "error");
      assert.deepStrictEqual(result.toolCalls, []);
      assert.strictEqual(result.steps?.length, 1);
      assert.strictEqual(result.steps?.[0]?.finishReason, "tool-calls");
      assert.deepStrictEqual(result.steps?.[0]?.usage, {
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
      });
      assert.strictEqual(result.llmSteps, 1);
      assert.deepStrictEqual(result.tokenUsage, {
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
      });
    });

    it("reports no token usage when a step finished without any, not a total that leaves it out", async () => {
      const registry = new LocalToolRegistry(
        [toppingTool],
        new MockResolver(evalCase.expectedCall),
      );
      const result = await runLocalEval(evalCase, registry, {
        model: twoStepModel("answers without usage"),
      });

      assert.strictEqual(result.error, undefined);
      assert.strictEqual(result.llmSteps, 2);
      assert.strictEqual(result.steps?.[1]?.finishReason, "stop");
      assert.strictEqual("usage" in (result.steps?.[1] ?? {}), false);
      // The first step used 120 tokens. Reporting 120 would look like the total of both.
      assert.ok(!("tokenUsage" in result));
    });

    it("returns zero steps and no token usage when the first request fails", async () => {
      const registry = new LocalToolRegistry(
        [toppingTool],
        new MockResolver(evalCase.expectedCall),
      );
      const result = await runLocalEval(evalCase, registry, {
        model: twoStepModel("answers", "fails"),
      });

      assert.ok(result.error instanceof Error);
      assert.strictEqual(result.termination, "error");
      assert.deepStrictEqual(result.toolCalls, []);
      assert.deepStrictEqual(result.steps, []);
      assert.strictEqual(result.llmSteps, 0);
      assert.ok(!("tokenUsage" in result));
    });

    it("marks termination as step-limit when maxSteps caps a tool-calling loop", async () => {
      const model = new MockLanguageModelV3({
        doGenerate: async () => ({
          content: [
            {
              type: "tool-call",
              toolCallId: "call-loop",
              toolName: "add_topping",
              input: JSON.stringify({ topping: "onion" }),
            },
          ],
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
          usage: usage(50, 10),
          warnings: [],
        }),
      });
      const registry = new LocalToolRegistry(
        [toppingTool],
        new MockResolver(evalCase.expectedCall),
      );

      const result = await runLocalEval(evalCase, registry, { model, maxSteps: 1 });

      assert.strictEqual(result.error, undefined);
      assert.strictEqual(result.termination, "step-limit");
      assert.strictEqual(result.llmSteps, 1);
      assert.strictEqual(result.steps?.[0]?.finishReason, "tool-calls");
      assert.deepStrictEqual(result.steps?.[0]?.usage, {
        inputTokens: 50,
        outputTokens: 10,
        totalTokens: 60,
      });
    });

    it("detects step-limit via stopWhen even when a tool-call step reports finishReason stop", async () => {
      const model = new MockLanguageModelV3({
        doGenerate: async () => ({
          content: [
            {
              type: "tool-call",
              toolCallId: "call-stop-reason",
              toolName: "add_topping",
              input: JSON.stringify({ topping: "onion" }),
            },
          ],
          finishReason: { unified: "stop", raw: "stop" },
          usage: usage(40, 10),
          warnings: [],
        }),
      });
      const registry = new LocalToolRegistry(
        [toppingTool],
        new MockResolver(evalCase.expectedCall),
      );

      const result = await runLocalEval(evalCase, registry, { model, maxSteps: 1 });

      assert.strictEqual(result.error, undefined);
      assert.strictEqual(result.termination, "step-limit");
      assert.strictEqual(result.llmSteps, 1);
      assert.strictEqual(result.steps?.[0]?.finishReason, "stop");
    });

    it("marks termination as completed when the loop exits naturally without executing tools", async () => {
      const model = new MockLanguageModelV3({
        doGenerate: async () => ({
          content: [],
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
          usage: usage(30, 5),
          warnings: [],
        }),
      });
      const registry = new LocalToolRegistry(
        [toppingTool],
        new MockResolver(evalCase.expectedCall),
      );

      const result = await runLocalEval(evalCase, registry, { model, maxSteps: 1 });

      assert.strictEqual(result.error, undefined);
      assert.strictEqual(result.termination, "completed");
      assert.strictEqual(result.llmSteps, 1);
    });
  });

  describe("runBrowserEval multi-turn message handling", () => {
    it("should pass mapped messages array correctly to agentWithExec.generate", async (t) => {
      const dummyRegistry = {
        getCurrentTools: () => [
          {
            functionName: "add_topping",
            description: "Adds a topping",
            parameters: { type: "object" },
          },
        ],
        executeTool: async () => ({}),
      };

      let capturedPayload: any = null;
      t.mock.method(ai.ToolLoopAgent.prototype, "generate", async (opts: any) => {
        capturedPayload = opts;
        return { steps: [], text: "mock text" };
      });

      const evalTest: Eval = {
        name: "Multi-turn browser test case",
        messages: [
          { role: "user", type: "message", content: "Add one onion" },
          {
            role: "model",
            type: "functioncall",
            name: "add_topping",
            arguments: { topping: "onion" },
          },
          {
            role: "user",
            type: "functionresponse",
            name: "add_topping",
            response: { result: "Added." },
          },
          { role: "user", type: "message", content: "Remove it." },
        ],
        expectedCall: [],
      };

      await runBrowserEval(evalTest, dummyRegistry, { model: dummyModel });

      assert.ok(capturedPayload, "ToolLoopAgent.generate was not called");
      assert.ok(capturedPayload.messages, "messages array was missing from payload");
      assert.strictEqual(capturedPayload.messages.length, 4);
      assert.strictEqual(capturedPayload.messages[0].role, "user");
      assert.strictEqual(capturedPayload.messages[0].content, "Add one onion");
      assert.strictEqual(capturedPayload.messages[1].role, "assistant");
      assert.strictEqual(capturedPayload.messages[1].content[0].type, "tool-call");
      assert.strictEqual(capturedPayload.messages[2].role, "tool");
      assert.strictEqual(capturedPayload.messages[2].content[0].type, "tool-result");
      assert.strictEqual(capturedPayload.messages[3].role, "user");
      assert.strictEqual(capturedPayload.messages[3].content, "Remove it.");
    });

    it("should match tool result strictly by toolCallId when the same tool is called multiple times", async (t) => {
      const dummyRegistry = {
        getCurrentTools: () => [
          {
            functionName: "load_next_results",
            description: "Loads results",
            parameters: { type: "object" },
          },
        ],
        executeTool: async () => ({}),
      };

      t.mock.method(ai.ToolLoopAgent.prototype, "generate", async () => {
        return {
          steps: [
            {
              toolCalls: [
                { toolName: "load_next_results", toolCallId: "call-1", input: { page: 1 } },
                { toolName: "load_next_results", toolCallId: "call-2", input: { page: 2 } },
              ],
              toolResults: [
                { toolName: "load_next_results", toolCallId: "call-1", result: "Page 1 items" },
                { toolName: "load_next_results", toolCallId: "call-2", result: "Page 2 items" },
              ],
            },
          ],
          text: "Done loading",
        };
      });

      const evalTest: Eval = {
        name: "Duplicate tool call test case",
        messages: [{ role: "user", type: "message", content: "Load pages 1 and 2" }],
        expectedCall: [],
      };

      const result = await runBrowserEval(evalTest, dummyRegistry, { model: dummyModel });

      assert.strictEqual(result.toolCalls.length, 2);
      assert.strictEqual(result.toolCalls[0].functionName, "load_next_results");
      assert.deepStrictEqual(result.toolCalls[0].args, { page: 1 });
      assert.strictEqual(result.toolCalls[0].result, "Page 1 items");

      assert.strictEqual(result.toolCalls[1].functionName, "load_next_results");
      assert.deepStrictEqual(result.toolCalls[1].args, { page: 2 });
      assert.strictEqual(result.toolCalls[1].result, "Page 2 items");
    });

    it("should handle onToolExecutionStart and onToolExecutionEnd callbacks without error", async (t) => {
      const dummyRegistry = {
        getCurrentTools: () => [
          {
            functionName: "test_tool",
            description: "Test tool",
            parameters: { type: "object" },
          },
        ],
        executeTool: async () => ({}),
      };

      let capturedCallbacks: {
        onStart?: (event: any) => void;
        onEnd?: (event: any) => void;
      } = {};
      t.mock.method(ai.ToolLoopAgent.prototype, "generate", async function (this: any) {
        capturedCallbacks = {
          onStart: this.settings.onToolExecutionStart,
          onEnd: this.settings.onToolExecutionEnd,
        };
        return { steps: [], text: "done" };
      });

      const evalTest: Eval = {
        name: "Callback test case",
        messages: [{ role: "user", type: "message", content: "Run test" }],
        expectedCall: [],
      };

      await runBrowserEval(evalTest, dummyRegistry, { model: dummyModel, debug: true });

      assert.strictEqual(typeof capturedCallbacks.onStart, "function");
      assert.strictEqual(typeof capturedCallbacks.onEnd, "function");

      assert.doesNotThrow(() => {
        capturedCallbacks.onStart!({
          callId: "call-1",
          messages: [],
          toolCall: {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "test_tool",
            input: { action: "search" },
          },
          toolContext: undefined,
        });
      });

      assert.doesNotThrow(() => {
        capturedCallbacks.onEnd!({
          callId: "call-1",
          messages: [],
          toolExecutionMs: 42,
          toolCall: {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "test_tool",
            input: { action: "search" },
          },
          toolContext: undefined,
          toolOutput: {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "test_tool",
            input: { action: "search" },
            output: { result: "found" },
          },
        });
      });

      assert.doesNotThrow(() => {
        capturedCallbacks.onEnd!({
          callId: "call-1",
          messages: [],
          toolExecutionMs: 15,
          toolCall: {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "test_tool",
            input: { action: "search" },
          },
          toolContext: undefined,
          toolOutput: {
            type: "tool-error",
            toolCallId: "call-1",
            toolName: "test_tool",
            input: { action: "search" },
            error: new Error("tool failure"),
          },
        });
      });
    });

    it("should settle tools before follow-up steps in prepareStep, cap timeoutMs, and skip step 0", async (t) => {
      const settleOptions: Array<SettleToolsOptions | undefined> = [];
      let tools: Tool[] = [
        {
          functionName: "search_location",
          description: "Search hotels",
          parameters: { type: "object" },
        },
      ];

      const dummyRegistry: ToolRegistry = {
        getCurrentTools: () => tools,
        executeTool: async () => ({ success: true }),
        waitForToolsToSettle: async (opts?: SettleToolsOptions) => {
          settleOptions.push(opts);
          if (tools.length === 1) {
            tools = [
              ...tools,
              {
                functionName: "filter_search_results",
                description: "Filter results",
                parameters: { type: "object" },
              },
            ];
          }
        },
      };

      t.mock.method(ai.ToolLoopAgent.prototype, "generate", async function (this: any) {
        const countBeforeRun = settleOptions.length;
        const step0Result = await this.settings.prepareStep({ stepNumber: 0, steps: [] });
        assert.strictEqual(step0Result, undefined);
        assert.strictEqual(settleOptions.length, countBeforeRun, "Should not settle before step 0");

        const step1Result = await this.settings.prepareStep({ stepNumber: 1, steps: [{}] });
        assert.strictEqual(step1Result, undefined);
        assert.strictEqual(settleOptions.length, countBeforeRun + 1, "Should settle before step 1");
        assert.deepStrictEqual(Object.keys(this.settings.tools), [
          "search_location",
          "filter_search_results",
        ]);

        return {
          steps: [
            { text: "", toolCalls: [], toolResults: [] },
            { text: "Done", toolCalls: [], toolResults: [] },
          ],
          text: "Done",
        };
      });

      const evalCase: Eval = {
        name: "Dynamic tool registration",
        messages: [{ role: "user", type: "message", content: "Search and filter" }],
        expectedCall: [],
      };

      const result = await runBrowserEval(evalCase, dummyRegistry, { model: dummyModel });

      assert.strictEqual(settleOptions.length, 1);
      assert.strictEqual(settleOptions[0], undefined);
      assert.deepStrictEqual(
        result.steps?.map((s) => s.availableTools?.map((tool) => tool.functionName)),
        [["search_location"], ["search_location", "filter_search_results"]],
      );

      // Short timeoutMs (< DEFAULT_SETTLE_TIMEOUT_MS) caps settle timeout down; large timeoutMs caps at DEFAULT_SETTLE_TIMEOUT_MS; 0 disables override.
      await runBrowserEval(evalCase, dummyRegistry, { model: dummyModel, timeoutMs: 500 });
      await runBrowserEval(evalCase, dummyRegistry, { model: dummyModel, timeoutMs: 30_000 });
      await runBrowserEval(evalCase, dummyRegistry, { model: dummyModel, timeoutMs: 0 });

      assert.deepStrictEqual(settleOptions.slice(1), [
        { timeoutMs: 500 },
        { timeoutMs: DEFAULT_SETTLE_TIMEOUT_MS },
        undefined,
      ]);
    });

    it("adds up the token usage of the steps, and keeps the steps that finished on error", async (t) => {
      const dummyRegistry: ToolRegistry = {
        getCurrentTools: () => [],
        executeTool: async () => ({}),
      };
      const evalCase: Eval = {
        name: "Usage tracking",
        messages: [{ role: "user", type: "message", content: "Hi" }],
        expectedCall: [],
      };

      let generateImpl: (this: any) => Promise<any>;
      t.mock.method(ai.ToolLoopAgent.prototype, "generate", async function (this: any) {
        return generateImpl.call(this);
      });

      const step = { text: "Done", toolCalls: [], toolResults: [] };
      const runWith = (stepUsages: unknown[], total: unknown) => {
        generateImpl = async function (this: any) {
          stepUsages.forEach((stepUsage, index) =>
            this.settings.onStepFinish({
              stepNumber: index,
              finishReason: "tool-calls",
              ...step,
              usage: stepUsage,
            }),
          );
          return { steps: stepUsages.map(() => step), text: "Done", usage: total };
        };
      };

      runWith(
        [
          { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
          { inputTokens: 120, outputTokens: 35, totalTokens: 155 },
        ],
        // Not the sum of the steps, to show which of the two is reported.
        { inputTokens: 999, outputTokens: 999, totalTokens: 1998 },
      );
      const okResult = await runBrowserEval(evalCase, dummyRegistry, { model: dummyModel });
      assert.strictEqual(okResult.llmSteps, 2);
      assert.strictEqual(okResult.termination, "completed");
      assert.strictEqual(okResult.steps?.[0]?.finishReason, "tool-calls");
      assert.deepStrictEqual(okResult.steps?.[0]?.usage, {
        inputTokens: 100,
        outputTokens: 25,
        totalTokens: 125,
      });
      assert.deepStrictEqual(okResult.tokenUsage, {
        inputTokens: 220,
        outputTokens: 60,
        totalTokens: 280,
      });

      // A step that reports no usage: the SDK total counts it as zero, the result does not.
      runWith(
        [
          { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
          { inputTokens: undefined, outputTokens: undefined, totalTokens: undefined },
        ],
        { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
      );
      const partial = await runBrowserEval(evalCase, dummyRegistry, { model: dummyModel });
      assert.strictEqual(partial.llmSteps, 2);
      assert.ok(!("tokenUsage" in partial));

      generateImpl = async function (this: any) {
        this.settings.onStepFinish({
          stepNumber: 1,
          finishReason: "tool-calls",
          text: "Partial",
          toolCalls: [],
          toolResults: [],
          usage: { inputTokens: 90, outputTokens: 15 },
        });
        throw new Error("provider failure");
      };

      const errResult = await runBrowserEval(evalCase, dummyRegistry, { model: dummyModel });
      assert.ok(errResult.error instanceof Error);
      assert.strictEqual(errResult.termination, "error");
      assert.strictEqual(errResult.steps?.length, 1);
      assert.strictEqual(errResult.steps?.[0]?.finishReason, "tool-calls");
      assert.deepStrictEqual(errResult.steps?.[0]?.usage, {
        inputTokens: 90,
        outputTokens: 15,
        totalTokens: 105,
      });
      assert.strictEqual(errResult.llmSteps, 1);
      assert.deepStrictEqual(errResult.tokenUsage, {
        inputTokens: 90,
        outputTokens: 15,
        totalTokens: 105,
      });

      generateImpl = async () => {
        throw new Error("invalid API key");
      };

      const failedAtOnce = await runBrowserEval(evalCase, dummyRegistry, { model: dummyModel });
      assert.ok(failedAtOnce.error instanceof Error);
      assert.strictEqual(failedAtOnce.termination, "error");
      assert.strictEqual(failedAtOnce.llmSteps, 0);
      assert.ok(!("tokenUsage" in failedAtOnce));
    });

    it("marks termination as step-limit when ToolLoopAgent hits maxSteps in runBrowserEval", async () => {
      const model = new MockLanguageModelV3({
        doGenerate: async () => ({
          content: [
            {
              type: "tool-call",
              toolCallId: "call-browser-loop",
              toolName: "add_topping",
              input: JSON.stringify({ topping: "mushroom" }),
            },
          ],
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
          usage: {
            inputTokens: { total: 40, noCache: 40, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 10, text: 10, reasoning: undefined },
          },
          warnings: [],
        }),
      });

      const dummyRegistry = {
        getCurrentTools: () => [
          {
            functionName: "add_topping",
            description: "Adds a topping",
            parameters: { type: "object", properties: { topping: { type: "string" } } },
          },
        ],
        executeTool: async () => ({ ok: true }),
      };

      const result = await runBrowserEval(
        {
          messages: [{ type: "message", role: "user", content: "Add mushroom" }],
          expectedCall: null,
        },
        dummyRegistry,
        { model, maxSteps: 2 },
      );

      assert.strictEqual(result.error, undefined);
      assert.strictEqual(result.termination, "step-limit");
      assert.strictEqual(result.llmSteps, 2);
      assert.strictEqual(result.toolCalls.length, 2);
      assert.strictEqual(result.steps?.length, 2);
      assert.strictEqual(result.steps?.[0]?.finishReason, "tool-calls");
      assert.deepStrictEqual(result.steps?.[0]?.usage, {
        inputTokens: 40,
        outputTokens: 10,
        totalTokens: 50,
      });
    });
  });
});

describe("executeBrowserTool", () => {
  for (const mode of ["single", "turns"] as const) {
    it(`forwards a timeout result through the real ${mode} SDK loop`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      let entered!: (signal: AbortSignal) => void;
      const started = new Promise<AbortSignal>((resolve) => {
        entered = resolve;
      });
      const registry: ToolRegistry = {
        getCurrentTools: () => [
          { functionName: "slow", description: "Wait", parameters: { type: "object" } },
        ],
        executeTool: (_name, _args, options) => {
          if (!options?.signal) throw new Error("missing signal");
          entered(options.signal);
          return new Promise(() => {});
        },
      };
      let generations = 0;
      let nextPrompt = "";
      const model = new MockLanguageModelV3({
        doGenerate: async (options) => {
          if (generations++ === 0) {
            return {
              content: [{ type: "tool-call", toolName: "slow", toolCallId: "t", input: "{}" }],
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: usage(1, 1),
              warnings: [],
            };
          }
          nextPrompt = JSON.stringify(options.prompt);
          return {
            content: [{ type: "text", text: "Could not complete." }],
            finishReason: { unified: "stop", raw: "stop" },
            usage: usage(1, 1),
            warnings: [],
          };
        },
      });
      const run =
        mode === "single"
          ? runBrowserEval(
              {
                name: "timeout",
                messages: [{ role: "user", type: "message", content: "Wait." }],
                expectedCall: null,
              },
              registry,
              { model, maxSteps: 2, timeoutMs: 42 },
            )
          : runAgentTurn({
              messages: [{ role: "user", content: "Wait." }],
              registry,
              model,
              maxSteps: 2,
              toolTimeoutMs: 42,
            });
      const signal = await Promise.race([
        started,
        run.then(() => {
          throw new Error("tool never started");
        }),
      ]);
      assert.strictEqual(signal.aborted, false);
      t.mock.timers.tick(42);
      const result = await run;
      assert.strictEqual(result.error, undefined);
      assert.strictEqual(signal.aborted, true);
      assert.match(nextPrompt, /timed out after 42 ms/);
    });
  }

  it("returns a model-visible error and cancels only the timed-out invocation", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const signals: AbortSignal[] = [];
    const registry: ToolRegistry = {
      getCurrentTools: () => [],
      executeTool: async (name, _args, options) => {
        assert.ok(options?.signal);
        signals.push(options.signal);
        return name === "slow" ? new Promise(() => {}) : { ok: true };
      },
    };
    const slow = executeBrowserTool(registry, "slow", {}, 25);
    assert.deepStrictEqual(await executeBrowserTool(registry, "fast", {}, 25), { ok: true });
    t.mock.timers.tick(24);
    assert.strictEqual(signals[0].aborted, false);
    t.mock.timers.tick(1);
    assert.deepStrictEqual(await slow, { error: 'Tool "slow" timed out after 25 ms.' });
    assert.deepStrictEqual(
      signals.map((s) => s.aborted),
      [true, false],
    );
  });

  it("uses the default deadline when a browser caller supplies no timeout", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const registry: ToolRegistry = {
      getCurrentTools: () => [],
      executeTool: () => new Promise(() => {}),
    };
    const slow = executeBrowserTool(registry, "slow", {});
    t.mock.timers.tick(30_000);
    assert.deepStrictEqual(await slow, { error: 'Tool "slow" timed out after 30000 ms.' });
  });

  it("preserves unexpected registry exceptions, including unrelated TimeoutError-named errors", async () => {
    const registry: ToolRegistry = {
      getCurrentTools: () => [],
      executeTool: async (name) => {
        if (name === "dom-timeout") {
          const err = new Error("DOM operation timed out");
          err.name = "TimeoutError";
          throw err;
        }
        throw new Error("provider disconnected");
      },
    };
    await assert.rejects(executeBrowserTool(registry, "read", {}, 500), /provider disconnected/);
    await assert.rejects(
      executeBrowserTool(registry, "dom-timeout", {}, 500),
      /DOM operation timed out/,
    );
  });

  it("preserves falsy return values and ignores late settlement after timeout", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let rejectLate!: (err: Error) => void;
    const registry: ToolRegistry = {
      getCurrentTools: () => [],
      executeTool: (name) => {
        if (name === "bool") return Promise.resolve(false);
        if (name === "zero") return Promise.resolve(0);
        if (name === "nil") return Promise.resolve(null);
        return new Promise((_resolve, reject) => {
          rejectLate = reject;
        });
      },
    };
    assert.strictEqual(await executeBrowserTool(registry, "bool", {}, 50), false);
    assert.strictEqual(await executeBrowserTool(registry, "zero", {}, 50), 0);
    assert.strictEqual(await executeBrowserTool(registry, "nil", {}, 50), null);

    const timedOut = executeBrowserTool(registry, "late", {}, 20);
    t.mock.timers.tick(20);
    assert.deepStrictEqual(await timedOut, { error: 'Tool "late" timed out after 20 ms.' });
    // Late rejection must be swallowed cleanly by withTimeout without unhandledRejection.
    rejectLate(new Error("late failure"));
    await Promise.resolve();
  });
});
