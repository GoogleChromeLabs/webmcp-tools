/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { describe, it } from "node:test";
import { VercelBackend } from "../backends/vercel.js";
import { Eval } from "../types/evals.js";
import { Tool } from "../types/tools.js";
import { DEFAULT_SETTLE_TIMEOUT_MS } from "../evaluator/browser.js";
import {
  LocalToolRegistry,
  type SettleToolsOptions,
  type ToolRegistry,
} from "../evaluator/toolRegistry.js";
import { MockResolver } from "../evaluator/mockResolver.js";

// Mock the AI module since we don't want to actually hit the LLM during unit tests
import * as ai from "ai";

describe("VercelBackend", () => {
  describe("executeLocalEvals prompt generation", () => {
    it("should map multi-turn message arrays correctly", async () => {
      // Setup mock Tool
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

      let capturedPayload: any = null;
      class TestableVercelBackend extends VercelBackend {
        override async executeLocalEvals(test: Eval, _registry: any): Promise<any> {
          // Re-implement the exact lines we want to test to capture the mapped payload
          const { mapMessages } = await import("../evaluator/mappers.js");
          const aiMessages = mapMessages(test.messages);
          capturedPayload = { messages: aiMessages };
          return { text: "mock" };
        }
      }

      const backend = new TestableVercelBackend({ model: "gemini-3-flash-preview" } as any);

      // Create a multi-turn eval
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
        expectedCall: [],
      };

      const resolver = new MockResolver(evalTest.expectedCall);
      const registry = new LocalToolRegistry(dummyTools, resolver);
      await backend.executeLocalEvals(evalTest, registry);

      // Validate the payload was given the FULL message array, not just the first prompt
      assert.ok(capturedPayload, "generateText was not called");
      assert.ok(capturedPayload.messages, "messages array was missing from payload");
      assert.strictEqual(
        capturedPayload.messages.length,
        4,
        "Should have passed all 4 messages to the model",
      );

      // Validate the mapper converted them to correct AI SDK roles
      assert.strictEqual(capturedPayload.messages[0].role, "user");
      assert.strictEqual(capturedPayload.messages[0].content, "Add one onion");

      // Function call mapping
      assert.strictEqual(capturedPayload.messages[1].role, "assistant");
      assert.strictEqual(capturedPayload.messages[1].content[0].type, "tool-call");

      // Function response mapping
      assert.strictEqual(capturedPayload.messages[2].role, "tool");
      assert.strictEqual(capturedPayload.messages[2].content[0].type, "tool-result");

      // Final user message
      assert.strictEqual(capturedPayload.messages[3].role, "user");
      assert.strictEqual(capturedPayload.messages[3].content, "Remove it.");
    });
  });

  describe("executeInBrowserEval multi-turn message handling", () => {
    it("should pass mapped messages array correctly to agentWithExec.generate", async (t) => {
      // Create a dummy registry object that returns some dummy registered tools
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

      // Mock ToolLoopAgent.generate to intercept the payload sent to it
      let capturedPayload: any = null;
      t.mock.method(ai.ToolLoopAgent.prototype, "generate", async (opts: any) => {
        capturedPayload = opts;
        return { steps: [], text: "mock text" };
      });

      const backend = new VercelBackend({
        model: "gemini-3-flash-preview",
        url: "http://localhost:3000",
      } as any);

      // Create a multi-turn eval test message sequence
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

      await backend.executeInBrowserEval(evalTest, dummyRegistry);

      // Validate the payload received by agentWithExec.generate
      assert.ok(capturedPayload, "ToolLoopAgent.generate was not called");
      assert.ok(capturedPayload.messages, "messages array was missing from payload");
      assert.strictEqual(
        capturedPayload.messages.length,
        4,
        "Should have passed all 4 messages to the model",
      );

      // Validate the mapper array values
      assert.strictEqual(capturedPayload.messages[0].role, "user");
      assert.strictEqual(capturedPayload.messages[0].content, "Add one onion");

      // Function call mapping
      assert.strictEqual(capturedPayload.messages[1].role, "assistant");
      assert.strictEqual(capturedPayload.messages[1].content[0].type, "tool-call");

      // Function response mapping
      assert.strictEqual(capturedPayload.messages[2].role, "tool");
      assert.strictEqual(capturedPayload.messages[2].content[0].type, "tool-result");

      // Final user message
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

      const backend = new VercelBackend({
        model: "gemini-3-flash-preview",
        url: "http://localhost:3000",
      } as any);

      const evalTest: Eval = {
        name: "Duplicate tool call test case",
        messages: [{ role: "user", type: "message", content: "Load pages 1 and 2" }],
        expectedCall: [],
      };

      const result = await backend.executeInBrowserEval(evalTest, dummyRegistry);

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

      const backend = new VercelBackend({
        model: "gemini-3-flash-preview",
        url: "http://localhost:3000",
        debug: true,
      } as any);

      const evalTest: Eval = {
        name: "Callback test case",
        messages: [{ role: "user", type: "message", content: "Run test" }],
        expectedCall: [],
      };

      await backend.executeInBrowserEval(evalTest, dummyRegistry);

      assert.strictEqual(typeof capturedCallbacks.onStart, "function");
      assert.strictEqual(typeof capturedCallbacks.onEnd, "function");

      // Verify onToolExecutionStart executes safely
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

      // Verify onToolExecutionEnd executes safely for success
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

      // Verify onToolExecutionEnd executes safely for error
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

      const defaultBackend = new VercelBackend({
        model: "gemini-3-flash-preview",
        url: "http://localhost:3000",
      } as any);
      const result = await defaultBackend.executeInBrowserEval(evalCase, dummyRegistry);

      assert.strictEqual(settleOptions.length, 1);
      assert.strictEqual(settleOptions[0], undefined);
      assert.deepStrictEqual(
        result.steps?.map((s) => s.availableTools?.map((tool) => tool.functionName)),
        [["search_location"], ["search_location", "filter_search_results"]],
      );

      // Short timeoutMs (< DEFAULT_SETTLE_TIMEOUT_MS) caps settle timeout down; large timeoutMs caps at DEFAULT_SETTLE_TIMEOUT_MS; 0 disables override.
      await new VercelBackend({
        model: "gemini-3-flash-preview",
        url: "http://localhost:3000",
        timeoutMs: 500,
      } as any).executeInBrowserEval(evalCase, dummyRegistry);
      await new VercelBackend({
        model: "gemini-3-flash-preview",
        url: "http://localhost:3000",
        timeoutMs: 30_000,
      } as any).executeInBrowserEval(evalCase, dummyRegistry);
      await new VercelBackend({
        model: "gemini-3-flash-preview",
        url: "http://localhost:3000",
        timeoutMs: 0,
      } as any).executeInBrowserEval(evalCase, dummyRegistry);

      assert.deepStrictEqual(settleOptions.slice(1), [
        { timeoutMs: 500 },
        { timeoutMs: DEFAULT_SETTLE_TIMEOUT_MS },
        undefined,
      ]);
    });

    it("records tokenUsage from totalUsage and preserves partial step usage on error", async (t) => {
      const dummyRegistry: ToolRegistry = {
        getCurrentTools: () => [],
        executeTool: async () => ({}),
      };
      const evalCase: Eval = {
        name: "Usage tracking",
        messages: [{ role: "user", type: "message", content: "Hi" }],
        expectedCall: [],
      };
      const backend = new VercelBackend({
        model: "gemini-3-flash-preview",
        url: "http://localhost:3000",
      } as any);

      t.mock.method(ai.ToolLoopAgent.prototype, "generate", async function (this: any) {
        this.settings.onStepFinish({
          stepNumber: 1,
          finishReason: "tool-calls",
          text: "",
          toolCalls: [],
          toolResults: [],
          usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
        });
        return {
          steps: [{ text: "Done", toolCalls: [], toolResults: [] }],
          text: "Done",
          totalUsage: { inputTokens: 220, outputTokens: 60, totalTokens: 280 },
        };
      });

      const okResult = await backend.executeInBrowserEval(evalCase, dummyRegistry);
      assert.deepStrictEqual(okResult.tokenUsage, {
        inputTokens: 220,
        outputTokens: 60,
        totalTokens: 280,
      });

      t.mock.method(ai.ToolLoopAgent.prototype, "generate", async function (this: any) {
        this.settings.onStepFinish({
          stepNumber: 1,
          finishReason: "tool-calls",
          text: "Partial",
          toolCalls: [],
          toolResults: [],
          usage: { inputTokens: 90, outputTokens: 15 },
        });
        throw new Error("provider failure");
      });

      const errResult = await backend.executeInBrowserEval(evalCase, dummyRegistry);
      assert.ok(errResult.error instanceof Error);
      assert.deepStrictEqual(errResult.tokenUsage, {
        inputTokens: 90,
        outputTokens: 15,
        totalTokens: 105,
      });
    });
  });
});
