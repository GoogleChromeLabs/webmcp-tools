/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it } from "node:test";
import * as assert from "node:assert";
import { renderReport, renderWebmcpReport } from "../report/report.js";
import { TestResults, TestResult } from "../types/evals.js";
import { Config, WebmcpConfig } from "../types/config.js";

describe("Report Grouping & Rendering", () => {
  const mockConfig: Config = {
    toolSchemaFile: "tools.json",
    evalsFile: "evals.json",
    model: "gemini-2.5-pro",
  };

  it("groups test results by case name and calculates aggregated pass rates", () => {
    const results: TestResult[] = [
      {
        test: {
          name: "Search Soccer Ball",
          messages: [{ role: "user", type: "message", content: "Find soccer ball" }],
          expectedCall: [{ functionName: "search", arguments: {} }],
        },
        response: { functionName: "search", args: {} },
        outcome: "pass",
      },
      {
        test: {
          name: "Search Soccer Ball",
          messages: [{ role: "user", type: "message", content: "Find soccer ball" }],
          expectedCall: [{ functionName: "search", arguments: {} }],
        },
        response: null,
        outcome: "fail",
      },
      {
        test: {
          name: "Checkout Cart",
          messages: [{ role: "user", type: "message", content: "Pay" }],
          expectedCall: [{ functionName: "checkout", arguments: {} }],
        },
        response: { functionName: "checkout", args: {} },
        outcome: "pass",
      },
    ];

    const testResults: TestResults = {
      results,
      testCount: 3,
      passCount: 2,
      failCount: 1,
      errorCount: 0,
    };

    const html = renderReport(mockConfig, testResults);

    // Should render the Case Names
    assert.match(html, /Search Soccer Ball/);
    assert.match(html, /Checkout Cart/);

    // Should display aggregated pass rates
    assert.match(html, /1\/2 Passed/); // Search Soccer Ball has 1 pass out of 2
    assert.match(html, /1\/1 Passed/); // Checkout Cart has 1 pass out of 1

    // Failing case should render with rose/error styles and should be open by default
    assert.match(html, /border border-rose-200/);
    assert.match(html, /<details class="group\/case" open>/);

    // Passing case should render with emerald styles
    assert.match(html, /border border-emerald-200/);
  });

  it("falls back to the first content message when case name is omitted", () => {
    const results: TestResult[] = [
      {
        test: {
          messages: [{ role: "user", type: "message", content: "Fallback Prompt Text" }],
          expectedCall: [{ functionName: "help", arguments: {} }],
        },
        response: { functionName: "help", args: {} },
        outcome: "pass",
      },
    ];

    const testResults: TestResults = {
      results,
      testCount: 1,
      passCount: 1,
      failCount: 0,
      errorCount: 0,
    };

    const html = renderReport(mockConfig, testResults);
    assert.match(html, /Fallback Prompt Text/);
  });

  it("labels extra executions as unexpected tool calls", () => {
    const results: TestResult[] = [
      {
        test: {
          name: "Hallucinated tool",
          messages: [{ role: "user", type: "message", content: "Summarize the page" }],
          expectedCall: null,
        },
        response: { functionName: "get_page_content", args: {} },
        outcome: "fail",
      },
      {
        test: {
          name: "Missing tool",
          messages: [{ role: "user", type: "message", content: "Search the catalog" }],
          expectedCall: [{ functionName: "search", arguments: {} }],
        },
        response: null,
        outcome: "fail",
      },
    ];

    const html = renderReport(mockConfig, {
      results,
      testCount: 2,
      passCount: 0,
      failCount: 2,
      errorCount: 0,
    });

    assert.match(html, /Unexpected tool call/);
    assert.match(html, /No call expected/);
    assert.match(html, /get_page_content/);
    assert.strictEqual(html.match(/Unexpected tool call/g)?.length, 1);
  });

  it("renders chrome channel in HTML configuration section", () => {
    const testResults: TestResults = {
      results: [],
      testCount: 0,
      passCount: 0,
      failCount: 0,
      errorCount: 0,
    };
    const htmlWithChannel = renderReport(
      { ...mockConfig, chromeChannel: "chrome-dev" },
      testResults,
    );
    assert.match(htmlWithChannel, /Chrome channel/);
    assert.match(htmlWithChannel, /chrome-dev/);

    const htmlDefault = renderReport(mockConfig, testResults);
    assert.match(htmlDefault, /chrome-canary/);
    assert.doesNotMatch(htmlDefault, />Backend</);
  });

  it("renders the extension, browser and confirm policy instead of model", () => {
    const config: WebmcpConfig = {
      url: "http://localhost:5173",
      evalsFile: "evals.json",
      model: "extension:WebMCP Agent",
      extension: "WebMCP Agent",
      userDataDir: "/tmp/chrome-profile",
      confirmPolicy: "always-allow",
    };
    const html = renderWebmcpReport(config, {
      results: [
        {
          test: {
            name: "Multi-turn topping addition",
            messages: [{ role: "user", type: "message", content: "Now add pepperoni" }],
            expectedCall: [{ functionName: "addTopping", arguments: { topping: "pepperoni" } }],
          },
          response: { functionName: "addTopping", args: { topping: "pepperoni" } },
          outcome: "pass",
          runIndex: 1,
          stepIndex: 1,
          setupCalls: [
            {
              index: 1,
              functionName: "setCrust",
              arguments: { crust: "thin" },
              outcome: "pass",
              result: { ok: true },
            },
          ],
        },
      ],
      testCount: 1,
      passCount: 1,
      failCount: 0,
      errorCount: 0,
      extension: { id: "a".repeat(32), name: "WebMCP Agent" },
    });

    assert.match(html, /Agent extension/);
    assert.match(html, /WebMCP Agent \(a{32}\)/);
    assert.match(html, /Persistent profile/);
    assert.match(html, /Confirmation policy/);
    assert.match(html, /always-allow/);
    assert.match(html, /World state before the conversation/);
    assert.doesNotMatch(html, />Backend</);
    assert.doesNotMatch(html, />Model</);
  });

  it("renders browser console errors once per run and escapes page content", () => {
    const browserConsoleErrors = [
      {
        kind: "console" as const,
        message: "Failed to render <script>",
        url: "https://example.test/app.js?next=<unsafe>",
        lineNumber: 12,
        columnNumber: 4,
        toolCalls: [
          {
            functionName: "render_<unsafe>",
            args: { query: "<script>alert(1)</script>" },
          },
        ],
      },
      {
        kind: "pageerror" as const,
        message: "Unhandled state",
        toolCalls: [
          {
            functionName: "submit_order",
            args: { orderId: 123 },
          },
        ],
      },
    ];
    const results: TestResult[] = [
      {
        test: {
          name: "Browser diagnostics",
          messages: [{ role: "user", type: "message", content: "Complete the flow" }],
          expectedCall: [{ functionName: "first", arguments: {} }],
        },
        response: { functionName: "first", args: {} },
        outcome: "pass",
        runIndex: 1,
        stepIndex: 1,
        browserConsoleErrors,
      },
      {
        test: {
          name: "Browser diagnostics",
          messages: [{ role: "user", type: "message", content: "Complete the flow" }],
          expectedCall: [{ functionName: "second", arguments: {} }],
        },
        response: { functionName: "second", args: {} },
        outcome: "pass",
        runIndex: 1,
        stepIndex: 2,
        browserConsoleErrors,
      },
    ];

    const html = renderReport(mockConfig, {
      results,
      testCount: 1,
      passCount: 2,
      failCount: 0,
      errorCount: 0,
    });

    assert.match(html, /2 browser errors/);
    assert.match(html, /Browser console errors \(2\)/);
    assert.match(html, /Failed to render &lt;script&gt;/);
    assert.match(html, /https:\/\/example\.test\/app\.js\?next=&lt;unsafe&gt;:12:4/);
    assert.match(html, /During tool <span[^>]*>render_&lt;unsafe&gt;<\/span>/);
    assert.match(html, /&quot;query&quot;: &quot;&lt;script&gt;alert\(1\)&lt;\/script&gt;&quot;/);
    assert.match(html, /Uncaught exception/);
    assert.strictEqual(html.match(/Failed to render/g)?.length, 1);
  });

  it("renders partial trajectory and step finishReason badges on errored runs", () => {
    const results: TestResult[] = [
      {
        test: {
          name: "Mid-run failure",
          messages: [{ role: "user", type: "message", content: "Look up order" }],
          expectedCall: [{ functionName: "get_order", arguments: {} }],
        },
        response: null,
        outcome: "error",
        error: "provider 429",
        termination: "error",
        trajectory: [
          {
            text: "Checking order",
            finishReason: "tool-calls",
            toolCalls: [{ toolName: "get_order", input: {} }],
          },
        ],
        runIndex: 1,
        stepIndex: 1,
      },
    ];

    const html = renderReport(mockConfig, {
      results,
      testCount: 1,
      passCount: 0,
      failCount: 0,
      errorCount: 1,
    });

    assert.match(html, /provider 429/);
    assert.match(html, /Step 1/);
    assert.match(html, /tool-calls/);
    assert.match(html, /Checking order/);
  });

  it("renders step-limit badge, backfills trajectory from later rows, and escapes finishReason", () => {
    const results: TestResult[] = [
      {
        test: {
          name: "Capped multi-step case",
          messages: [{ role: "user", type: "message", content: "Run flow" }],
          expectedCall: [{ functionName: "step_one", arguments: {} }],
        },
        response: { functionName: "step_one", args: {} },
        outcome: "pass",
        termination: "step-limit",
        runIndex: 1,
        stepIndex: 1,
      },
      {
        test: {
          name: "Capped multi-step case",
          messages: [{ role: "user", type: "message", content: "Run flow" }],
          expectedCall: [{ functionName: "step_two", arguments: {} }],
        },
        response: null,
        outcome: "fail",
        termination: "step-limit",
        trajectory: [
          {
            text: "First step",
            finishReason: "<script>alert(1)</script>",
            toolCalls: [{ toolName: "step_one", input: {} }],
          },
          {
            text: "Second step without reason",
            finishReason: "",
          },
        ],
        runIndex: 1,
        stepIndex: 2,
      },
    ];

    const html = renderReport(mockConfig, {
      results,
      testCount: 1,
      passCount: 1,
      failCount: 1,
      errorCount: 0,
    });

    assert.match(html, /step-limit/);
    assert.match(html, /First step/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
    assert.match(html, /Step 2<\/strong>/);
  });

  it("renders schema projection diagnostics in summary and trajectory with HTML escaping", () => {
    const results: TestResult[] = [
      {
        test: {
          name: "Projection escaping",
          messages: [{ role: "user", type: "message", content: "Run tool" }],
          expectedCall: null,
        },
        response: null,
        outcome: "pass",
        trajectory: [
          {
            availableTools: [
              {
                functionName: "tool: <img src=x onerror=alert(1)>",
                description: "Test tool",
                parameters: {},
                schemaProjection: {
                  strippedOneOfPaths: ["properties.<script>alert(2)</script>"],
                  strippedAnyOfPaths: [],
                },
              },
            ],
          },
        ],
        runIndex: 1,
        stepIndex: 1,
      },
    ];

    const html = renderWebmcpReport(
      {
        url: "https://example.test",
        evalsFile: "evals.json",
        model: "test-model",
      },
      {
        results,
        testCount: 1,
        passCount: 1,
        failCount: 0,
        errorCount: 0,
      },
    );

    assert.match(html, /Schema projection diagnostics/);
    assert.match(
      html,
      /Projection: stripped oneOf@properties\.&lt;script&gt;alert\(2\)&lt;\/script&gt;/,
    );
    assert.match(html, /tool: &lt;img src=x onerror=alert\(1\)&gt;: stripped/);
    assert.doesNotMatch(html, /<img src=x onerror=alert\(1\)>/);
    assert.doesNotMatch(html, /<script>alert\(2\)<\/script>/);
  });
});
