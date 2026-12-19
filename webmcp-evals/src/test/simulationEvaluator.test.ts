/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  executeSimulations,
  resolveSimulationModels,
  SimulationDependencies,
  SimulationRegistry,
  SimulationRunEvent,
} from "../evaluator/simulationEvaluator.js";
import { type Browser, type BrowserPage, BrowserToolRegistry } from "../evaluator/browser.js";
import { ConversationRequest, ConversationResult } from "../simulate/conversation.js";
import { SimulationConfig } from "../types/config.js";
import { LoadedSimulation, type RubricVerdict, SimulationVerdict } from "../types/simulations.js";
import { BrowserConsoleError } from "../types/evals.js";
import { Tool } from "../types/tools.js";

const tool = (functionName: string): Tool => ({
  functionName,
  description: `${functionName} description`,
  parameters: {},
});

class FakePage {
  closed = false;
  navigatedTo = "";
  webmcp: any = { tools: () => [] };

  async goto(url: string): Promise<void> {
    this.navigatedTo = url;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

class FakeBrowserContext {
  closed = false;
  pages: FakePage[] = [];

  async newPage(): Promise<BrowserPage> {
    const page = new FakePage();
    this.pages.push(page);
    return page as unknown as BrowserPage;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const page of this.pages) await page.close();
  }
}

class FakeBrowser {
  closed = false;
  contexts: FakeBrowserContext[] = [];

  get pages(): FakePage[] {
    return this.contexts.flatMap((context) => context.pages);
  }

