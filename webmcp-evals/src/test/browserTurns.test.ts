/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { EventEmitter } from "node:events";
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ModelMessage } from "ai";
import { executeInBrowserEvals } from "../evaluator/browserEvaluator.js";
import { executeExtensionBrowserEvals } from "../evaluator/extensionBrowserEvaluator.js";
import { validateEvals } from "../evaluator/evalsLoader.js";
import { mapJsonSchemaToAiToolsWithDiagnostics } from "../evaluator/mappers.js";
import { type Browser, BrowserToolRegistry, launchBrowser } from "../evaluator/browser.js";
import { renderWebmcpReport } from "../report/report.js";
import type { AgentTurnRequest, AgentTurnResult } from "../simulate/agentTurn.js";
import type { Eval } from "../types/evals.js";
import type { WebmcpConfig } from "../types/config.js";
import { generateConsoleSummaryTable, runWebCommand } from "../commands/index.js";
import { logger } from "../utils/logger.js";

const SWATCH_HTML = `<!DOCTYPE html><html><body data-color="ivory">
<script>
  let pending = null;
  let color = "ivory";
  const paint = () => { document.body.dataset.color = color; document.body.textContent = color; };
  paint();
  if (document.modelContext) {
    document.modelContext.registerTool({
      name: "prepare",
      description: "Stage a color",
      inputSchema: {
        type: "object",
        properties: { color: { type: "string" } },
        required: ["color"]
      },
      execute: ({ color: next }) => { pending = next; return { pending: next }; }
    });
    document.modelContext.registerTool({
      name: "apply",
      description: "Apply the staged color",
      inputSchema: { type: "object", properties: {} },
      execute: () => {
        if (pending) { color = pending; pending = null; paint(); }
        return { color };
      }
    });
  }
</script></body></html>`;

async function withSwatchServer(
  t: { after: (fn: () => void) => void },
  run: (url: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(SWATCH_HTML);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  await run(`http://127.0.0.1:${port}/`);
}

function scriptedTurnRunner(
  scripts: Array<
    Array<{ functionName: string; args?: Record<string, unknown> } | "error" | "text">
  >,
): (request: AgentTurnRequest) => Promise<AgentTurnResult> {
  let turn = 0;
  return async (request) => {
    const script = scripts[turn++] ?? ["text"];
    if (script[0] === "error") {
      return {
        text: "",
        steps: [],
        toolCalls: [],
        responseMessages: [],
        termination: "error",
        error: new Error("provider failure on turn"),
      };
    }

    const toolCalls = [];
    const responseMessages: ModelMessage[] = [];
    for (const step of script) {
      if (step === "text") continue;
      if (step === "error") continue;
      const result = await request.registry.executeTool(step.functionName, step.args ?? {});
      const toolCallId = `call-${turn}-${toolCalls.length}`;
      toolCalls.push({
        functionName: step.functionName,
        args: step.args ?? {},
        result,
      });
      responseMessages.push({
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId,
            toolName: step.functionName,
            input: step.args ?? {},
          },
        ],
      } as ModelMessage);
      responseMessages.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId,
            toolName: step.functionName,
            output: { type: "json", value: result },
          },
        ],
      } as ModelMessage);
    }
    responseMessages.push({ role: "assistant", content: "Done." });
    // Prior live user message is already in request.messages; only append generated traffic.
    assert.ok(
      request.messages.some((m) => m.role === "user"),
      "each turn must receive the live user message in history",
    );
    return {
      text: "Done.",
      steps: [{ text: "Done.", toolCalls: [], toolResults: [] }],
      toolCalls,
      responseMessages,
      llmSteps: 1,
      termination: "completed",
    };
  };
}

function baseConfig(url: string): WebmcpConfig {
  return {
    url,
    evalsFile: "fixture",
    model: "test-provider",
    runs: 1,
    chromeChannel: "chrome",
  };
}

function forbidLegacyBrowserCase() {
  return async () => {
    throw new Error("legacy path should not run for turns cases");
  };
}

