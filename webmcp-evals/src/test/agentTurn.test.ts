/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { describe, it } from "node:test";
import * as ai from "ai";
import { MockLanguageModelV3 } from "ai/test";
import type { SettleToolsOptions, ToolRegistry } from "../evaluator/toolRegistry.js";
import { runAgentTurn } from "../simulate/agentTurn.js";

const registry: any = {
  getCurrentTools: () => [
    { functionName: "addToCart", description: "Adds an item", parameters: { type: "object" } },
  ],
  executeTool: async () => ({}),
};

function turn(overrides: Record<string, unknown> = {}) {
  return {
    messages: [{ role: "user" as const, content: "I need a jacket." }],
    registry,
    model: {} as any,
    maxSteps: 6,
    ...overrides,
  };
}

describe("runAgentTurn", () => {
  it("hands the agent the whole conversation, not just the newest message", async (t) => {
    let captured: any = null;
    t.mock.method(ai.ToolLoopAgent.prototype, "generate", async (options: any) => {
      captured = options;
      return { steps: [], text: "Sure.", responseMessages: [] };
    });

    const history = [
      { role: "user" as const, content: "I need a jacket." },
      { role: "assistant" as const, content: "What kind?" },
      { role: "user" as const, content: "Leather." },
    ];
    await runAgentTurn(turn({ messages: history }));

    assert.strictEqual(captured.messages.length, 3);
    assert.deepStrictEqual(captured.messages, history);
  });

  it("returns the messages the turn generated so the next turn can continue it", async (t) => {
    const generatedMessages = [
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1" }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c1" }] },
    ];
    t.mock.method(ai.ToolLoopAgent.prototype, "generate", async () => ({
      steps: [],
      text: "Added.",
      responseMessages: generatedMessages,
      response: { messages: [{ role: "assistant", content: "Added." }] },
    }));

    const result = await runAgentTurn(turn());

    assert.deepStrictEqual(result.responseMessages, generatedMessages);
    assert.strictEqual(result.text, "Added.");
  });

  it("preserves tool call and result through the real AI SDK loop into the next turn", async () => {
    // Runs the real ToolLoopAgent against a scripted MockLanguageModelV3 (no
    // generate() stub) so the test exercises AI SDK 7's responseMessages vs
    // final-step-only response.messages directly.
    const promptsReceived: unknown[][] = [];
    const usage = {
      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 5, text: 5, reasoning: 0 },
    };
    let callCount = 0;
    const scriptedModel = new MockLanguageModelV3({
      doGenerate: async (options) => {
        promptsReceived.push(options.prompt);
        callCount++;
        if (callCount === 1) {
          return {
            content: [
              {
                type: "tool-call",
                toolCallId: "call-cart-42",
                toolName: "addToCart",
                input: JSON.stringify({ productId: "cart-42" }),
              },
            ],
            finishReason: { unified: "tool-calls", raw: "tool_calls" },
            usage,
            warnings: [],
          };
        }
        if (callCount === 2) {
          return {
            content: [{ type: "text", text: "Added cart-42 to your cart." }],
            finishReason: { unified: "stop", raw: "stop" },
            usage,
            warnings: [],
          };
        }
        return {
          content: [{ type: "text", text: "Your cart id is cart-42." }],
          finishReason: { unified: "stop", raw: "stop" },
          usage,
          warnings: [],
        };
      },
    });

    const cartRegistry: ToolRegistry = {
      getCurrentTools: () => [
        {
          functionName: "addToCart",
          description: "Adds an item to the cart",
          parameters: {
            type: "object",
            properties: { productId: { type: "string" } },
            required: ["productId"],
          },
        },
      ],
      executeTool: async (name, args) => {
        assert.strictEqual(name, "addToCart");
        assert.deepStrictEqual(args, { productId: "cart-42" });
        return { ok: true, cartId: "cart-42" };
      },
    };

    const turn1Messages = [{ role: "user" as const, content: "Add cart-42 to my cart." }];
    const turn1 = await runAgentTurn({
      messages: turn1Messages,
      registry: cartRegistry,
      model: scriptedModel,
      maxSteps: 6,
    });

    assert.strictEqual(turn1.error, undefined);
    assert.strictEqual(turn1.text, "Added cart-42 to your cart.");
    assert.strictEqual(turn1.steps.length, 2);
    assert.deepStrictEqual(
      turn1.responseMessages.map((m) => m.role),
      ["assistant", "tool", "assistant"],
    );

    const toolCallPart = (turn1.responseMessages[0]?.content as any[])?.find(
      (p) => p.type === "tool-call",
    );
    assert.strictEqual(toolCallPart?.toolCallId, "call-cart-42");
    assert.strictEqual(toolCallPart?.toolName, "addToCart");

    const toolResultPart = (turn1.responseMessages[1]?.content as any[])?.find(
      (p) => p.type === "tool-result",
    );
    assert.strictEqual(toolResultPart?.toolCallId, "call-cart-42");
    assert.deepStrictEqual(toolResultPart?.output, {
      type: "json",
      value: { ok: true, cartId: "cart-42" },
    });

    // Feed Turn 1's responseMessages into Turn 2 (mirroring conversation.ts)
    // and verify the model actually receives the prior tool call and result
    // without duplicating Turn 1's user message.
    const turn2 = await runAgentTurn({
      messages: [
        ...turn1Messages,
        ...turn1.responseMessages,
        { role: "user" as const, content: "What was the cart id?" },
      ],
      registry: cartRegistry,
      model: scriptedModel,
      maxSteps: 6,
    });

    assert.strictEqual(turn2.error, undefined);
    assert.strictEqual(turn2.text, "Your cart id is cart-42.");
    assert.strictEqual(promptsReceived.length, 3);

    const turn2Prompt = promptsReceived[2] as Array<{ role: string; content: unknown }>;
    assert.deepStrictEqual(
      turn2Prompt.map((m) => m.role),
      ["system", "user", "assistant", "tool", "assistant", "user"],
    );
    assert.match(JSON.stringify(turn2Prompt[3]), /call-cart-42/);
    assert.match(JSON.stringify(turn2Prompt[3]), /cart-42/);
  });

  it("pairs each tool call with its own result when one tool is called twice", async (t) => {
    t.mock.method(ai.ToolLoopAgent.prototype, "generate", async () => ({
      steps: [
        {
          text: "",
          toolCalls: [
            { toolName: "addToCart", toolCallId: "call-1", input: { productId: "p3" } },
            { toolName: "addToCart", toolCallId: "call-2", input: { productId: "p4" } },
          ],
          toolResults: [
            { toolName: "addToCart", toolCallId: "call-2", result: "p4 added" },
            { toolName: "addToCart", toolCallId: "call-1", result: "p3 added" },
          ],
        },
      ],
      text: "Both added.",
      responseMessages: [],
    }));

    const result = await runAgentTurn(turn());

    assert.deepStrictEqual(
      result.toolCalls.map((call) => [call.args, call.result]),
      [
        [{ productId: "p3" }, "p3 added"],
        [{ productId: "p4" }, "p4 added"],
      ],
    );
  });

  it("keeps the steps taken before a turn broke, alongside the error", async (t) => {
    t.mock.method(ai.ToolLoopAgent.prototype, "generate", async function (this: any) {
      // Replays what the SDK does to a turn that dies midway: one step is
      // reported, then the call fails. Reaching for the agent's own
      // `settings` couples this to an SDK internal, but the callback is the
      // only route to the partial trajectory, and a rename breaks the test
      // loudly rather than quietly.
      this.settings.onStepFinish({ text: "Looking for jackets", toolCalls: [], toolResults: [] });
      throw new Error("aborted");
    });

    const result = await runAgentTurn(turn());

    assert.ok(result.error instanceof Error);
    assert.strictEqual((result.error as Error).message, "aborted");
    assert.strictEqual(result.text, "Looking for jackets");
    assert.strictEqual(result.steps.length, 1);
    assert.strictEqual(result.steps[0].text, "Looking for jackets");
    assert.deepStrictEqual(result.responseMessages, []);
  });

  it("publishes a snapshot after every completed step", async (t) => {
    t.mock.method(ai.ToolLoopAgent.prototype, "generate", async function (this: any) {
      this.settings.onStepFinish({
        text: "",
        toolCalls: [{ toolName: "addToCart", toolCallId: "call-1", input: { productId: "p3" } }],
        toolResults: [{ toolName: "addToCart", toolCallId: "call-1", result: "p3 added" }],
      });
      throw new Error("next step stalled");
    });
    let snapshot: any;

    await runAgentTurn(turn({ onProgress: (progress: any) => (snapshot = progress) }));

    assert.strictEqual(snapshot.steps.length, 1);
    assert.deepStrictEqual(snapshot.toolCalls, [
      { functionName: "addToCart", args: { productId: "p3" }, result: "p3 added" },
    ]);
  });

  it("forwards an abort signal so a budget can cut the turn short", async (t) => {
    let captured: any = null;
    t.mock.method(ai.ToolLoopAgent.prototype, "generate", async (options: any) => {
      captured = options;
      return { steps: [], text: "", responseMessages: [] };
    });

    const controller = new AbortController();
    await runAgentTurn(turn({ abortSignal: controller.signal }));

    assert.strictEqual(captured.abortSignal, controller.signal);
  });

  it("omits the abort signal entirely when there is no budget to enforce", async (t) => {
    let captured: any = null;
    t.mock.method(ai.ToolLoopAgent.prototype, "generate", async (options: any) => {
      captured = options;
      return { steps: [], text: "", responseMessages: [] };
    });

    await runAgentTurn(turn());

    assert.ok(!("abortSignal" in captured));
  });

  it("waits for tools to settle before follow-up steps and respects the abort signal", async (t) => {
    const settleOptions: Array<SettleToolsOptions | undefined> = [];
    let currentTools = [
      { functionName: "search_location", description: "Search", parameters: { type: "object" } },
    ];
    const dynamicRegistry: ToolRegistry = {
      getCurrentTools: () => currentTools,
      executeTool: async () => ({}),
      waitForToolsToSettle: async (opts?: SettleToolsOptions) => {
        settleOptions.push(opts);
        currentTools = [
          ...currentTools,
          {
            functionName: "filter_search_results",
            description: "Filter",
            parameters: { type: "object" },
          },
        ];
      },
    };

    t.mock.method(ai.ToolLoopAgent.prototype, "generate", async function (this: any) {
      const step0Result = await this.settings.prepareStep({ stepNumber: 0, steps: [] });
      assert.strictEqual(step0Result, undefined);
      assert.strictEqual(settleOptions.length, 0);
      assert.deepStrictEqual(Object.keys(this.settings.tools), ["search_location"]);

      const step1Result = await this.settings.prepareStep({ stepNumber: 1, steps: [{}] });
      assert.strictEqual(step1Result, undefined);
      assert.strictEqual(settleOptions.length, 1);
      assert.deepStrictEqual(Object.keys(this.settings.tools), [
        "search_location",
        "filter_search_results",
      ]);
      return {
        steps: [
          { text: "", toolCalls: [], toolResults: [] },
          { text: "Filtered.", toolCalls: [], toolResults: [] },
        ],
        text: "Filtered.",
        responseMessages: [],
      };
    });

    const controller = new AbortController();
    const result = await runAgentTurn(
      turn({ registry: dynamicRegistry, abortSignal: controller.signal }),
    );

    assert.strictEqual(settleOptions[0]?.signal, controller.signal);
    assert.deepStrictEqual(
      result.steps.map((step) => step.availableTools?.map((tool) => tool.functionName)),
      [["search_location"], ["search_location", "filter_search_results"]],
    );

    // Without an abortSignal, waitForToolsToSettle receives undefined.
    await runAgentTurn(turn({ registry: dynamicRegistry }));
    assert.strictEqual(settleOptions[1], undefined);
  });

  it("aborts prepareStep immediately if abortSignal fires while settling tools", async (t) => {
    const controller = new AbortController();
    let getCurrentToolsCalls = 0;
    const abortingRegistry: ToolRegistry = {
      getCurrentTools: () => {
        getCurrentToolsCalls++;
        return [
          {
            functionName: "search_location",
            description: "Search",
            parameters: { type: "object" },
          },
        ];
      },
      executeTool: async () => ({}),
      waitForToolsToSettle: async () => {
        controller.abort(new Error("budget expired"));
      },
    };

    t.mock.method(ai.ToolLoopAgent.prototype, "generate", async function (this: any) {
      await this.settings.prepareStep({ stepNumber: 1, steps: [{}] });
      return { steps: [], text: "", responseMessages: [] };
    });

    const result = await runAgentTurn(
      turn({ registry: abortingRegistry, abortSignal: controller.signal }),
    );
    assert.ok(result.error instanceof Error);
    assert.strictEqual((result.error as Error).message, "budget expired");
    assert.strictEqual(getCurrentToolsCalls, 1, "Should not re-read tools after abort");
  });

  it("reports llmSteps, tokenUsage, finishReason, and per-step usage on completion, progress snapshots, and errors", async (t) => {
    const snapshots: Array<{
      llmSteps?: number;
      tokenUsage?: unknown;
      steps?: Array<{ finishReason?: string; usage?: unknown }>;
    }> = [];
    t.mock.method(ai.ToolLoopAgent.prototype, "generate", async function (this: any) {
      this.settings.onStepFinish({
        text: "",
        finishReason: "tool-calls",
        toolCalls: [],
        toolResults: [],
        usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      });
      this.settings.onStepFinish({
        text: "Done.",
        finishReason: "stop",
        toolCalls: [],
        toolResults: [],
        usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
      });
      return {
        steps: [
          { text: "", toolCalls: [], toolResults: [] },
          { text: "Done.", toolCalls: [], toolResults: [] },
        ],
        text: "Done.",
        usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 },
        responseMessages: [],
      };
    });

    const ok = await runAgentTurn(
      turn({
        onProgress: (progress: any) =>
          snapshots.push({
            llmSteps: progress.llmSteps,
            tokenUsage: progress.tokenUsage,
            steps: progress.steps.map((s: any) => ({
              finishReason: s.finishReason,
              usage: s.usage,
            })),
          }),
      }),
    );
    assert.strictEqual(ok.llmSteps, 2);
    assert.deepStrictEqual(ok.tokenUsage, { inputTokens: 200, outputTokens: 50, totalTokens: 250 });
    assert.strictEqual(ok.steps[0]?.finishReason, "tool-calls");
    assert.deepStrictEqual(ok.steps[0]?.usage, {
      inputTokens: 80,
      outputTokens: 20,
      totalTokens: 100,
    });
    assert.strictEqual(ok.steps[1]?.finishReason, "stop");
    assert.deepStrictEqual(ok.steps[1]?.usage, {
      inputTokens: 120,
      outputTokens: 30,
      totalTokens: 150,
    });
    assert.deepStrictEqual(snapshots, [
      {
        llmSteps: 1,
        tokenUsage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
        steps: [
          {
            finishReason: "tool-calls",
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          },
        ],
      },
      {
        llmSteps: 2,
        tokenUsage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 },
        steps: [
          {
            finishReason: "tool-calls",
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          },
          {
            finishReason: "stop",
            usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
          },
        ],
      },
    ]);

    t.mock.method(ai.ToolLoopAgent.prototype, "generate", async function (this: any) {
      this.settings.onStepFinish({
        text: "Working",
        finishReason: "tool-calls",
        toolCalls: [],
        toolResults: [],
        usage: { inputTokens: 50, outputTokens: 10 },
      });
      throw new Error("boom");
    });

    const failed = await runAgentTurn(turn());
    assert.strictEqual(failed.llmSteps, 1);
    assert.strictEqual(failed.termination, "error");
    assert.strictEqual(failed.steps[0]?.finishReason, "tool-calls");
    assert.deepStrictEqual(failed.steps[0]?.usage, {
      inputTokens: 50,
      outputTokens: 10,
      totalTokens: 60,
    });
    assert.deepStrictEqual(failed.tokenUsage, {
      inputTokens: 50,
      outputTokens: 10,
      totalTokens: 60,
    });
  });

  it("reports termination as step-limit when stopWhen caps a turn, and completed otherwise", async (t) => {
    t.mock.method(ai.ToolLoopAgent.prototype, "generate", async function (this: any) {
      const capped = await this.settings.stopWhen({
        steps: [
          { finishReason: "tool-calls", toolCalls: [{ toolName: "addToCart" }] },
          { finishReason: "tool-calls", toolCalls: [{ toolName: "addToCart" }] },
        ],
      });
      assert.strictEqual(capped, true);
      return {
        text: "",
        steps: [
          {
            text: "",
            finishReason: "tool-calls",
            toolCalls: [],
            toolResults: [],
            usage: { inputTokens: 30, outputTokens: 10 },
          },
          {
            text: "",
            finishReason: "tool-calls",
            toolCalls: [],
            toolResults: [],
            usage: { inputTokens: 40, outputTokens: 10 },
          },
        ],
        responseMessages: [],
      };
    });

    const cappedResult = await runAgentTurn(turn({ maxSteps: 2 }));
    assert.strictEqual(cappedResult.termination, "step-limit");
    assert.strictEqual(cappedResult.steps.length, 2);
    assert.strictEqual(cappedResult.steps[1]?.finishReason, "tool-calls");

    t.mock.method(ai.ToolLoopAgent.prototype, "generate", async function (this: any) {
      return {
        text: "All set.",
        steps: [{ text: "All set.", finishReason: "stop", toolCalls: [], toolResults: [] }],
        responseMessages: [{ role: "assistant", content: "All set." }],
      };
    });

    const completedResult = await runAgentTurn(turn({ maxSteps: 2 }));
    assert.strictEqual(completedResult.termination, "completed");
  });
});