  async createBrowserContext(): Promise<FakeBrowserContext> {
    const context = new FakeBrowserContext();
    this.contexts.push(context);
    return context;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

class FakeRegistry implements SimulationRegistry {
  executed: Array<{ name: string; args?: Record<string, unknown> }> = [];
  settledCount = 0;
  events: string[] = [];

  constructor(
    private tools: Tool[] = [tool("addToCart"), tool("removeFromCart")],
    private failing: Record<string, string> = {},
    private consoleErrors: BrowserConsoleError[] = [],
  ) {}

  getCurrentTools(): Tool[] {
    return [...this.tools];
  }

  async executeTool(name: string, args?: Record<string, unknown>): Promise<any> {
    this.executed.push({ name, args });
    this.events.push(`execute:${name}`);
    return { ok: true };
  }

  async executeToolChecked(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<{ success: true; result: unknown } | { success: false; error: string }> {
    this.executed.push({ name, args });
    this.events.push(`execute:${name}`);
    if (this.failing[name]) return { success: false, error: this.failing[name] };
    return { success: true, result: { ok: true } };
  }

  async waitForToolsToSettle(): Promise<void> {
    this.settledCount++;
    this.events.push("settle");
  }

  getBrowserConsoleErrors(): BrowserConsoleError[] {
    return [...this.consoleErrors];
  }
}

function simulation(overrides: Partial<LoadedSimulation> = {}): LoadedSimulation {
  return {
    name: "Removes the cap",
    userScenario: "You have two things in your cart and want the hat gone.",
    maxTurns: 4,
    rubrics: [{ criterion: "The cap is out of the cart and the jacket is still in it." }],
    ...overrides,
  } as LoadedSimulation;
}

function config(overrides: Partial<SimulationConfig> = {}): SimulationConfig {
  return {
    url: "https://example.test",
    simulationsFile: "simulations.json",
    model: "test-agent",
    timeoutMs: 100,
    ...overrides,
  };
}

const conversationResult = (overrides: Partial<ConversationResult> = {}): ConversationResult => ({
  turns: [
    {
      index: 1,
      userMessage: "Drop the hat.",
      agentText: "Removed.",
      steps: [],
      toolCalls: [],
    },
  ],
  turnsUsed: 1,
  agentTurnsStarted: 1,
  durationMs: 500,
  endedBy: "user",
  ...overrides,
});

const rubricVerdict = (overrides: Partial<RubricVerdict> = {}): RubricVerdict => ({
  id: "cap-out",
  criterion: "The cap is out of the cart and the jacket is still in it.",
  passed: true,
  reasoning: "The cart came back without the cap.",
  evidence: ["removeFromCart -> ok"],
  evaluator: "llm",
  ...overrides,
});

/**
 * A stub verdict whose deterministic `passed` follows its rubric results, the
 * way the real judge aggregates them, so a stub cannot contradict itself.
 */
const verdict = (overrides: Omit<Partial<SimulationVerdict>, "passed"> = {}): SimulationVerdict => {
  const rubricResults = overrides.rubricResults ?? [rubricVerdict()];
  return {
    turnsUsed: 1,
    durationMs: 500,
    endedBy: "user",
    ...overrides,
    rubricResults,
    passed: rubricResults.every((rubric) => rubric.passed),
  };
};

/**
 * Stubs out both models-in-the-loop stages, so a whole lifecycle runs with no
 * key and no network.
 */
function deps(overrides: SimulationDependencies = {}): SimulationDependencies {
  return {
    models: { agent: "test-agent", user: "test-user", judge: "test-judge" },
    createRegistry: () => new FakeRegistry(),
    runConversation: async () => conversationResult(),
    judge: async () => verdict(),
    ...overrides,
  };
}

describe("executeSimulations", () => {
  it("counts one result per simulation per run, not one per step", async () => {
    const browser = new FakeBrowser();

    const results = await executeSimulations(
      [simulation({ name: "first" }), simulation({ name: "second" })],
      config({ runs: 2 }),
      undefined,
      deps({ launchBrowser: async () => browser as unknown as Browser }),
    );

    assert.strictEqual(results.results.length, 4);
    assert.strictEqual(results.simulationCount, 2);
    assert.strictEqual(results.passCount, 4);
    assert.deepStrictEqual(
      results.results.map((result) => [result.simulation.name, result.runIndex]),
      [
        ["first", 1],
        ["second", 1],
        ["first", 2],
        ["second", 2],
      ],
    );
  });

  it("opens a fresh context per simulation per run and closes everything", async () => {
    const browser = new FakeBrowser();

    await executeSimulations(
      [simulation(), simulation({ name: "other" })],
      config({ runs: 2 }),
      undefined,
      deps({ launchBrowser: async () => browser as unknown as Browser }),
    );

    assert.strictEqual(browser.contexts.length, 4, "storage must not leak between cases or runs");
    assert.ok(browser.contexts.every((context) => context.closed));
    assert.strictEqual(browser.pages.length, 4);
    assert.ok(browser.pages.every((page) => page.closed));
    assert.ok(browser.pages.every((page) => page.navigatedTo === "https://example.test"));
    assert.ok(browser.closed);
  });

  it("closes the context when page creation fails", async () => {
    const browser = new FakeBrowser();
    const context = new FakeBrowserContext();
    context.newPage = async () => {
      throw new Error("page creation failed");
    };
    browser.createBrowserContext = async () => context;

    const results = await executeSimulations(
      [simulation()],
      config(),
      undefined,
      deps({ launchBrowser: async () => browser as unknown as Browser }),
    );

    assert.strictEqual(results.errorCount, 1);
    assert.match(results.results[0].error || "", /page creation failed/);
    assert.ok(context.closed);
    assert.ok(browser.closed);
  });

  it("turns a failing verdict into a fail, not an error", async () => {
    const results = await executeSimulations(
      [simulation()],
      config(),
      undefined,
      deps({
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
        judge: async () => verdict({ rubricResults: [rubricVerdict({ passed: false })] }),
      }),
    );

    assert.strictEqual(results.failCount, 1);
    assert.strictEqual(results.errorCount, 0);
    assert.strictEqual(results.results[0].outcome, "fail");
    assert.strictEqual(results.results[0].verdict?.passed, false);
  });

  it("runs setup before the conversation and hands the calls to the judge", async () => {
    const registry = new FakeRegistry();
    let judged: { setupCalls?: unknown[] } | undefined;

    const results = await executeSimulations(
      [
        simulation({
          setup: [{ functionName: "addToCart", arguments: { productId: "p3" } }],
        }),
      ],
      config(),
      undefined,
      deps({
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
        createRegistry: () => registry,
        runConversation: async () => {
          assert.deepStrictEqual(
            registry.executed.map((call) => call.name),
            ["addToCart"],
            "setup must have run before the agent joined",
          );
          assert.deepStrictEqual(
            registry.events,
            ["execute:addToCart", "settle"],
            "tools must settle after setup and before the conversation starts",
          );
          return conversationResult();
        },
        judge: async (request) => {
          judged = request;
          return verdict();
        },
      }),
    );

    assert.strictEqual(results.passCount, 1);
    assert.strictEqual(judged?.setupCalls?.length, 1);
    assert.strictEqual(results.results[0].setupCalls?.[0].functionName, "addToCart");
  });

  it("errors without paying for a judge call when setup breaks", async () => {
    let judgeCalls = 0;
    const registry = new FakeRegistry(undefined, { addToCart: "out of stock" });

    const results = await executeSimulations(
      [simulation({ setup: [{ functionName: "addToCart", arguments: { productId: "p3" } }] })],
      config(),
      undefined,
      deps({
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
        createRegistry: () => registry,
        judge: async () => {
          judgeCalls++;
          return verdict();
        },
      }),
    );

    assert.strictEqual(results.errorCount, 1);
    assert.strictEqual(judgeCalls, 0);
    assert.strictEqual(registry.settledCount, 0);
    assert.match(results.results[0].error || "", /setup call 1 \(addToCart\) failed: out of stock/);
    assert.strictEqual(results.results[0].setupCalls?.[0].outcome, "error");
  });

  it("errors without a judge call when the page registers no tools", async () => {
    let judgeCalls = 0;

    const results = await executeSimulations(
      [simulation()],
      config(),
      undefined,
      deps({
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
        createRegistry: () => new FakeRegistry([]),
        judge: async () => {
          judgeCalls++;
          return verdict();
        },
      }),
    );

    assert.strictEqual(results.errorCount, 1);
    assert.strictEqual(judgeCalls, 0);
    assert.match(results.results[0].error || "", /0 tools registered/);
  });

  it("errors without a judge call when the conversation breaks off", async () => {
    let judgeCalls = 0;

    const results = await executeSimulations(
      [simulation()],
      config(),
      undefined,
      deps({
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
        runConversation: async () =>
          conversationResult({ endedBy: "error", error: new Error("the model hung up") }),
        judge: async () => {
          judgeCalls++;
          return verdict();
        },
      }),
    );

    assert.strictEqual(results.errorCount, 1);
    assert.strictEqual(judgeCalls, 0);
    assert.match(results.results[0].error || "", /broke off: the model hung up/);
    // The partial transcript survives: it is the only account of what went wrong.
    assert.strictEqual(results.results[0].conversation?.turns.length, 1);
  });

  it("passes an assertion-only simulation without calling the LLM judge", async () => {
    let judgeCalls = 0;

    const results = await executeSimulations(
      [
        simulation({
          rubrics: [],
          assertions: [
            {
              type: "dom",
              selector: "[data-testid='cart']",
              expect: { count: 1 },
            },
          ],
        }),
      ],
      config(),
      undefined,
      deps({
        models: { agent: "test-agent", user: "test-user" },
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
        evaluateDomAssertions: async (_page, assertions) => [
          {
            assertion: assertions[0],
            outcome: "pass",
            expected: 1,
            actual: 1,
          },
        ],
        judge: async () => {
          judgeCalls++;
          return verdict();
        },
      }),
    );

    assert.strictEqual(results.passCount, 1);
    assert.strictEqual(judgeCalls, 0);
    assert.strictEqual(results.results[0].assertionResults?.[0].outcome, "pass");
    assert.strictEqual(results.results[0].conversation?.turns.length, 1);
  });

  it("runs the optional judge only after every DOM assertion passes", async () => {
    let judgeCalls = 0;

    const results = await executeSimulations(
      [
        simulation({
          assertions: [
            {
              type: "dom",
              selector: "[data-testid='cart']",
              expect: { count: 1 },
            },
          ],
        }),
      ],
      config(),
      undefined,
      deps({
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
        evaluateDomAssertions: async (_page, assertions) => [
          {
            assertion: assertions[0],
            outcome: "pass",
            expected: 1,
            actual: 1,
          },
        ],
        judge: async () => {
          judgeCalls++;
          return verdict({
            rubricResults: [
              rubricVerdict({
                passed: false,
                reasoning: "The transcript does not prove checkout.",
              }),
            ],
          });
        },
      }),
    );

    assert.strictEqual(results.failCount, 1);
    assert.strictEqual(judgeCalls, 1);
    assert.strictEqual(results.results[0].assertionResults?.[0].outcome, "pass");
    assert.strictEqual(results.results[0].verdict?.passed, false);
  });

  it("fails deterministically and skips the judge when a DOM assertion does not match", async () => {
    let judgeCalls = 0;

    const results = await executeSimulations(
      [
        simulation({
          assertions: [
            {
              type: "dom",
              selector: "[data-testid='cart']",
              expect: { count: 1 },
            },
          ],
        }),
      ],
      config(),
      undefined,
      deps({
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
        evaluateDomAssertions: async (_page, assertions) => [
          {
            assertion: assertions[0],
            outcome: "fail",
            expected: 1,
            actual: 2,
          },
        ],
        judge: async () => {
          judgeCalls++;
          return verdict();
        },
      }),
    );

    assert.strictEqual(results.failCount, 1);
    assert.strictEqual(judgeCalls, 0);
    assert.strictEqual(results.results[0].assertionResults?.[0].actual, 2);
  });

  it("reports a DOM evaluation error as an error rather than an agent failure", async () => {
    const results = await executeSimulations(
      [
        simulation({
          assertions: [{ type: "dom", selector: "[", expect: { exists: true } }],
        }),
      ],
      config(),
      undefined,
      deps({
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
        evaluateDomAssertions: async (_page, assertions) => [
          {
            assertion: assertions[0],
            outcome: "error",
            expected: true,
            error: "Invalid selector",
          },
        ],
      }),
    );

    assert.strictEqual(results.errorCount, 1);
    assert.match(results.results[0].error || "", /Invalid selector/);
  });

  it("judges a conversation that ran out of turns, which is not itself a failure", async () => {
    const results = await executeSimulations(
      [simulation()],
      config(),
      undefined,
      deps({
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
        runConversation: async () => conversationResult({ endedBy: "maxTurns", turnsUsed: 4 }),
        judge: async () => verdict({ endedBy: "maxTurns", turnsUsed: 4 }),
      }),
    );

    assert.strictEqual(results.passCount, 1);
    assert.strictEqual(results.results[0].outcome, "pass");
    assert.strictEqual(results.results[0].verdict?.endedBy, "maxTurns");
  });

  it("reports a judge that refuses to answer as an error, not a fail", async () => {
    const results = await executeSimulations(
      [simulation()],
      config(),
      undefined,
      deps({
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
        judge: async () => {
          throw new Error("The judge returned a verdict with no evidence.");
        },
      }),
    );

    assert.strictEqual(results.errorCount, 1);
    assert.strictEqual(results.failCount, 0);
    assert.match(results.results[0].error || "", /no evidence/);
  });

  it("keeps setup, conversation, and DOM evidence when the judge throws", async () => {
    const results = await executeSimulations(
      [
        simulation({
          setup: [{ functionName: "addToCart", arguments: { productId: "p3" } }],
          assertions: [
            {
              type: "dom",
              selector: "[data-testid='cart-item']",
              expect: { count: 1 },
            },
          ],
        }),
      ],
      config(),
      undefined,
      deps({
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
        evaluateDomAssertions: async (_page, assertions) => [
          {
            assertion: assertions[0],
            outcome: "pass",
            expected: 1,
            actual: 1,
          },
        ],
        judge: async () => {
          throw new Error("judge service unavailable");
        },
      }),
    );

    const [result] = results.results;
    assert.strictEqual(result.outcome, "error");
    assert.match(result.error || "", /judge service unavailable/);
    assert.strictEqual(result.setupCalls?.length, 1);
    assert.strictEqual(result.conversation?.turns[0].agentText, "Removed.");
    assert.strictEqual(result.assertionResults?.[0].actual, 1);
  });

  it("times out and cancels the judge while keeping the conversation evidence", async () => {
    let judgeSignal: AbortSignal | undefined;

    const results = await executeSimulations(
      [simulation()],
      config({ timeoutMs: 5 }),
      undefined,
      deps({
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
        judge: async (_request, abortSignal) => {
          judgeSignal = abortSignal;
          const signal = abortSignal!;
          return await new Promise<SimulationVerdict>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => reject(signal.reason || new Error("judge aborted")),
              { once: true },
            );
          });
        },
      }),
    );

    const [result] = results.results;
    assert.strictEqual(result.outcome, "error");
    assert.match(result.error || "", /judge timed out after 5 ms/i);
    assert.strictEqual(result.conversation?.turns[0].agentText, "Removed.");
    assert.strictEqual(judgeSignal?.aborted, true);
  });

  it("keeps going through the remaining cases after one errors", async () => {
    let call = 0;

    const results = await executeSimulations(
      [simulation({ name: "broken" }), simulation({ name: "fine" })],
      config(),
      undefined,
      deps({
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
        runConversation: async () => {
          if (call++ === 0) throw new Error("browser went away");
          return conversationResult();
        },
      }),
    );

    assert.deepStrictEqual(
      results.results.map((result) => [result.simulation.name, result.outcome]),
      [
        ["broken", "error"],
        ["fine", "pass"],
      ],
    );
  });

  it("resolves each budget from the case, falling back to the CLI only where it is silent", async () => {
    const requests: ConversationRequest[] = [];
    const record = deps({
      launchBrowser: async () => new FakeBrowser() as unknown as Browser,
      runConversation: async (request) => {
        requests.push(request);
        return conversationResult();
      },
    });

    await executeSimulations(
      [
        simulation({ name: "own budget", maxTurns: 3, maxDurationMs: 1_000 }),
        simulation({ name: "cli budget", maxTurns: 9 }),
      ],
      config({ maxDurationMs: 7_000, maxSteps: 11 }),
      undefined,
      record,
    );

    assert.deepStrictEqual(
      requests.map((request) => [request.maxTurns, request.maxDurationMs]),
      [
        [3, 1_000],
        [9, 7_000],
      ],
    );
    assert.ok(requests.every((request) => request.maxSteps === 11));
  });

  it("passes a direct message to the conversation without a user model", async () => {
    let captured: ConversationRequest | undefined;
    const direct: LoadedSimulation = {
      name: "Add one jacket",
      userMessage: "Add the black jacket to my cart.",
      maxTurns: 1,
      rubrics: [],
      assertions: [{ type: "dom", selector: "#cart", expect: { exists: true } }],
    };

    await executeSimulations([direct], config(), undefined, {
      models: { agent: "test-agent" as any },
      launchBrowser: async () => new FakeBrowser() as unknown as Browser,
      createRegistry: () => new FakeRegistry(),
      runConversation: async (request) => {
        captured = request;
        return conversationResult({ endedBy: "singleTurn" });
      },
      evaluateDomAssertions: async () => [
        {
          assertion: direct.assertions![0],
          outcome: "pass",
          expected: true,
          actual: true,
        },
      ],
    });

    assert.strictEqual(captured?.userMessage, "Add the black jacket to my cart.");
    assert.ok(captured && !("userModel" in captured));
  });

  it("attaches browser console errors to the result", async () => {
    const consoleError: BrowserConsoleError = {
      kind: "console",
      message: "Uncaught TypeError",
      toolCalls: [],
    };

    const results = await executeSimulations(
      [simulation()],
      config(),
      undefined,
      deps({
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
        createRegistry: () => new FakeRegistry(undefined, {}, [consoleError]),
      }),
    );

    assert.deepStrictEqual(results.results[0].browserConsoleErrors, [consoleError]);
  });

  it("reports progress one event per result, matching the spinner's contract", async () => {
    const events: SimulationRunEvent[] = [];

    await executeSimulations(
      [simulation({ name: "a" }), simulation({ name: "b" })],
      config({ runs: 2 }),
      (event) => events.push(event),
      deps({ launchBrowser: async () => new FakeBrowser() as unknown as Browser }),
    );

    const [start, ...progress] = events;
    assert.strictEqual(start.type, "start");
    assert.strictEqual(start.type === "start" && start.total, 4);
    assert.strictEqual(progress.length, 4);
    assert.deepStrictEqual(
      progress.map((event) => event.type === "progress" && event.simulationNumber),
      [1, 2, 3, 4],
    );
  });

  it("refuses an empty simulation file before opening a browser", async () => {
    let launched = false;

    await assert.rejects(
      executeSimulations(
        [],
        config(),
        undefined,
        deps({
          launchBrowser: async () => {
            launched = true;
            return new FakeBrowser() as unknown as Browser;
          },
        }),
      ),
      /at least one simulation/i,
    );
    assert.strictEqual(launched, false);
  });
});

type ToolHandler = (input: unknown) => Promise<unknown>;

const answering =
  (output: unknown): ToolHandler =>
  async () => ({ status: "Completed", output });

/**
 * Gives the page real tool handlers behind a real `BrowserToolRegistry`, so the
 * case metrics hold what the registry itself recorded.
 */
function registryOver(handlers: Record<string, ToolHandler>) {
  return (page: BrowserPage): SimulationRegistry => {
    (page as unknown as FakePage).webmcp = {
      tools: () =>
        Object.entries(handlers).map(([name, execute]) => ({
          name,
          description: `${name} description`,
          inputSchema: { type: "object" },
          execute,
        })),
    };
    return new BrowserToolRegistry(page);
  };
}

describe("executeSimulations case metrics", () => {
  it("measures the whole case and counts the agent's tool calls, not the setup calls", async () => {
    const results = await executeSimulations(
      [simulation({ setup: [{ functionName: "addToCart", arguments: { productId: "p3" } }] })],
      config(),
      undefined,
      deps({
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
        createRegistry: registryOver({
          addToCart: answering({ ok: true }),
          removeFromCart: answering({ ok: true }),
        }),
        runConversation: async (request) => {
          // The agent's call, made the way the built-in agent makes it.
          await request.registry.executeTool("removeFromCart", { productId: "p4" });
          return conversationResult({
            turns: [
              {
                index: 1,
                userMessage: "Drop the hat.",
                agentText: "Which one?",
                steps: [],
                toolCalls: [],
                llmSteps: 1,
                tokenUsage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
              },
              {
                index: 2,
                userMessage: "The cap.",
                agentText: "Removed.",
                steps: [],
                toolCalls: [],
                llmSteps: 2,
                tokenUsage: { inputTokens: 250, outputTokens: 30, totalTokens: 280 },
              },
            ],
            turnsUsed: 2,
            agentTurnsStarted: 2,
          });
        },
        judge: async () => {
          await sleep(60);
          return verdict();
        },
      }),
    );

    const [result] = results.results;
    assert.strictEqual(result.outcome, "pass");
    assert.deepStrictEqual(
      result.setupCalls?.map((call) => call.functionName),
      ["addToCart"],
    );
    const metrics = result.metrics;
    assert.ok(metrics);
    assert.deepStrictEqual(
      metrics.toolAttempts?.map((attempt) => [
        attempt.invocationId,
        attempt.functionName,
        attempt.arguments,
        attempt.outcome,
      ]),
      [["inv-1", "removeFromCart", { productId: "p4" }, "completed"]],
    );
    assert.strictEqual(metrics.attempted, 1);
    // The agent's turns added up. The simulated user and the judge are not included.
    assert.strictEqual(metrics.llmSteps, 3);
    assert.deepStrictEqual(metrics.tokenUsage, {
      inputTokens: 350,
      outputTokens: 40,
      totalTokens: 390,
    });
    // The whole case, judge included: the conversation alone reports its own duration.
    assert.ok(
      typeof metrics.durationMs === "number" && metrics.durationMs >= 50,
      `expected at least the judge's 60 ms, got ${metrics.durationMs} ms`,
    );
    assert.strictEqual(result.conversation?.durationMs, 500);

    const summary = results.caseMetricsSummary;
    assert.ok(summary);
    assert.strictEqual(summary.caseCount, 1);
    assert.strictEqual(summary.totalDurationMs, metrics.durationMs);
    assert.strictEqual(summary.totalLlmSteps, 3);
    assert.strictEqual(summary.tokenUsage?.totalTokens, 390);
    assert.strictEqual(summary.attempted, 1);
    assert.strictEqual(summary.toolSuccessRate, 1);
    assert.deepStrictEqual(
      summary.toolBreakdown?.map((tool) => [tool.functionName, tool.attempted]),
      [["removeFromCart", 1]],
    );
  });

  it("reports a tool call that was still running when the conversation ended as pending", async () => {
    const results = await executeSimulations(
      [simulation()],
      config(),
      undefined,
      deps({
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
        createRegistry: registryOver({ checkout: () => new Promise(() => {}) }),
        runConversation: async (request) => {
          void request.registry.executeTool("checkout", {});
          await new Promise((resolve) => setImmediate(resolve));
          // The budget ran out while the tool had not answered.
          return conversationResult({ endedBy: "timeout" });
        },
      }),
    );

    const metrics = results.results[0].metrics;
    assert.deepStrictEqual(metrics?.toolAttempts, [
      {
        invocationId: "inv-1",
        functionName: "checkout",
        arguments: {},
        outcome: "pending",
        pendingReason: "no-response",
      },
    ]);
    assert.strictEqual(metrics?.pending, 1);
    assert.strictEqual(metrics?.unanswered, 1);
    assert.strictEqual(results.caseMetricsSummary?.unanswered, 1);
    // Nothing finished, so there is no rate.
    assert.strictEqual(results.caseMetricsSummary?.toolSuccessRate, null);
  });

  it("says how many of the cases with a failed tool call still reached their goal", async () => {
    const results = await executeSimulations(
      [
        simulation({ name: "recovers", rubrics: [{ criterion: "pass" }] }),
        simulation({ name: "does not recover", rubrics: [{ criterion: "fail" }] }),
        simulation({
          name: "nothing fails",
          userScenario: "search only",
          rubrics: [{ criterion: "pass" }],
        }),
      ],
      config(),
      undefined,
      deps({
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
        createRegistry: registryOver({
          book: answering({ success: false, message: "Sold out" }),
          search: answering({ ok: true }),
        }),
        runConversation: async (request) => {
          if (request.userScenario !== "search only") {
            await request.registry.executeTool("book", {});
          }
          await request.registry.executeTool("search", {});
          return conversationResult();
        },
        judge: async (request) => {
          const criterion = request.rubrics[0]?.criterion;
          return verdict({
            rubricResults: [
              rubricVerdict({
                id: undefined,
                criterion: criterion ?? "",
                passed: criterion === "pass",
              }),
            ],
          });
        },
      }),
    );

    assert.deepStrictEqual(
      results.results.map((result) => result.outcome),
      ["pass", "fail", "pass"],
    );
    const summary = results.caseMetricsSummary;
    assert.ok(summary);
    assert.strictEqual(summary.attempted, 5);
    assert.strictEqual(summary.completed, 5);
    assert.strictEqual(summary.reportedFailures, 2);
    assert.strictEqual(summary.toolSuccessRate, 0.6);
    assert.strictEqual(summary.casesWithFailedAttempts, 2);
    assert.strictEqual(summary.recoveredCases, 1);
    assert.strictEqual(summary.recoveryRate, 0.5);
    const book = summary.toolBreakdown?.find((tool) => tool.functionName === "book");
    assert.strictEqual(book?.successRate, 0);
    assert.strictEqual(book?.caseCount, 2);
    assert.strictEqual(book?.sampleFailure, "tool reported failure: Sold out");
  });

  it("keeps the metrics of a case that never reached the agent", async () => {
    const brokenContext = new FakeBrowserContext();
    brokenContext.newPage = async () => {
      throw new Error("page creation failed");
    };
    const browser = new FakeBrowser();
    const createContext = browser.createBrowserContext.bind(browser);
    let contexts = 0;
    browser.createBrowserContext = async () => (++contexts === 1 ? brokenContext : createContext());

    const results = await executeSimulations(
      [
        simulation({ name: "page never opens" }),
        simulation({
          name: "setup breaks",
          setup: [{ functionName: "addToCart", arguments: { productId: "p3" } }],
        }),
      ],
      config(),
      undefined,
      deps({
        launchBrowser: async () => browser as unknown as Browser,
        createRegistry: registryOver({
          addToCart: async () => ({ status: "Error", errorText: "out of stock" }),
        }),
      }),
    );

    assert.deepStrictEqual(
      results.results.map((result) => result.outcome),
      ["error", "error"],
    );
    for (const result of results.results) {
      assert.ok(result.metrics, result.simulation.name);
      assert.strictEqual(typeof result.metrics.durationMs, "number");
      // The agent made no calls. The failed setup call is the harness's, not the agent's.
      assert.deepStrictEqual(result.metrics.toolAttempts, []);
      assert.strictEqual(result.metrics.attempted, 0);
      assert.ok(!("llmSteps" in result.metrics));
    }
    assert.strictEqual(results.caseMetricsSummary?.caseCount, 2);
    // A case without a verdict is not part of recovery.
    assert.strictEqual(results.caseMetricsSummary?.casesWithFailedAttempts, 0);
  });

  it("leaves tool attempts out, not zero, when the registry cannot report them", async () => {
    const results = await executeSimulations(
      [simulation()],
      config(),
      undefined,
      deps({ launchBrowser: async () => new FakeBrowser() as unknown as Browser }),
    );

    const metrics = results.results[0].metrics;
    assert.ok(metrics);
    assert.deepStrictEqual(Object.keys(metrics), ["durationMs", "llmSteps"]);
    assert.ok(!("attempted" in metrics));
    assert.deepStrictEqual(results.caseMetricsSummary, {
      caseCount: 1,
      casesWithDuration: 1,
      totalDurationMs: metrics.durationMs,
      casesWithLlmSteps: 1,
      totalLlmSteps: 0,
    });
  });

  it("reports zero LLM steps, not a missing value, when the budget cut off the agent's first step", async () => {
    const results = await executeSimulations(
      [simulation()],
      config(),
      undefined,
      deps({
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
        // The agent was asked, but no step finished, so the conversation kept no turn.
        runConversation: async () =>
          conversationResult({
            turns: [],
            turnsUsed: 0,
            agentTurnsStarted: 1,
            endedBy: "timeout",
          }),
      }),
    );

    const metrics = results.results[0].metrics;
    assert.strictEqual(metrics?.llmSteps, 0);
    // No step finished, so there is no usage to report: absent, not zero.
    assert.ok(metrics && !("tokenUsage" in metrics));
    assert.strictEqual(results.caseMetricsSummary?.casesWithLlmSteps, 1);
    assert.strictEqual(results.caseMetricsSummary?.totalLlmSteps, 0);
    assert.ok(!("tokenUsage" in (results.caseMetricsSummary ?? {})));
  });

  it("leaves LLM steps out when the agent was never asked for a turn", async () => {
    const results = await executeSimulations(
      [simulation()],
      config(),
      undefined,
      deps({
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
        // The simulated user ended the conversation before the agent got a turn.
        runConversation: async () =>
          conversationResult({ turns: [], turnsUsed: 0, agentTurnsStarted: 0 }),
      }),
    );

    const metrics = results.results[0].metrics;
    assert.ok(metrics);
    // The agent did not run, so nothing was measured: absent, not zero.
    assert.ok(!("llmSteps" in metrics));
    assert.ok(!("totalLlmSteps" in (results.caseMetricsSummary ?? {})));
  });
});

describe("decision-model judge", () => {
  const ENDPOINT = "https://judge.test/score";

  /** Answers the judge with one probability per rubric and records each endpoint call. */
  function judgeFetch(probabilities: number[]): { fetch: typeof fetch; calls: string[] } {
    const calls: string[] = [];
    const impl = async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response(
        JSON.stringify({
          results: probabilities.map((probability, index) => ({
            id: `#${index + 1}`,
            probability,
          })),
        }),
        { headers: { "content-type": "application/json" } },
      );
    };
    return { fetch: impl as typeof fetch, calls };
  }

  function decisionConfig(overrides: Partial<SimulationConfig> = {}): SimulationConfig {
    return config({ judgeType: "decision-model", judgeEndpoint: ENDPOINT, ...overrides });
  }

  /** The models a decision-model run needs: the agent and the user, never a judge. */
  function actorModels() {
    return { agent: "test-agent", user: "test-user" } as const;
  }

  it("grades over HTTP and needs no judge model, unlike the generative judge", async () => {
    const judge = judgeFetch([0.9]);

    const results = await executeSimulations([simulation()], decisionConfig(), undefined, {
      models: actorModels(),
      createRegistry: () => new FakeRegistry(),
      runConversation: async () => conversationResult(),
      judgeFetch: judge.fetch,
      launchBrowser: async () => new FakeBrowser() as unknown as Browser,
    });

    const [result] = results.results;
    assert.strictEqual(result.outcome, "pass");
    assert.strictEqual(result.verdict?.rubricResults[0].evaluator, "decision-model");
    assert.strictEqual(result.verdict?.rubricResults[0].probability, 0.9);
    assert.strictEqual(judge.calls.length, 1);
    assert.strictEqual(judge.calls[0], ENDPOINT);
  });

  it("fails a rubric whose probability sits below the configured threshold", async () => {
    const judge = judgeFetch([0.4]);

    const results = await executeSimulations(
      [simulation()],
      decisionConfig({ judgeThreshold: 0.75 }),
      undefined,
      {
        models: actorModels(),
        createRegistry: () => new FakeRegistry(),
        runConversation: async () => conversationResult(),
        judgeFetch: judge.fetch,
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
      },
    );

    const [result] = results.results;
    assert.strictEqual(result.outcome, "fail");
    assert.strictEqual(result.verdict?.rubricResults[0].threshold, 0.75);
  });

  it("times out and aborts the decision-model request like the generative judge", async () => {
    let judgeSignal: AbortSignal | undefined;
    const hangingFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      judgeSignal = init?.signal ?? undefined;
      const signal = judgeSignal!;
      return await new Promise<Response>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => reject(signal.reason || new Error("judge aborted")),
          {
            once: true,
          },
        );
      });
    }) as typeof fetch;

    const results = await executeSimulations(
      [simulation()],
      decisionConfig({ timeoutMs: 5 }),
      undefined,
      {
        models: actorModels(),
        createRegistry: () => new FakeRegistry(),
        runConversation: async () => conversationResult(),
        judgeFetch: hangingFetch,
        launchBrowser: async () => new FakeBrowser() as unknown as Browser,
      },
    );

    const [result] = results.results;
    assert.strictEqual(result.outcome, "error");
    assert.match(result.error || "", /judge timed out after 5 ms/i);
    assert.strictEqual(result.conversation?.turns[0].agentText, "Removed.");
    assert.strictEqual(judgeSignal?.aborted, true);
  });

  it("reports an endpoint failure as an error, not a fail", async () => {
    const failingFetch = (async () => new Response("nope", { status: 500 })) as typeof fetch;

    const results = await executeSimulations([simulation()], decisionConfig(), undefined, {
      models: actorModels(),
      createRegistry: () => new FakeRegistry(),
      runConversation: async () => conversationResult(),
      judgeFetch: failingFetch,
      launchBrowser: async () => new FakeBrowser() as unknown as Browser,
    });

    const [result] = results.results;
    assert.strictEqual(result.outcome, "error");
    assert.match(result.error || "", /HTTP 500: nope/);
  });
});