describe("browser turns (#197)", () => {
  it("passes on-time prepare/apply per turn and keeps history across turns", async (t) => {
    await withSwatchServer(t, async (url) => {
      let browser;
      try {
        browser = await launchBrowser("chrome");
      } catch {
        t.skip("Could not launch browser");
        return;
      }
      t.after(() => browser.close());

      const seenHistories: number[] = [];
      const test: Eval = {
        name: "on-time",
        messages: [],
        expectedCall: null,
        turns: [
          {
            message: "Prepare ivory",
            expectedCall: [{ functionName: "prepare", arguments: { color: "ivory" } }],
          },
          {
            message: "Make it blue and apply",
            expectedCall: [
              { functionName: "prepare", arguments: { color: "blue" } },
              { functionName: "apply", arguments: {} },
            ],
          },
        ],
      };

      const runner = scriptedTurnRunner([
        [{ functionName: "prepare", args: { color: "ivory" } }],
        [
          { functionName: "prepare", args: { color: "blue" } },
          { functionName: "apply", args: {} },
        ],
      ]);
      const results = await executeInBrowserEvals([test], baseConfig(url), undefined, {
        launchBrowser: async () => browser,
        runBrowserCase: forbidLegacyBrowserCase(),
        runAgentTurn: async (request) => {
          seenHistories.push(request.messages.length);
          return runner(request);
        },
      });

      assert.strictEqual(results.failCount, 0);
      assert.strictEqual(results.errorCount, 0);
      assert.strictEqual(results.passCount, 3);
      assert.deepStrictEqual(
        results.results.map((r) => r.turnIndex),
        [1, 2, 2],
      );
      assert.ok(results.results.every((r) => r.turnStatus === "executed"));
      // Turn 2 must see turn 1's user message plus generated traffic.
      assert.ok(seenHistories[1]! > seenHistories[0]!);
    });
  });

  it("fails early apply on turn 1 and marks turn 2 unexecuted", async (t) => {
    await withSwatchServer(t, async (url) => {
      let browser;
      try {
        browser = await launchBrowser("chrome");
      } catch {
        t.skip("Could not launch browser");
        return;
      }
      t.after(() => browser.close());

      const test: Eval = {
        name: "early",
        messages: [],
        expectedCall: null,
        turns: [
          {
            message: "Only prepare",
            expectedCall: [{ functionName: "prepare", arguments: { color: "ivory" } }],
          },
          {
            message: "Then blue",
            expectedCall: [{ functionName: "prepare", arguments: { color: "blue" } }],
          },
        ],
      };

      let turnsStarted = 0;
      const runner = scriptedTurnRunner([
        [
          { functionName: "prepare", args: { color: "ivory" } },
          { functionName: "apply", args: {} },
        ],
        [{ functionName: "prepare", args: { color: "blue" } }],
      ]);
      const results = await executeInBrowserEvals([test], baseConfig(url), undefined, {
        launchBrowser: async () => browser,
        runBrowserCase: forbidLegacyBrowserCase(),
        runAgentTurn: async (request) => {
          turnsStarted++;
          return runner(request);
        },
      });

      assert.strictEqual(turnsStarted, 1, "must not start turn 2 after turn 1 mismatch");
      assert.ok(results.failCount > 0);
      assert.ok(results.results.some((r) => r.turnIndex === 1 && r.outcome === "fail"));
      assert.ok(
        results.results.some(
          (r) => r.turnIndex === 2 && r.turnStatus === "unexecuted" && r.outcome === "fail",
        ),
      );
    });
  });

  it("fails late missing apply on turn 2", async (t) => {
    await withSwatchServer(t, async (url) => {
      let browser;
      try {
        browser = await launchBrowser("chrome");
      } catch {
        t.skip("Could not launch browser");
        return;
      }
      t.after(() => browser.close());

      const test: Eval = {
        name: "late",
        messages: [],
        expectedCall: null,
        turns: [
          {
            message: "Prepare ivory",
            expectedCall: [{ functionName: "prepare", arguments: { color: "ivory" } }],
          },
          {
            message: "Apply blue",
            expectedCall: [
              { functionName: "prepare", arguments: { color: "blue" } },
              { functionName: "apply", arguments: {} },
            ],
          },
        ],
      };

      const results = await executeInBrowserEvals([test], baseConfig(url), undefined, {
        launchBrowser: async () => browser,
        runBrowserCase: forbidLegacyBrowserCase(),
        runAgentTurn: scriptedTurnRunner([
          [{ functionName: "prepare", args: { color: "ivory" } }],
          [{ functionName: "prepare", args: { color: "blue" } }],
        ]),
      });

      assert.ok(results.results.some((r) => r.turnIndex === 1 && r.outcome === "pass"));
      assert.ok(results.results.some((r) => r.turnIndex === 2 && r.outcome === "fail"));
    });
  });

  it("passes an explicit no-call turn", async (t) => {
    await withSwatchServer(t, async (url) => {
      let browser;
      try {
        browser = await launchBrowser("chrome");
      } catch {
        t.skip("Could not launch browser");
        return;
      }
      t.after(() => browser.close());

      const test: Eval = {
        name: "no-call",
        messages: [],
        expectedCall: null,
        turns: [{ message: "Just say hello", expectedCall: null }],
      };

      const results = await executeInBrowserEvals([test], baseConfig(url), undefined, {
        launchBrowser: async () => browser,
        runBrowserCase: forbidLegacyBrowserCase(),
        runAgentTurn: scriptedTurnRunner([["text"]]),
      });

      assert.strictEqual(results.failCount, 0);
      assert.strictEqual(results.errorCount, 0);
      assert.ok(results.passCount >= 1);
    });
  });

  it("reports model failure as error, not mismatch, and skips later turns", async (t) => {
    await withSwatchServer(t, async (url) => {
      let browser;
      try {
        browser = await launchBrowser("chrome");
      } catch {
        t.skip("Could not launch browser");
        return;
      }
      t.after(() => browser.close());

      const test: Eval = {
        name: "turn-two-error",
        messages: [],
        expectedCall: null,
        turns: [
          {
            message: "Prepare",
            expectedCall: [{ functionName: "prepare", arguments: { color: "ivory" } }],
          },
          { message: "Boom", expectedCall: null },
          {
            message: "Never runs",
            expectedCall: [{ functionName: "apply", arguments: {} }],
          },
        ],
      };

      let turnsStarted = 0;
      const runner = scriptedTurnRunner([
        [{ functionName: "prepare", args: { color: "ivory" } }],
        ["error"],
        [{ functionName: "apply", args: {} }],
      ]);
      const results = await executeInBrowserEvals([test], baseConfig(url), undefined, {
        launchBrowser: async () => browser,
        runBrowserCase: forbidLegacyBrowserCase(),
        runAgentTurn: async (request) => {
          turnsStarted++;
          return runner(request);
        },
      });

      assert.strictEqual(turnsStarted, 2, "must not start turn 3 after turn 2 error");
      assert.strictEqual(results.failCount, 0);
      assert.strictEqual(results.errorCount, 2);
      assert.ok(results.results.some((r) => r.turnIndex === 1 && r.outcome === "pass"));
      assert.ok(
        results.results.some(
          (r) => r.turnIndex === 2 && r.outcome === "error" && r.turnStatus === "executed",
        ),
      );
      assert.ok(
        results.results.some(
          (r) => r.turnIndex === 3 && r.outcome === "error" && r.turnStatus === "unexecuted",
        ),
      );
    });
  });

  it("isolates page state across repeated runs", async (t) => {
    await withSwatchServer(t, async (url) => {
      let browser;
      try {
        browser = await launchBrowser("chrome");
      } catch {
        t.skip("Could not launch browser");
        return;
      }
      t.after(() => browser.close());

      const colorsAtStart: string[] = [];
      const test: Eval = {
        name: "isolation",
        messages: [],
        expectedCall: null,
        turns: [
          {
            message: "Blue now",
            expectedCall: [
              { functionName: "prepare", arguments: { color: "blue" } },
              { functionName: "apply", arguments: {} },
            ],
          },
        ],
      };

      const results = await executeInBrowserEvals(
        [test],
        { ...baseConfig(url), runs: 2 },
        undefined,
        {
          launchBrowser: async () => browser,
          runBrowserCase: forbidLegacyBrowserCase(),
          runAgentTurn: async (request) => {
            const page = (request.registry as any).page;
            const color = await page.evaluate(() => document.body.dataset.color);
            colorsAtStart.push(color);
            return scriptedTurnRunner([
              [
                { functionName: "prepare", args: { color: "blue" } },
                { functionName: "apply", args: {} },
              ],
            ])(request);
          },
        },
      );

      assert.strictEqual(results.testCount, 2);
      assert.deepStrictEqual(colorsAtStart, ["ivory", "ivory"]);
      assert.strictEqual(results.failCount, 0);
    });
  });

  it("propagates per-turn termination for step-limit on turn 1 and turn 2 without fabricating unexecuted metrics", async (t) => {
    await withSwatchServer(t, async (url) => {
      let browser1;
      try {
        browser1 = await launchBrowser("chrome");
      } catch {
        t.skip("Could not launch browser");
        return;
      }
      t.after(() => browser1.close());

      const test: Eval = {
        name: "step-limit-turn-1-fail",
        messages: [],
        expectedCall: null,
        turns: [
          {
            message: "Prepare ivory and apply",
            expectedCall: [
              { functionName: "prepare", arguments: { color: "ivory" } },
              { functionName: "apply", arguments: {} },
            ],
          },
          {
            message: "Now switch to blue",
            expectedCall: [{ functionName: "prepare", arguments: { color: "blue" } }],
          },
        ],
      };

      const turn1CappedFail = await executeInBrowserEvals([test], baseConfig(url), undefined, {
        launchBrowser: async () => browser1,
        runBrowserCase: forbidLegacyBrowserCase(),
        runAgentTurn: async (request) => {
          const result = await request.registry.executeTool("prepare", { color: "ivory" });
          return {
            text: "",
            steps: [
              {
                text: "",
                finishReason: "tool-calls",
                usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
                toolCalls: [{ toolName: "prepare", input: { color: "ivory" } }],
                toolResults: [{ toolName: "prepare", output: result }],
              },
            ],
            toolCalls: [{ functionName: "prepare", args: { color: "ivory" }, result }],
            responseMessages: [],
            llmSteps: 1,
            tokenUsage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
            termination: "step-limit",
          };
        },
      });

      const t1Rows = turn1CappedFail.results.filter((r) => r.turnIndex === 1);
      const t2Rows = turn1CappedFail.results.filter((r) => r.turnIndex === 2);
      assert.ok(t1Rows.every((r) => r.termination === "step-limit"));
      assert.strictEqual(t1Rows[0]?.trajectory?.[0]?.finishReason, "tool-calls");
      assert.ok(t2Rows.every((r) => r.turnStatus === "unexecuted"));
      assert.ok(t2Rows.every((r) => !("termination" in r)));
      assert.strictEqual(t1Rows[0]?.metrics?.callEfficiency, undefined);
      assert.strictEqual(t1Rows[0]?.metrics?.argumentAccuracy, undefined);

      const browser2 = await launchBrowser("chrome");
      t.after(() => browser2.close());
      let callCount = 0;
      const turn2CappedPass = await executeInBrowserEvals(
        [
          {
            name: "step-limit-turn-2-pass",
            messages: [],
            expectedCall: null,
            turns: [
              {
                message: "Prepare ivory",
                expectedCall: [{ functionName: "prepare", arguments: { color: "ivory" } }],
              },
              {
                message: "Apply",
                expectedCall: [{ functionName: "apply", arguments: {} }],
              },
            ],
          },
        ],
        baseConfig(url),
        undefined,
        {
          launchBrowser: async () => browser2,
          runBrowserCase: forbidLegacyBrowserCase(),
          runAgentTurn: async (request) => {
            callCount++;
            if (callCount === 1) {
              const result = await request.registry.executeTool("prepare", { color: "ivory" });
              return {
                text: "Staged.",
                steps: [
                  {
                    text: "Staged.",
                    finishReason: "stop",
                    usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
                  },
                ],
                toolCalls: [{ functionName: "prepare", args: { color: "ivory" }, result }],
                responseMessages: [{ role: "assistant", content: "Staged." }],
                llmSteps: 1,
                tokenUsage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
                termination: "completed",
              };
            }
            const result = await request.registry.executeTool("apply", {});
            return {
              text: "",
              steps: [
                {
                  text: "",
                  finishReason: "tool-calls",
                  usage: { inputTokens: 70, outputTokens: 20, totalTokens: 90 },
                },
              ],
              toolCalls: [{ functionName: "apply", args: {}, result }],
              responseMessages: [],
              llmSteps: 1,
              tokenUsage: { inputTokens: 70, outputTokens: 20, totalTokens: 90 },
              termination: "step-limit",
            };
          },
        },
      );

      assert.strictEqual(turn2CappedPass.failCount, 0);
      assert.strictEqual(turn2CappedPass.errorCount, 0);
      const passT1 = turn2CappedPass.results.find((r) => r.turnIndex === 1);
      const passT2 = turn2CappedPass.results.find((r) => r.turnIndex === 2);
      assert.strictEqual(passT1?.termination, "completed");
      assert.strictEqual(passT2?.termination, "step-limit");
      assert.strictEqual(passT2?.trajectory?.[0]?.finishReason, "tool-calls");
      assert.strictEqual(passT1?.metrics?.callEfficiency, 1);
      assert.strictEqual(passT1?.metrics?.argumentAccuracy, 1);
    });
  });

  it("scores callEfficiency and argumentAccuracy per turn without cross-turn alignment and omits them on error", async (t) => {
    await withSwatchServer(t, async (url) => {
      let browser1;
      try {
        browser1 = await launchBrowser("chrome");
      } catch {
        t.skip("Could not launch browser");
        return;
      }
      t.after(() => browser1.close());

      const executed = await executeInBrowserEvals(
        [
          {
            name: "per-turn-metrics",
            messages: [],
            expectedCall: null,
            turns: [
              {
                message: "Prepare ivory",
                expectedCall: [{ functionName: "prepare", arguments: { color: "ivory" } }],
              },
              {
                message: "Prepare blue",
                expectedCall: [{ functionName: "prepare", arguments: { color: "blue" } }],
              },
            ],
          },
        ],
        baseConfig(url),
        undefined,
        {
          launchBrowser: async () => browser1,
          runBrowserCase: forbidLegacyBrowserCase(),
          runAgentTurn: scriptedTurnRunner([
            [{ functionName: "prepare", args: { color: "ivory" } }],
            [
              { functionName: "prepare", args: { color: "green" } },
              { functionName: "apply", args: {} },
            ],
          ]),
        },
      );

      assert.strictEqual(executed.results[0]?.metrics?.callEfficiency, 0.75);
      assert.strictEqual(executed.results[0]?.metrics?.argumentAccuracy, 0.5);

      const browser2 = await launchBrowser("chrome");
      t.after(() => browser2.close());
      const errored = await executeInBrowserEvals(
        [
          {
            name: "per-turn-error-omits-metrics",
            messages: [],
            expectedCall: null,
            turns: [
              {
                message: "Prepare ivory",
                expectedCall: [{ functionName: "prepare", arguments: { color: "ivory" } }],
              },
              {
                message: "Boom",
                expectedCall: [{ functionName: "apply", arguments: {} }],
              },
            ],
          },
        ],
        baseConfig(url),
        undefined,
        {
          launchBrowser: async () => browser2,
          runBrowserCase: forbidLegacyBrowserCase(),
          runAgentTurn: scriptedTurnRunner([
            [{ functionName: "prepare", args: { color: "ivory" } }],
            ["error"],
          ]),
        },
      );

      const errRow = errored.results.find((r) => r.turnIndex === 2);
      assert.strictEqual(errRow?.outcome, "error");
      assert.strictEqual(errRow?.termination, "error");
      assert.strictEqual(errRow?.metrics?.callEfficiency, undefined);
      assert.strictEqual(errRow?.metrics?.argumentAccuracy, undefined);
    });
  });

  it("CLI load path rejects mixed/malformed turns and sets exit semantics", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "webmcp-turns-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const evalsPath = path.join(dir, "evals.json");
    await writeFile(
      evalsPath,
      JSON.stringify([
        {
          name: "bad-mixed",
          messages: [{ role: "user", type: "message", content: "x" }],
          expectedCall: null,
          turns: [{ message: "y", expectedCall: null }],
        },
      ]),
    );

    // Same validation `runWebCommand` runs before launching Chrome. Stub
    // process.exit so the hard-exit path is observable without killing the runner.
    const exits: number[] = [];
    const errors: string[] = [];
    const originalExit = process.exit;
    const originalError = console.error;
    (process as any).exit = ((code?: number) => {
      exits.push(code ?? 0);
      throw new Error(`process.exit(${code ?? 0})`);
    }) as typeof process.exit;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };
    try {
      await runWebCommand({
        url: "http://127.0.0.1:9/",
        evals: evalsPath,
        runs: 1,
      } as any);
      assert.fail("expected runWebCommand to exit");
    } catch (error) {
      assert.match(String(error), /process\.exit\(1\)/);
    } finally {
      process.exit = originalExit;
      console.error = originalError;
    }
    assert.deepStrictEqual(exits, [1]);
    assert.match(errors.join("\n"), /not both/);

    assert.throws(
      () => validateEvals([{ name: "t", turns: [{ message: "hi", expectedCall: null }] }], "local"),
      /browser command/,
    );
  });
});

