/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { promisify } from "node:util";
import { analyzeEvalReport } from "../analyzer/index.js";
import { VercelBackend } from "../backends/vercel.js";
import { MockResolver } from "../evaluator/mockResolver.js";
import {
  getModel,
  getOpenAIResponsesProviderOptions,
  isOpenAIResponsesModel,
  parseOpenAIApi,
  resolveOpenAIApi,
} from "../evaluator/models.js";
import { LocalToolRegistry, type ToolRegistry } from "../evaluator/toolRegistry.js";
import { resolveSimulationModels } from "../evaluator/simulationEvaluator.js";
import { runAgentTurn } from "../simulate/agentTurn.js";
import { judgeSimulation } from "../simulate/judge.js";
import { simulateUserTurn } from "../simulate/userSimulator.js";
import type { Eval } from "../types/evals.js";
import type { Tool } from "../types/tools.js";

interface RecordedRequest {
  method?: string;
  path: string;
  body: Record<string, unknown>;
}

const chatPayload = {
  id: "chatcmpl-test",
  object: "chat.completion",
  created: 1750000000,
  model: "gpt-4.1",
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "hello from chat" },
      finish_reason: "stop",
    },
  ],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
};

function responsesTextPayload(id: string, text: string) {
  return {
    id,
    object: "response",
    created_at: 1750000000,
    model: "gpt-5",
    status: "completed",
    output: [
      {
        type: "message",
        id: `msg_${id}`,
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    ],
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
  };
}

function responsesToolCallPayload() {
  return {
    ...responsesTextPayload("resp_turn1", ""),
    output: [
      {
        type: "reasoning",
        id: "rs_1",
        summary: [],
        encrypted_content: "encrypted-reasoning-blob",
      },
      {
        type: "function_call",
        id: "fc_1",
        call_id: "call_1",
        name: "get_order",
        arguments: JSON.stringify({ id: "o1" }),
      },
    ],
  };
}

function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let raw = "";
    request.on("data", (chunk) => {
      raw += chunk;
    });
    request.on("end", () => {
      resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
    });
  });
}

const orderTools: Tool[] = [
  {
    functionName: "get_order",
    description: "Read the order.",
    parameters: {
      type: "object",
      properties: { id: { type: "string" }, note: { type: "string" } },
      required: ["id"],
    },
  },
];

const orderEval: Eval = {
  name: "Order lookup",
  messages: [{ role: "user", type: "message", content: "Show me the total." }],
  expectedCall: [{ functionName: "get_order", mockOutput: { total: "$10.00" } }],
};

function createOrderRegistry(): ToolRegistry {
  return new LocalToolRegistry(orderTools, new MockResolver(orderEval.expectedCall));
}

