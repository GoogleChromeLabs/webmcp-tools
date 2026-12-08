/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { describe, it } from "node:test";
import { OllamaBackend } from "../backends/ollama.js";
import { Eval } from "../types/evals.js";
import { Tool } from "../types/tools.js";
import { LocalToolRegistry } from "../evaluator/toolRegistry.js";
import { MockResolver } from "../evaluator/mockResolver.js";

describe("OllamaBackend", () => {
  const sampleTools: Tool[] = [
    {
      functionName: "search_product",
      description: "Search for a product",
      parameters: { type: "object", properties: { query: { type: "string" } } },
    },
  ];

  it("should return correct description", () => {
    const backend = new OllamaBackend("http://127.0.0.1:11434", "qwen2.5:14b", "System prompt");
    assert.strictEqual(backend.describe(), "Ollama Backend using model: qwen2.5:14b");
  });

  it("should throw not implemented for executeInBrowserEval", () => {
    const backend = new OllamaBackend("http://127.0.0.1:11434", "qwen2.5:14b", "System prompt");
    assert.rejects(
      async () => {
        await backend.executeInBrowserEval({} as any, {} as any);
      },
      { message: "Method not implemented." },
    );
  });

  it("should execute local evals and return tool calls when Ollama returns tool_calls", async () => {
    const backend = new OllamaBackend("http://127.0.0.1:11434", "qwen2.5:14b", "System prompt");

    let passedRequest: any = null;
    (backend as any).ollama = {
      chat: async (request: any) => {
        passedRequest = request;
        return {
          message: {
            tool_calls: [
              {
                function: {
                  name: "search_product",
                  arguments: { query: "helmet" },
                },
              },
            ],
          },
        };
      },
    };

    const testEval: Eval = {
      name: "Ollama search test",
      messages: [{ role: "user", type: "message", content: "Find helmet" }],
      expectedCall: null,
    };

    const resolver = new MockResolver(testEval.expectedCall);
    const registry = new LocalToolRegistry(sampleTools, resolver);
    const result = await backend.executeLocalEvals(testEval, registry);

    assert.strictEqual(passedRequest.model, "qwen2.5:14b");
    assert.strictEqual(passedRequest.messages[0].role, "system");
    assert.strictEqual(passedRequest.messages[0].content, "System prompt");
    assert.deepStrictEqual(result, {
      toolCalls: [
        {
          functionName: "search_product",
          args: { query: "helmet" },
        },
      ],
      text: undefined,
      llmSteps: 1,
    });
  });

  it("should execute local evals and return text fallback when tool_calls is missing", async () => {
    const backend = new OllamaBackend("http://127.0.0.1:11434", "qwen2.5:14b", "System prompt");

    (backend as any).ollama = {
      chat: async () => {
        return {
          message: {
            content: "Hello",
          },
        };
      },
    };

    const testEval: Eval = {
      name: "Ollama text test",
      messages: [{ role: "user", type: "message", content: "Hi" }],
      expectedCall: null,
    };

    const resolver = new MockResolver(testEval.expectedCall);
    const registry = new LocalToolRegistry(sampleTools, resolver);
    const result = await backend.executeLocalEvals(testEval, registry);
    assert.deepStrictEqual(result, { toolCalls: [], text: "Hello", llmSteps: 1 });
  });

  it("reports one LLM step and the token counts Ollama returns, without inventing missing ones", async () => {
    const backend = new OllamaBackend("http://127.0.0.1:11434", "qwen2.5:14b", "System prompt");
    const respondWith = (counts: Record<string, number>) => {
      (backend as any).ollama = {
        chat: async () => ({ message: { content: "Hello" }, ...counts }),
      };
    };
    const testEval: Eval = {
      name: "Ollama usage test",
      messages: [{ role: "user", type: "message", content: "Hi" }],
      expectedCall: null,
    };
    const registry = new LocalToolRegistry(sampleTools, new MockResolver(testEval.expectedCall));

    respondWith({ prompt_eval_count: 210, eval_count: 40 });
    const full = await backend.executeLocalEvals(testEval, registry);
    assert.strictEqual(full.llmSteps, 1);
    assert.deepStrictEqual(full.tokenUsage, {
      inputTokens: 210,
      outputTokens: 40,
      totalTokens: 250,
    });

    // Ollama can leave the prompt count out. The total is then unknown, not `eval_count`.
    respondWith({ eval_count: 40 });
    const partial = await backend.executeLocalEvals(testEval, registry);
    assert.deepStrictEqual(partial.tokenUsage, { outputTokens: 40 });

    respondWith({});
    const none = await backend.executeLocalEvals(testEval, registry);
    assert.strictEqual("tokenUsage" in none, false);
  });

  it("returns the error with zero LLM steps when the request fails", async () => {
    const backend = new OllamaBackend("http://127.0.0.1:11434", "qwen2.5:14b", "System prompt");
    const failure = new Error("connect ECONNREFUSED 127.0.0.1:11434");
    (backend as any).ollama = {
      chat: async () => {
        throw failure;
      },
    };
    const testEval: Eval = {
      name: "Failing request",
      messages: [{ role: "user", type: "message", content: "Hi" }],
      expectedCall: null,
    };
    const registry = new LocalToolRegistry(sampleTools, new MockResolver(testEval.expectedCall));

    // The case's only request failed, so no step finished: zero, as the other backends report.
    assert.deepStrictEqual(await backend.executeLocalEvals(testEval, registry), {
      toolCalls: [],
      llmSteps: 0,
      error: failure,
    });
  });
});