interface FakeBrowserOptions {
  withOneOfSchema?: boolean;
  onToolExecute?: (
    name: string,
    args: Record<string, unknown>,
    emitConsoleError: (msg: string) => void,
  ) => void;
}

function createFakeSwatchBrowser(options: FakeBrowserOptions = {}): {
  browser: Browser;
  getPageCount: () => number;
} {
  let pageCount = 0;
  const browser = {
    newPage: async () => {
      pageCount++;
      const emitter = new EventEmitter();
      let pending: string | null = null;
      let color = "ivory";

      const emitConsoleError = (text: string) => {
        emitter.emit("console", {
          type: () => "error",
          text: () => text,
          location: () => ({ url: "https://example.test/app.js", lineNumber: 10, columnNumber: 2 }),
        });
      };

      const prepareSchema = options.withOneOfSchema
        ? {
            type: "object",
            properties: {
              color: { oneOf: [{ type: "string" }, { type: "number" }] },
            },
            required: ["color"],
          }
        : {
            type: "object",
            properties: { color: { type: "string" } },
            required: ["color"],
          };

      const tools = [
        {
          name: "prepare",
          description: "Stage a color",
          inputSchema: prepareSchema,
          execute: async (args: Record<string, unknown>) => {
            options.onToolExecute?.("prepare", args, emitConsoleError);
            pending = String(args.color ?? "");
            return { status: "Completed", output: { pending } };
          },
        },
        {
          name: "apply",
          description: "Apply the staged color",
          inputSchema: { type: "object", properties: {} },
          execute: async (args: Record<string, unknown>) => {
            options.onToolExecute?.("apply", args, emitConsoleError);
            if (pending) {
              color = pending;
              pending = null;
            }
            return { status: "Completed", output: { color } };
          },
        },
      ];

      const page = Object.assign(emitter, {
        goto: async () => undefined,
        close: async () => undefined,
        evaluate: async () => "complete",
        isClosed: () => false,
        webmcp: {
          tools: () => tools,
        },
      });
      return page;
    },
    close: async () => undefined,
  } as unknown as Browser;

  return { browser, getPageCount: () => pageCount };
}