describe("OpenAI API transport selection", () => {
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "WEBMCP_EVALS_OPENAI_API"];
  let server: Server | undefined;
  let baseURL = "";
  let requests: RecordedRequest[] = [];
  let responsesQueue: unknown[] = [];

  beforeEach(async () => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
    }
    requests = [];
    responsesQueue = [];
    server = createServer(async (request, response) => {
      const body = await readJsonBody(request);
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      requests.push({ method: request.method, path, body });
      const payload =
        path === "/v1/responses"
          ? (responsesQueue.shift() ?? responsesTextPayload("resp_fallback", "done"))
          : chatPayload;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(payload));
    });
    await new Promise<void>((resolve) => {
      server!.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    baseURL = `http://127.0.0.1:${address.port}/v1`;
    process.env.OPENAI_API_KEY = "mock-key";
    process.env.OPENAI_BASE_URL = baseURL;
    delete process.env.WEBMCP_EVALS_OPENAI_API;
  });

  afterEach(async () => {
    if (server) {
      await promisify(server.close.bind(server))();
      server = undefined;
    }
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  it("defaults to chat-completions when neither option nor env var is set", async () => {
    const backend = new VercelBackend({
      toolSchemaFile: "tools.json",
      evalsFile: "evals.json",
      backend: "vercel",
      model: "openai:gpt-4.1",
      maxSteps: 1,
    });

    const result = await backend.executeLocalEvals(orderEval, createOrderRegistry());

    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.text, "hello from chat");
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0]!.path, "/v1/chat/completions");
    assert.strictEqual("store" in requests[0]!.body, false);
    assert.strictEqual("include" in requests[0]!.body, false);
  });

  it("runs a stateless multi-turn tool loop over /v1/responses when openaiApi is responses", async () => {
    responsesQueue = [
      responsesToolCallPayload(),
      responsesTextPayload("resp_turn2", "The total is $10.00."),
    ];
    const backend = new VercelBackend({
      toolSchemaFile: "tools.json",
      evalsFile: "evals.json",
      backend: "vercel",
      model: "openai:gpt-5",
      openaiApi: "responses",
      maxSteps: 3,
    });

    const result = await backend.executeLocalEvals(orderEval, createOrderRegistry());

    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.text, "The total is $10.00.");
    assert.strictEqual(result.toolCalls.length, 1);
    assert.strictEqual(result.toolCalls[0]!.functionName, "get_order");
    assert.strictEqual(requests.length, 2);

    const [first, second] = requests;
    assert.strictEqual(first!.path, "/v1/responses");
    assert.strictEqual(second!.path, "/v1/responses");
    assert.strictEqual(first!.body.store, false);
    assert.ok(
      Array.isArray(first!.body.include) &&
        first!.body.include.includes("reasoning.encrypted_content"),
    );

    const input = second!.body.input as Array<Record<string, unknown>>;
    assert.ok(
      input.some((item) => item.encrypted_content === "encrypted-reasoning-blob"),
      "follow-up turn should echo encrypted reasoning back to /v1/responses",
    );
    assert.ok(
      input.some((item) => item.type === "function_call_output" && item.call_id === "call_1"),
      "follow-up turn should include the function_call_output",
    );
  });

  it("reads WEBMCP_EVALS_OPENAI_API and lets explicit config override it", async () => {
    process.env.WEBMCP_EVALS_OPENAI_API = "responses";
    responsesQueue = [responsesTextPayload("resp_env", "from env")];

    const fromEnv = new VercelBackend({
      toolSchemaFile: "tools.json",
      evalsFile: "evals.json",
      backend: "vercel",
      model: "openai:gpt-5",
      maxSteps: 1,
    });
    const envResult = await fromEnv.executeLocalEvals(orderEval, createOrderRegistry());
    assert.strictEqual(envResult.text, "from env");
    assert.strictEqual(requests[0]!.path, "/v1/responses");

    const overridden = new VercelBackend({
      toolSchemaFile: "tools.json",
      evalsFile: "evals.json",
      backend: "vercel",
      model: "openai:gpt-5",
      openaiApi: "chat-completions",
      maxSteps: 1,
    });
    const overrideResult = await overridden.executeLocalEvals(orderEval, createOrderRegistry());
    assert.strictEqual(overrideResult.text, "hello from chat");
    assert.strictEqual(requests[1]!.path, "/v1/chat/completions");
  });

  it("rejects unknown OpenAI API transport values", () => {
    assert.throws(() => resolveOpenAIApi("realtime"), /Invalid OpenAI API transport "realtime"/);
    assert.throws(
      () => resolveOpenAIApi(undefined, { WEBMCP_EVALS_OPENAI_API: "invalid" }),
      /Invalid OpenAI API transport "invalid"/,
    );
    assert.throws(() => parseOpenAIApi(""), /Invalid OpenAI API transport ""/);
    assert.strictEqual(
      resolveOpenAIApi(undefined, { WEBMCP_EVALS_OPENAI_API: "  " }),
      "chat-completions",
    );
  });

  it("omits reasoning.encrypted_content for non-reasoning models on /v1/responses", async () => {
    responsesQueue = [responsesTextPayload("resp_gpt41", "hello from gpt-4.1")];
    const backend = new VercelBackend({
      toolSchemaFile: "tools.json",
      evalsFile: "evals.json",
      backend: "vercel",
      model: "openai:gpt-4.1",
      openaiApi: "responses",
      maxSteps: 1,
    });

    const result = await backend.executeLocalEvals(orderEval, createOrderRegistry());

    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.text, "hello from gpt-4.1");
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0]!.path, "/v1/responses");
    assert.strictEqual(requests[0]!.body.store, false);
    assert.strictEqual("include" in requests[0]!.body, false);
  });

  it("only attaches Responses providerOptions to OpenAI Responses models", () => {
    process.env.WEBMCP_EVALS_OPENAI_API = "responses";
    const responsesModel = getModel({ model: "openai:gpt-5" });
    const chatModel = getModel({ model: "openai:gpt-4.1", openaiApi: "chat-completions" });
    const googleModel = getModel({ model: "google:gemini-3-flash-preview" });
    const anthropicModel = getModel({ model: "anthropic:claude-sonnet-4-5" });
    const ollamaModel = getModel({ model: "ollama:qwen2.5:14b" });

    assert.strictEqual(isOpenAIResponsesModel(responsesModel), true);
    assert.deepStrictEqual(getOpenAIResponsesProviderOptions(responsesModel), {
      openai: { store: false },
    });

    for (const nonResponses of [chatModel, googleModel, anthropicModel, ollamaModel]) {
      assert.strictEqual(isOpenAIResponsesModel(nonResponses), false);
      assert.strictEqual(getOpenAIResponsesProviderOptions(nonResponses), undefined);
    }

    const simModels = resolveSimulationModels({
      url: "https://example.test",
      simulationsFile: "simulations.json",
      model: "openai:gpt-5",
      judgeModel: "google:gemini-3-flash-preview",
      openaiApi: "responses",
    });
    assert.strictEqual(isOpenAIResponsesModel(simModels.agent), true);
    assert.strictEqual(isOpenAIResponsesModel(simModels.judge), false);
  });

  it("forwards store: false for judge, userSimulator, and analyzer on /v1/responses", async () => {
    const responsesModel = getModel({ model: "openai:gpt-4.1", openaiApi: "responses" });

    responsesQueue = [
      responsesTextPayload(
        "resp_judge",
        JSON.stringify({
          rubrics: [
            {
              id: "r1",
              reasoning: "Tool returned the total.",
              evidence: ['get_order -> {"$10.00"}'],
              passed: true,
            },
          ],
        }),
      ),
    ];
    const verdict = await judgeSimulation(
      {
        rubrics: [{ id: "r1", criterion: "The order total was fetched." }],
        conversation: {
          turns: [
            {
              index: 1,
              userMessage: "Show me the total.",
              agentText: "It is $10.00.",
              steps: [],
              toolCalls: [{ functionName: "get_order", args: { id: "o1" }, result: "$10.00" }],
            },
          ],
          turnsUsed: 1,
          agentTurnsStarted: 1,
          durationMs: 10,
          endedBy: "singleTurn",
        },
      },
      responsesModel,
    );
    assert.strictEqual(verdict.passed, true);
    assert.strictEqual(requests[0]!.path, "/v1/responses");
    assert.strictEqual(requests[0]!.body.store, false);
    assert.strictEqual("include" in requests[0]!.body, false);

    requests = [];
    responsesQueue = [responsesTextPayload("resp_user", "Can you check my order?")];
    const userTurn = await simulateUserTurn(
      { userScenario: "Check your order total.", transcript: [] },
      responsesModel,
    );
    assert.strictEqual(userTurn.message, "Can you check my order?");
    assert.strictEqual(requests[0]!.path, "/v1/responses");
    assert.strictEqual(requests[0]!.body.store, false);
    assert.strictEqual("include" in requests[0]!.body, false);

    requests = [];
    responsesQueue = [responsesTextPayload("resp_analyze", "# Analysis\nAll passed.")];
    const tempDir = await mkdtemp(join(tmpdir(), "webmcp-openai-analyze-"));
    try {
      const reportPath = join(tempDir, "report.json");
      await writeFile(
        reportPath,
        JSON.stringify({
          config: { model: "openai:gpt-5", evalsFile: "evals.json" },
          summary: { total: 1, passed: 1, failed: 0, errors: 0 },
          results: [],
        }),
      );
      const analysis = await analyzeEvalReport(reportPath, {
        toolSchemaFile: "",
        evalsFile: "",
        backend: "vercel",
        model: "openai:gpt-5",
        openaiApi: "responses",
      });
      assert.strictEqual(analysis, "# Analysis\nAll passed.");
      assert.strictEqual(requests[0]!.path, "/v1/responses");
      assert.strictEqual(requests[0]!.body.store, false);
      assert.ok(
        Array.isArray(requests[0]!.body.include) &&
          requests[0]!.body.include.includes("reasoning.encrypted_content"),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("forwards Responses providerOptions in executeInBrowserEval and runAgentTurn", async () => {
    responsesQueue = [
      responsesToolCallPayload(),
      responsesTextPayload("resp_browser_done", "Browser total $10.00."),
    ];
    const backend = new VercelBackend({
      url: "https://example.test",
      evalsFile: "evals.json",
      backend: "vercel",
      model: "openai:gpt-5",
      openaiApi: "responses",
      maxSteps: 3,
    });
    const browserResult = await backend.executeInBrowserEval(orderEval, createOrderRegistry());
    assert.strictEqual(browserResult.error, undefined);
    assert.strictEqual(browserResult.text, "Browser total $10.00.");
    assert.strictEqual(requests.length, 2);
    assert.strictEqual(requests[0]!.path, "/v1/responses");
    assert.strictEqual(requests[0]!.body.store, false);

    requests = [];
    responsesQueue = [
      responsesToolCallPayload(),
      responsesTextPayload("resp_sim_done", "Simulated total $10.00."),
    ];
    const simModel = getModel({ model: "openai:gpt-5", openaiApi: "responses" });
    const turnResult = await runAgentTurn({
      messages: [{ role: "user", content: "Show me the total." }],
      registry: createOrderRegistry(),
      model: simModel,
      maxSteps: 3,
    });
    assert.strictEqual(turnResult.error, undefined);
    assert.strictEqual(turnResult.text, "Simulated total $10.00.");
    assert.strictEqual(requests.length, 2);
    assert.strictEqual(requests[0]!.path, "/v1/responses");
    assert.strictEqual(requests[0]!.body.store, false);
    assert.ok(
      Array.isArray(requests[0]!.body.include) &&
        requests[0]!.body.include.includes("reasoning.encrypted_content"),
    );
  });
});