describe("resolveSimulationModels", () => {
  it("omits the user model when every case supplies a direct message", () => {
    const models = resolveSimulationModels(config({ model: "gemini-3-flash-preview" }), {
      includeJudge: false,
      includeUser: false,
    });

    assert.ok(models.agent);
    assert.ok(!("user" in models));
    assert.ok(!("judge" in models));
  });

  it("omits the judge model when no simulation asks for an LLM verdict", () => {
    const models = resolveSimulationModels(config({ model: "gemini-3-flash-preview" }), {
      includeJudge: false,
    });

    assert.ok(models.agent);
    assert.ok(models.user);
    assert.ok(!("judge" in models));
  });

  it("defaults the user to the agent's model and the judge to the analyzer's", () => {
    const models = resolveSimulationModels(config({ model: "gemini-3-flash-preview" }));

    assert.strictEqual((models.agent as any).modelId, "gemini-3-flash-preview");
    assert.strictEqual((models.user as any).modelId, "gemini-3-flash-preview");
    assert.strictEqual((models.judge as any).modelId, "gemini-3.5-flash");
  });

  it("resolves each of the three independently", () => {
    const models = resolveSimulationModels(
      config({ model: "agent-model", userModel: "user-model", judgeModel: "judge-model" }),
    );

    assert.strictEqual((models.agent as any).modelId, "agent-model");
    assert.strictEqual((models.user as any).modelId, "user-model");
    assert.strictEqual((models.judge as any).modelId, "judge-model");
  });

  it("lets a prefixed model id name its own provider instead of the global one", () => {
    const models = resolveSimulationModels(
      config({ provider: "openai", model: "gpt-5", judgeModel: "google:gemini-3.5-flash" }),
    );

    assert.match((models.agent as any).provider, /openai/);
    assert.match((models.judge as any).provider, /google/);
  });
});