describe("browser turns unit (fake browser, no Chrome required)", () => {
  it("runs multi-turn history, settles tools before each turn, and emits accurate turn/step indices", async (t) => {
    let settleCalls = 0;
    t.mock.method(BrowserToolRegistry.prototype, "waitForToolsToSettle", async () => {
      settleCalls++;
    });

    const { browser, getPageCount } = createFakeSwatchBrowser();
    const seenHistories: number[] = [];
    const test: Eval = {
      name: "hermetic-on-time",
      messages: [],
      expectedCall: null,
      turns: [
        {
          message: "Prepare ivory",
          expectedCall: [{ functionName: "prepare", arguments: { color: "ivory" } }],
        },
        {
          message: "Make it blue and apply",
          expectedCall: [
            { functionName: "prepare", arguments: { color: "blue" } },
            { functionName: "apply", arguments: {} },
          ],
        },
      ],
    };

    const runner = scriptedTurnRunner([
      [{ functionName: "prepare", args: { color: "ivory" } }],
      [
        { functionName: "prepare", args: { color: "blue" } },
        { functionName: "apply", args: {} },
      ],
    ]);

    const results = await executeInBrowserEvals(
      [test],
      { ...baseConfig("https://example.test"), timeoutMs: 4321 },
      undefined,
      {
        launchBrowser: async () => browser,
        runBrowserCase: forbidLegacyBrowserCase(),
        runAgentTurn: async (request) => {
          assert.strictEqual(request.toolTimeoutMs, 4321);
          seenHistories.push(request.messages.length);
          return runner(request);
        },
      },
    );

    assert.strictEqual(getPageCount(), 1, "turns in one run share one page");
    assert.strictEqual(settleCalls, 1, "must wait for tools to settle before turn 2");
    assert.strictEqual(results.passCount, 3);
    assert.strictEqual(results.failCount, 0);
    assert.strictEqual(results.errorCount, 0);
    assert.deepStrictEqual(
      results.results.map((r) => r.turnIndex),
      [1, 2, 2],
    );
    assert.deepStrictEqual(
      results.results.map((r) => r.stepIndex),
      [1, 2, 3],
    );
    assert.ok(results.results.every((r) => r.turnStatus === "executed"));
    assert.ok(seenHistories[1]! > seenHistories[0]!);
  });

  it("flattens nested/optional unexecuted turns, preserves metadata, advances stepIndex, and formats console table", async (t) => {
    t.mock.method(BrowserToolRegistry.prototype, "waitForToolsToSettle", async () => undefined);
    const { browser } = createFakeSwatchBrowser();

    const test: Eval = {
      name: "nested-unexecuted",
      context: { today: "2026-09-30" },
      messages: [],
      expectedCall: null,
      turns: [
        {
          message: "Only prepare",
          expectedCall: [{ functionName: "prepare", arguments: { color: "ivory" } }],
        },
        {
          message: "Nested required + optional",
          expectedCall: [
            {
              unordered: [
                { functionName: "prepare", arguments: { color: "blue" } },
                { functionName: "apply", arguments: {}, optional: true },
              ],
            },
          ],
        },
        {
          message: "No call turn",
          expectedCall: null,
        },
      ],
    };

    let turnsStarted = 0;
    const runner = scriptedTurnRunner([
      [
        { functionName: "prepare", args: { color: "ivory" } },
        { functionName: "apply", args: {} },
      ],
    ]);

    const results = await executeInBrowserEvals(
      [test],
      baseConfig("https://example.test"),
      undefined,
      {
        launchBrowser: async () => browser,
        runBrowserCase: forbidLegacyBrowserCase(),
        runAgentTurn: async (request) => {
          turnsStarted++;
          return runner(request);
        },
      },
    );

    assert.strictEqual(turnsStarted, 1);
    const t2Rows = results.results.filter((r) => r.turnIndex === 2);
    const t3Rows = results.results.filter((r) => r.turnIndex === 3);
    assert.strictEqual(t2Rows.length, 1, "optional child must not emit a synthetic fail row");
    assert.strictEqual(t2Rows[0]?.turnStatus, "unexecuted");
    assert.strictEqual(t2Rows[0]?.outcome, "fail");
    assert.strictEqual(
      (t2Rows[0]?.test.expectedCall?.[0] as { functionName?: string })?.functionName,
      "prepare",
    );
    assert.deepStrictEqual(t2Rows[0]?.test.context, { today: "2026-09-30" });
    assert.strictEqual(t2Rows[0]?.test.turns?.length, 3);

    assert.strictEqual(t3Rows.length, 1);
    assert.strictEqual(t3Rows[0]?.turnStatus, "unexecuted");
    assert.strictEqual(t3Rows[0]?.test.expectedCall, null);
    assert.deepStrictEqual(
      results.results.map((r) => r.stepIndex),
      results.results.map((_, idx) => idx + 1),
      "stepIndex must advance monotonically across executed and unexecuted rows",
    );

    const consoleTable = generateConsoleSummaryTable(results).toString();
    assert.match(consoleTable, /T1 · 1/);
    assert.match(consoleTable, /T2 · 3/);
    assert.match(consoleTable, /prepare/);
  });

  it("marks skipped turns after a Turn 1 error as error (not fail) and preserves root-cause error in HTML", async (t) => {
    t.mock.method(BrowserToolRegistry.prototype, "waitForToolsToSettle", async () => undefined);
    t.mock.method(logger, "warn", () => undefined);
    const { browser } = createFakeSwatchBrowser();

    const test: Eval = {
      name: "turn-1-error-skips-2-and-3",
      messages: [],
      expectedCall: null,
      turns: [
        { message: "Boom on turn 1", expectedCall: [{ functionName: "prepare" }] },
        { message: "Turn 2 skipped", expectedCall: [{ functionName: "apply" }] },
        { message: "Turn 3 skipped", expectedCall: null },
      ],
    };

    let turnsStarted = 0;
    const runner = scriptedTurnRunner([["error"]]);
    const results = await executeInBrowserEvals(
      [test],
      baseConfig("https://example.test"),
      undefined,
      {
        launchBrowser: async () => browser,
        runBrowserCase: forbidLegacyBrowserCase(),
        runAgentTurn: async (request) => {
          turnsStarted++;
          return runner(request);
        },
      },
    );

    assert.strictEqual(turnsStarted, 1);
    assert.strictEqual(results.failCount, 0);
    assert.strictEqual(results.errorCount, 3);
    assert.strictEqual(results.results[0]?.turnStatus, "executed");
    assert.strictEqual(results.results[0]?.outcome, "error");
    assert.strictEqual(results.results[1]?.turnStatus, "unexecuted");
    assert.strictEqual(results.results[1]?.outcome, "error");
    assert.strictEqual(results.results[2]?.turnStatus, "unexecuted");
    assert.strictEqual(results.results[2]?.outcome, "error");
    assert.strictEqual(results.results[0]?.metrics?.callEfficiency, undefined);
    assert.strictEqual(results.results[0]?.metrics?.argumentAccuracy, undefined);

    const html = renderWebmcpReport(baseConfig("https://example.test"), results);
    assert.match(html, /provider failure on turn/);
    assert.match(html, /Turn 2 · Step #2\/3/);
    assert.match(html, /Turn 3 · Step #3\/3/);
    assert.match(html, /UNEXECUTED/);
  });

  it("handles step-limit termination and per-turn metrics without cross-turn alignment", async (t) => {
    t.mock.method(BrowserToolRegistry.prototype, "waitForToolsToSettle", async () => undefined);
    const { browser } = createFakeSwatchBrowser();

    const capTest: Eval = {
      name: "turn-1-step-limit",
      messages: [],
      expectedCall: null,
      turns: [
        {
          message: "Prepare and apply",
          expectedCall: [
            { functionName: "prepare", arguments: { color: "ivory" } },
            { functionName: "apply", arguments: {} },
          ],
        },
        {
          message: "Prepare blue",
          expectedCall: [{ functionName: "prepare", arguments: { color: "blue" } }],
        },
      ],
    };

    const capped = await executeInBrowserEvals(
      [capTest],
      baseConfig("https://example.test"),
      undefined,
      {
        launchBrowser: async () => browser,
        runBrowserCase: forbidLegacyBrowserCase(),
        runAgentTurn: async (request) => {
          const result = await request.registry.executeTool("prepare", { color: "ivory" });
          return {
            text: "",
            steps: [{ text: "", finishReason: "tool-calls" }],
            toolCalls: [{ functionName: "prepare", args: { color: "ivory" }, result }],
            responseMessages: [],
            llmSteps: 1,
            termination: "step-limit",
          };
        },
      },
    );

    const t1Rows = capped.results.filter((r) => r.turnIndex === 1);
    const t2Rows = capped.results.filter((r) => r.turnIndex === 2);
    assert.ok(t1Rows.every((r) => r.termination === "step-limit"));
    assert.ok(t2Rows.every((r) => r.turnStatus === "unexecuted" && !("termination" in r)));
    assert.strictEqual(t1Rows[0]?.metrics?.callEfficiency, undefined);

    const metricTest: Eval = {
      name: "per-turn-metrics-unit",
      messages: [],
      expectedCall: null,
      turns: [
        {
          message: "Prepare ivory",
          expectedCall: [{ functionName: "prepare", arguments: { color: "ivory" } }],
        },
        {
          message: "Prepare blue",
          expectedCall: [{ functionName: "prepare", arguments: { color: "blue" } }],
        },
      ],
    };

    const metricResults = await executeInBrowserEvals(
      [metricTest],
      baseConfig("https://example.test"),
      undefined,
      {
        launchBrowser: async () => browser,
        runBrowserCase: forbidLegacyBrowserCase(),
        runAgentTurn: scriptedTurnRunner([
          [{ functionName: "prepare", args: { color: "ivory" } }],
          [
            { functionName: "prepare", args: { color: "green" } },
            { functionName: "apply", args: {} },
          ],
        ]),
      },
    );

    assert.strictEqual(metricResults.results[0]?.metrics?.callEfficiency, 0.75);
    assert.strictEqual(metricResults.results[0]?.metrics?.argumentAccuracy, 0.5);
  });

  it("slices browserConsoleErrors per turn, aggregates schemaProjections, and renders full multi-turn HTML report", async (t) => {
    t.mock.method(BrowserToolRegistry.prototype, "waitForToolsToSettle", async () => undefined);

    const { browser } = createFakeSwatchBrowser({
      withOneOfSchema: true,
      onToolExecute: (name, _args, emitConsoleError) => {
        if (name === "prepare") emitConsoleError("turn-1 console error");
        if (name === "apply") emitConsoleError("turn-2 console error");
      },
    });

    // Unnamed multi-turn case to verify single-case grouping in summary and details,
    // plus passing expectedCall: null on Turn 3 and XSS escaping in Turn 2.
    const unnamedCase: Eval = {
      messages: [],
      expectedCall: null,
      turns: [
        {
          message: "Prepare ivory",
          expectedCall: [{ functionName: "prepare", arguments: { color: "ivory" } }],
        },
        {
          message: "Apply <script>alert(1)</script>",
          expectedCall: [{ functionName: "apply", arguments: {} }],
        },
        {
          message: "Just confirm",
          expectedCall: null,
        },
      ],
    };

    let turnCall = 0;
    const results = await executeInBrowserEvals(
      [unnamedCase],
      baseConfig("https://example.test"),
      undefined,
      {
        launchBrowser: async () => browser,
        runBrowserCase: forbidLegacyBrowserCase(),
        runAgentTurn: async (request) => {
          turnCall++;
          const { toolsWithProjections: availableTools } = mapJsonSchemaToAiToolsWithDiagnostics(
            request.registry.getCurrentTools(),
            (fnName, args) => request.registry.executeTool(fnName, args),
          );
          if (turnCall === 1) {
            const output = await request.registry.executeTool("prepare", { color: "ivory" });
            return {
              text: "Turn 1 thought",
              steps: [
                {
                  text: "Turn 1 thought",
                  finishReason: "stop",
                  availableTools,
                  toolCalls: [{ toolName: "prepare", input: { color: "ivory" } }],
                },
              ],
              toolCalls: [{ functionName: "prepare", args: { color: "ivory" }, result: output }],
              responseMessages: [{ role: "assistant", content: "Prepared." }],
              llmSteps: 1,
              termination: "completed",
            };
          }
          if (turnCall === 2) {
            const output = await request.registry.executeTool("apply", {});
            return {
              text: "Turn 2 <img src=x onerror=alert(2)>",
              steps: [
                {
                  text: "Turn 2 <img src=x onerror=alert(2)>",
                  finishReason: "stop",
                  availableTools,
                  toolCalls: [{ toolName: "apply", input: {} }],
                },
              ],
              toolCalls: [{ functionName: "apply", args: {}, result: output }],
              responseMessages: [{ role: "assistant", content: "Applied." }],
              llmSteps: 1,
              termination: "completed",
            };
          }
          return {
            text: "All done.",
            steps: [{ text: "All done.", finishReason: "stop", availableTools }],
            toolCalls: [],
            responseMessages: [{ role: "assistant", content: "All done." }],
            llmSteps: 1,
            termination: "completed",
          };
        },
      },
    );

    assert.strictEqual(results.passCount, 3);
    assert.strictEqual(results.failCount, 0);
    assert.strictEqual(results.errorCount, 0);

    // Console errors are sliced per turn, not backfilled from Turn 2 onto Turn 1.
    const t1Row = results.results.find((r) => r.turnIndex === 1);
    const t2Row = results.results.find((r) => r.turnIndex === 2);
    const t3Row = results.results.find((r) => r.turnIndex === 3);
    assert.deepStrictEqual(
      t1Row?.browserConsoleErrors?.map((e) => e.message),
      ["turn-1 console error"],
    );
    assert.deepStrictEqual(
      t2Row?.browserConsoleErrors?.map((e) => e.message),
      ["turn-2 console error"],
    );
    assert.strictEqual(t3Row?.browserConsoleErrors, undefined);

    // Schema projection diagnostics collected across turns.
    assert.ok((results.schemaProjections?.length ?? 0) > 0);
    assert.strictEqual(results.schemaProjections?.[0]?.functionName, "prepare");

    const html = renderWebmcpReport(baseConfig("https://example.test"), results);
    // Unnamed turns case grouped into 1 test case in summary and details.
    assert.match(html, /1 test case<\/strong>/);
    assert.match(html, /Test case #1\/1/);
    // All 3 turns' prompts and trajectories rendered with XSS escaping.
    assert.match(html, /Prepare ivory/);
    assert.match(html, /Apply &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(html, /Just confirm/);
    assert.match(html, /Turn 1 thought/);
    assert.match(html, /Turn 2 &lt;img src=x onerror=alert\(2\)&gt;/);
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
    assert.doesNotMatch(html, /<img src=x onerror=alert\(2\)>/);
    // Both turns' console errors merged into the run section once each.
    assert.match(html, /Browser console errors \(2\)/);
    assert.match(html, /turn-1 console error/);
    assert.match(html, /turn-2 console error/);
    // Passing expectedCall: null turn does NOT show Unexpected tool call.
    assert.doesNotMatch(html, /Unexpected tool call/);
    // Schema projection section rendered.
    assert.match(html, /Schema projection diagnostics/);
  });

  it("does not mark unexecuted steps as green PASS in HTML report", () => {
    const html = renderWebmcpReport(baseConfig("https://example.test"), {
      results: [
        {
          test: {
            name: "unexecuted-html",
            messages: [{ role: "user", type: "message", content: "Turn 2" }],
            expectedCall: null,
            turns: [
              { message: "Turn 1", expectedCall: [{ functionName: "prepare" }] },
              { message: "Turn 2", expectedCall: null },
            ],
          },
          response: null,
          outcome: "fail",
          failureReason: "Turn 2 was not executed because Turn 1 failed.",
          turnIndex: 2,
          turnStatus: "unexecuted",
          runIndex: 1,
          stepIndex: 2,
        },
      ],
      testCount: 1,
      passCount: 0,
      failCount: 1,
      errorCount: 0,
    });

    assert.match(html, /Turn 2 · Step #2\/1/);
    assert.match(html, /Turn not executed/);
    assert.match(html, /UNEXECUTED/);
    assert.doesNotMatch(html, /text-emerald-600[^>]*>\s*PASS\s*</);
  });

  it("rejects turns cases upfront in executeExtensionBrowserEvals before connecting to Chrome", async () => {
    let connectCalled = false;
    const turnsCase: Eval = {
      name: "ext-turns",
      messages: [],
      expectedCall: null,
      turns: [{ message: "Hi", expectedCall: null }],
    };

    await assert.rejects(
      () =>
        executeExtensionBrowserEvals(
          [turnsCase],
          { ...baseConfig("https://example.test"), extension: "WebMCP Agent" },
          undefined,
          {
            connectExtensionController: async () => {
              connectCalled = true;
              throw new Error("should not connect");
            },
          },
        ),
      /not supported with --extension yet/,
    );
    assert.strictEqual(connectCalled, false);
  });
});
