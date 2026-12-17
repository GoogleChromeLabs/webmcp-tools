/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { describe, it } from "node:test";
import type { Backend, BrowserEvalResult } from "../backends/index.js";
import type { Browser } from "../evaluator/browser.js";
import { buildTestResults, executeInBrowserEvals } from "../evaluator/browserEvaluator.js";
import type { WebmcpConfig } from "../types/config.js";
import type { Eval } from "../types/evals.js";
import { logger } from "../utils/logger.js";

const baseConfig: WebmcpConfig = {
  url: "https://example.test",
  evalsFile: "evals.json",
  backend: "vercel",
  model: "gemini-3-flash-preview",
};

function createFakeBrowser(): Browser {
  const fakePage = {
    goto: async () => undefined,
    close: async () => undefined,
    webmcp: {
      tools: () => [
        {
          name: "search",
          description: "Search items",
          inputSchema: { type: "object", properties: { q: { type: "string" } } },
          execute: async () => ({ status: "Completed", output: {} }),
        },
      ],
    },
  };
  return {
    newPage: async () => fakePage,
    close: async () => undefined,
  } as unknown as Browser;
}

function browserBackendReturning(result: BrowserEvalResult): Backend {
  return {
    describe: () => "fake browser backend",
    executeLocalEvals: async () => {
      throw new Error("not used");
    },
    executeInBrowserEval: async () => result,
  };
}

describe("buildTestResults termination propagation", () => {
  it("propagates termination on no-call pass rows and omits it when undefined", () => {
    const noCallEval: Eval = {
      name: "Greeting",
      messages: [{ role: "user", type: "message", content: "Hi" }],
      expectedCall: null,
    };

    const withTermination = buildTestResults(
      noCallEval,
      [],
      { text: "Hello" },
      [],
      1,
      [],
      undefined,
      undefined,
      "completed",
    );
    assert.strictEqual(withTermination.length, 1);
    assert.strictEqual(withTermination[0]?.outcome, "pass");
    assert.strictEqual(withTermination[0]?.termination, "completed");

    const withoutTermination = buildTestResults(noCallEval, [], { text: "Hello" }, [], 1, []);
    assert.strictEqual("termination" in (withoutTermination[0] ?? {}), false);
  });

  it("propagates termination on trajectory step rows and omits it when undefined", () => {
    const toolEval: Eval = {
      name: "Search",
      messages: [{ role: "user", type: "message", content: "Find shoes" }],
      expectedCall: [{ functionName: "search", arguments: { q: "shoes" } }],
    };

    const capped = buildTestResults(
      toolEval,
      [{ functionName: "search", args: { q: "shoes" } }],
      {},
      [{ finishReason: "tool-calls" }],
      1,
      [],
      undefined,
      undefined,
      "step-limit",
    );
    assert.strictEqual(capped.length, 1);
    assert.strictEqual(capped[0]?.outcome, "pass");
    assert.strictEqual(capped[0]?.termination, "step-limit");

    const omitted = buildTestResults(
      toolEval,
      [{ functionName: "search", args: { q: "shoes" } }],
      {},
      [],
      1,
      [],
    );
    assert.strictEqual("termination" in (omitted[0] ?? {}), false);
  });
});

describe("executeInBrowserEvals diagnostics and error preservation", () => {
  it("forwards termination from the backend on completed and step-limit runs", async () => {
    const testCase: Eval = {
      name: "Search",
      messages: [{ role: "user", type: "message", content: "Find shoes" }],
      expectedCall: [{ functionName: "search", arguments: { q: "shoes" } }],
    };

    const results = await executeInBrowserEvals(
      [testCase],
      browserBackendReturning({
        toolCalls: [{ functionName: "search", args: { q: "shoes" } }],
        steps: [{ finishReason: "tool-calls" }],
        llmSteps: 1,
        termination: "step-limit",
      }),
      baseConfig,
      undefined,
      { launchBrowser: async () => createFakeBrowser() },
    );

    assert.strictEqual(results.passCount, 1);
    assert.strictEqual(results.results[0]?.termination, "step-limit");
    assert.strictEqual(results.results[0]?.trajectory?.[0]?.finishReason, "tool-calls");
  });

  it("records error message, error termination, and non-empty partial trajectory on failure", async (t) => {
    t.mock.method(logger, "warn", () => undefined);
    const testCase: Eval = {
      name: "Mid-run failure",
      messages: [{ role: "user", type: "message", content: "Find shoes" }],
      expectedCall: [{ functionName: "search" }],
    };

    const withPartial = await executeInBrowserEvals(
      [testCase],
      browserBackendReturning({
        toolCalls: [],
        steps: [
          {
            text: "Searching",
            finishReason: "tool-calls",
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          },
        ],
        llmSteps: 1,
        tokenUsage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
        termination: "error",
        error: new Error("provider 429"),
      }),
      baseConfig,
      undefined,
      { launchBrowser: async () => createFakeBrowser() },
    );

    const errRow = withPartial.results[0]!;
    assert.strictEqual(errRow.outcome, "error");
    assert.strictEqual(errRow.error, "provider 429");
    assert.strictEqual(errRow.termination, "error");
    assert.strictEqual(errRow.trajectory?.length, 1);
    assert.strictEqual(errRow.trajectory?.[0]?.finishReason, "tool-calls");

    const withoutPartial = await executeInBrowserEvals(
      [testCase],
      browserBackendReturning({
        toolCalls: [],
        steps: [],
        llmSteps: 0,
        termination: "error",
        error: new Error("immediate failure"),
      }),
      baseConfig,
      undefined,
      { launchBrowser: async () => createFakeBrowser() },
    );

    const emptyRow = withoutPartial.results[0]!;
    assert.strictEqual(emptyRow.outcome, "error");
    assert.strictEqual(emptyRow.error, "immediate failure");
    assert.strictEqual(emptyRow.termination, "error");
    assert.strictEqual("trajectory" in emptyRow, false);
  });
});
