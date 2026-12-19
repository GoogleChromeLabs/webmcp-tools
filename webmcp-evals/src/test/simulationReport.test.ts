/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { describe, it } from "node:test";
import { renderSimulationReport } from "../report/simulationReport.js";
import { buildCaseRunMetrics, summarizeCaseMetrics } from "../evaluator/caseMetrics.js";
import { SimulationResult, SimulationResults } from "../evaluator/simulationEvaluator.js";
import { SimulationConfig } from "../types/config.js";

const config: SimulationConfig = {
  url: "https://shop.test",
  simulationsFile: "simulations.json",
  model: "gemini-3-flash-preview",
  judgeModel: "judge-model",
};

function result(overrides: Partial<SimulationResult> = {}): SimulationResult {
  return {
    simulation: {
      name: "Removes the cap",
      userScenario: "You want the hat out of your basket.",
      maxTurns: 4,
      rubrics: [{ id: "cap-out", criterion: "The cap is gone and the jacket remains." }],
    },
    runIndex: 1,
    outcome: "pass",
    verdict: {
      passed: true,
      rubricResults: [
        {
          id: "cap-out",
          criterion: "The cap is gone and the jacket remains.",
          passed: true,
          reasoning: "The cart came back without the cap.",
          evidence: ['removeFromCart -> {"cart":["Bomber Jacket"]}'],
          evaluator: "llm",
        },
      ],
      turnsUsed: 2,
      durationMs: 800,
      endedBy: "user",
    },
    conversation: {
      turns: [
        {
          index: 1,
          userMessage: "Take the hat out.",
          agentText: "Done.",
          steps: [{ reasoningText: "I should call removeFromCart." }],
          toolCalls: [
            { functionName: "removeFromCart", args: { productId: "p4" }, result: { ok: true } },
          ],
        },
      ],
      closingMessage: "Great, thanks.",
      turnsUsed: 1,
      agentTurnsStarted: 1,
      durationMs: 800,
      endedBy: "user",
    },
    ...overrides,
  } as SimulationResult;
}

function resultsOf(results: SimulationResult[]): SimulationResults {
  return {
    results,
    simulationCount: new Set(results.map((item) => item.simulation.name)).size,
    passCount: results.filter((item) => item.outcome === "pass").length,
    failCount: results.filter((item) => item.outcome === "fail").length,
    errorCount: results.filter((item) => item.outcome === "error").length,
  };
}

describe("renderSimulationReport", () => {
  it("leads with the verdict, the turns used and how the conversation ended", () => {
    const html = renderSimulationReport(config, resultsOf([result()]));

    assert.match(html, /Simulation Results/);
    assert.match(html, /Removes the cap/);
    const cardSummary = html.split('<details class="group/case"')[1].split("</summary>")[0];
    assert.match(cardSummary, /PASS/);
    assert.match(cardSummary, /2 turns/);
    assert.match(cardSummary, /ended by user/);
  });

  it("shows each rubric's verdict, reasoning, and cited evidence without a further collapse", () => {
    const html = renderSimulationReport(config, resultsOf([result()]));

    const [, body = ""] = html.split("Judge rubrics");
    assert.match(body, /The cap is gone and the jacket remains\./);
    assert.match(body, /The cart came back without the cap\./);
    // Nothing between the rubric checklist and its evidence may reopen a
    // <details>: this is the only audit trail a verdict carries (ADR D10).
    const upToEvidence = body.split("Evidence")[0];
    assert.ok(
      !upToEvidence.includes("<details"),
      "evidence must be visible as soon as the run is expanded",
    );
    assert.match(body, /removeFromCart -&gt; \{&quot;cart&quot;/);
  });

  it("shows deterministic DOM evidence with explicit status, expected, and actual values", () => {
    const html = renderSimulationReport(
      config,
      resultsOf([
        result({
          simulation: {
            name: "Checks the final cart",
            userScenario: "Remove the cap.",
            maxTurns: 1,
            rubrics: [],
            assertions: [
              {
                type: "dom",
                selector: "[data-testid='<cart>']",
                expect: { count: 1 },
              },
            ],
          },
          outcome: "fail",
          verdict: undefined,
          assertionResults: [
            {
              assertion: {
                type: "dom",
                selector: "[data-testid='<cart>']",
                expect: { count: 1 },
              },
              outcome: "fail",
              expected: { $gte: 1 },
              actual: "</pre><script>alert(1)</script>",
            },
          ],
        }),
      ]),
    );

    assert.match(html, /Deterministic DOM assertions/);
    assert.match(html, />FAIL</);
    assert.match(html, /\[data-testid=&#039;&lt;cart&gt;&#039;\]/);
    assert.match(html, /Expected/);
    assert.match(html, /&quot;\$gte&quot;: 1/);
    assert.match(html, /Actual/);
    assert.match(html, /&lt;\/pre&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.ok(!html.includes("<script>alert(1)</script>"));
  });

  it("marks authored assertions as not evaluated when a run stops early", () => {
    const html = renderSimulationReport(
      config,
      resultsOf([
        result({
          simulation: {
            name: "Checks the final cart",
            userScenario: "Remove the cap.",
            maxTurns: 1,
            rubrics: [],
            assertions: [{ type: "dom", selector: "[data-testid='cart']", expect: { count: 1 } }],
          },
          outcome: "error",
          verdict: undefined,
          assertionResults: undefined,
          error: "setup failed",
        }),
      ]),
    );

    assert.match(html, /Not evaluated because the run ended before final-state checks/);
    assert.match(html, /\[data-testid=&#039;cart&#039;\]/);
  });

  it("does not claim that a judge model was used for assertion-only simulations", () => {
    const html = renderSimulationReport(
      config,
      resultsOf([
        result({
          simulation: {
            name: "Checks the final cart",
            userScenario: "Remove the cap.",
            maxTurns: 1,
            rubrics: [],
            assertions: [{ type: "dom", selector: "#cart", expect: { exists: true } }],
          },
          verdict: undefined,
          assertionResults: [
            {
              assertion: { type: "dom", selector: "#cart", expect: { exists: true } },
              outcome: "pass",
              expected: true,
              actual: true,
            },
          ],
        }),
      ]),
    );

    const configuration = html.split("Configuration")[1].split("Summary")[0];
    assert.match(configuration, /Judge/);
    assert.match(configuration, /Not used/);
    assert.ok(!configuration.includes("judge-model"));
  });

  it("names a decision model by its endpoint and threshold, and shows each probability", () => {
    const html = renderSimulationReport(
      {
        ...config,
        judgeType: "decision-model",
        judgeEndpoint: "https://judge.test/score",
        judgeThreshold: 0.7,
      },
      resultsOf([
        result({
          verdict: {
            passed: true,
            rubricResults: [
              {
                id: "cap-out",
                criterion: "The cap is gone and the jacket remains.",
                passed: true,
                probability: 0.82,
                threshold: 0.7,
                evaluator: "decision-model",
              },
            ],
            turnsUsed: 2,
            durationMs: 800,
            endedBy: "user",
          },
        }),
      ]),
    );

    const configuration = html.split("Configuration")[1].split("Summary")[0];
    assert.match(configuration, /decision model @ https:\/\/judge\.test\/score \(threshold 0\.7\)/);
    assert.ok(
      !configuration.includes("judge-model"),
      "a decision model has no judge model to name",
    );
    assert.match(html, /p 0\.82 =&ge; 0\.7/);
  });

  it("labels a direct message and reports that no simulated-user model was used", () => {
    const html = renderSimulationReport(
      config,
      resultsOf([
        result({
          simulation: {
            name: "Adds a jacket directly",
            userMessage: "Add the black jacket to my cart.",
            maxTurns: 1,
            rubrics: [],
            assertions: [{ type: "dom", selector: "#cart", expect: { exists: true } }],
          },
          verdict: undefined,
          conversation: {
            turns: [
              {
                index: 1,
                userMessage: "Add the black jacket to my cart.",
                agentText: "Done.",
                steps: [],
                toolCalls: [],
              },
            ],
            turnsUsed: 1,
            agentTurnsStarted: 1,
            durationMs: 100,
            endedBy: "singleTurn",
          },
        }),
      ]),
    );

    const configuration = html.split("Configuration")[1].split("Summary")[0];
    assert.match(configuration, /Simulated user/);
    assert.match(configuration, /Not used/);
    assert.match(html, /Direct user message/);
    assert.match(html, /Add the black jacket to my cart\./);
    assert.ok(!html.includes("The user&#039;s brief"));
  });

  it("labels setup as world state and keeps it out of the agent's tool calls", () => {
    const html = renderSimulationReport(
      config,
      resultsOf([
        result({
          setupCalls: [
            {
              index: 1,
              functionName: "addToCart",
              arguments: { productId: "p4" },
              outcome: "pass",
              result: { ok: true },
            },
          ],
        }),
      ]),
    );

    assert.match(html, /World state before the conversation/);
    assert.match(html, /Not the agent's work/);

    const setupSection = html.split("World state before the conversation")[1].split("Turn 1")[0];
    assert.match(setupSection, /addToCart/);
    const conversationSection = html.split("Turn 1")[1];
    assert.ok(
      !conversationSection.includes("addToCart"),
      "a setup call must never appear among the agent's own calls",
    );
  });

  it("renders the turn-by-turn trajectory through the shared renderer", () => {
    const html = renderSimulationReport(config, resultsOf([result()]));

    assert.match(html, /Turn 1/);
    assert.match(html, /Take the hat out\./);
    assert.match(html, /Simulated user/);
    // "Trajectory" and "Thoughts:" come from report.ts's renderTrajectory.
    assert.match(html, /Trajectory/);
    assert.match(html, /I should call removeFromCart\./);
    assert.match(html, /Great, thanks\./);
  });

  it("opens failing and errored cards, leaving passing ones shut", () => {
    const passing = renderSimulationReport(config, resultsOf([result()]));
    const failing = renderSimulationReport(
      config,
      resultsOf([result({ name: "x", outcome: "fail" } as any)]),
    );
    const errored = renderSimulationReport(
      config,
      resultsOf([result({ outcome: "error", verdict: undefined, error: "setup failed" })]),
    );

    const cardOf = (html: string) => html.split('<details class="group/case"')[1].slice(0, 10);
    assert.ok(!cardOf(passing).includes("open"), "a passing card stays collapsed");
    assert.ok(cardOf(failing).includes("open"), "a failing card opens by default");
    assert.ok(cardOf(errored).includes("open"), "an errored card opens by default");
    assert.match(errored, /border-amber-200/);
    assert.doesNotMatch(errored, /border-rose-200/);
  });

  it("explains an errored run and marks authored rubrics as not evaluated", () => {
    const html = renderSimulationReport(
      config,
      resultsOf([
        result({
          outcome: "error",
          verdict: undefined,
          error: "setup call 1 (addToCart) failed: out of stock",
          conversation: undefined,
        }),
      ]),
    );

    assert.match(html, /Run error/);
    assert.match(html, /out of stock/);
    assert.match(html, /Not evaluated because the run ended before judging/);
    assert.match(html, />NOT EVALUATED</);
    assert.match(html, /The cap is gone and the jacket remains\./);
    assert.match(html, /Nothing was exchanged/);
  });

  it("shows failed DOM assertions alongside not-evaluated rubrics on a hybrid DOM-gate failure", () => {
    const assertion = {
      type: "dom" as const,
      selector: "#size-text",
      expect: { text: "Large" },
    };
    const html = renderSimulationReport(
      config,
      resultsOf([
        result({
          outcome: "fail",
          verdict: undefined,
          simulation: {
            name: "Hybrid pizza check",
            userScenario: "Make a large pizza.",
            maxTurns: 3,
            assertions: [assertion],
            rubrics: [{ id: "share-url", criterion: "A share URL was produced." }],
          },
          assertionResults: [
            {
              assertion,
              outcome: "fail",
              expected: "Large",
              actual: "Medium",
            },
          ],
        }),
      ]),
    );

    assert.match(html, /Deterministic DOM assertions/);
    assert.match(html, /#size-text/);
    assert.match(html, /Not evaluated because the run ended before judging/);
    assert.match(html, />NOT EVALUATED</);
    assert.match(html, /A share URL was produced\./);
  });

  it("renders failing rubrics, positional labels, pass counts, and optional rationale fields", () => {
    const html = renderSimulationReport(
      config,
      resultsOf([
        result({
          outcome: "fail",
          simulation: {
            name: "Mixed rubric verdict",
            userScenario: "Remove the cap.",
            maxTurns: 2,
            rubrics: [
              { id: "cap-out", criterion: "The cap is gone." },
              { criterion: "The jacket remains." },
            ],
          },
          verdict: {
            passed: false,
            rubricResults: [
              {
                id: "cap-out",
                criterion: "The cap is gone.",
                passed: true,
                reasoning: "   ",
                evidence: ["   "],
              },
              {
                criterion: "The jacket remains.",
                passed: false,
                reasoning: "The jacket was removed too.",
                evidence: ["getCart -> []"],
              },
            ],
            turnsUsed: 1,
            durationMs: 250,
            endedBy: "user",
          },
        }),
      ]),
    );

    const [, rubricsSection = ""] = html.split("Judge rubrics");
    assert.match(rubricsSection, /1\/2 passed/);
    assert.match(rubricsSection, />PASS</);
    assert.match(rubricsSection, />FAIL</);
    assert.match(rubricsSection, />#2</);
    assert.match(rubricsSection, /The jacket was removed too\./);
    assert.strictEqual(
      rubricsSection.match(/Reasoning<\/span>/g)?.length,
      1,
      "whitespace-only reasoning should not render an empty Reasoning section",
    );
    assert.strictEqual(
      rubricsSection.match(/Evidence<\/span>/g)?.length,
      1,
      "whitespace-only evidence should not render an empty Evidence section",
    );
  });

  it("groups runs of one simulation under a single card with a pass rate", () => {
    const html = renderSimulationReport(
      config,
      resultsOf([result({ runIndex: 1 }), result({ runIndex: 2, outcome: "fail" })]),
    );

    assert.strictEqual(html.split('<details class="group/case"').length - 1, 1);
    assert.match(html, /1\/2 Passed/);
    assert.match(html, /Run #1\/2/);
    assert.match(html, /Run #2\/2/);
  });

  it("summarizes per-rubric pass rates across multiple judged runs and escapes HTML", () => {
    const multiSimulation = {
      name: "Multi-run rubric rollup",
      userScenario: "Remove the cap.",
      maxTurns: 4,
      rubrics: [
        { id: "<cap-out>", criterion: "The <b>cap</b> is gone." },
        { criterion: "The jacket remains." },
      ],
    };
    const html = renderSimulationReport(
      config,
      resultsOf([
        result({
          simulation: multiSimulation,
          runIndex: 1,
          outcome: "pass",
          verdict: {
            passed: true,
            rubricResults: [
              {
                id: "<cap-out>",
                criterion: "The <b>cap</b> is gone.",
                passed: true,
                reasoning: "Removed.",
                evidence: ["removeFromCart -> ok"],
              },
              {
                criterion: "The jacket remains.",
                passed: true,
                reasoning: "Still there.",
                evidence: ["getCart -> jacket"],
              },
            ],
            turnsUsed: 2,
            durationMs: 400,
            endedBy: "user",
          },
        }),
        result({
          simulation: multiSimulation,
          runIndex: 2,
          outcome: "fail",
          verdict: {
            passed: false,
            rubricResults: [
              {
                id: "<cap-out>",
                criterion: "The <b>cap</b> is gone.",
                passed: false,
                reasoning: "Still in cart.",
                evidence: ["getCart -> cap"],
              },
              {
                criterion: "The jacket remains.",
                passed: true,
                reasoning: "Still there.",
                evidence: ["getCart -> jacket"],
              },
            ],
            turnsUsed: 2,
            durationMs: 450,
            endedBy: "user",
          },
        }),
      ]),
    );

    assert.match(html, /Rubric pass rates across 2 judged runs/);
    assert.match(html, /1\/2 passed/);
    assert.match(html, /2\/2 passed/);
    assert.match(html, /&lt;cap-out&gt;/);
    assert.match(html, /The &lt;b&gt;cap&lt;\/b&gt; is gone\./);
    assert.match(html, />#2</);

    const oneJudgedOfTwoHtml = renderSimulationReport(
      config,
      resultsOf([
        result({
          simulation: multiSimulation,
          runIndex: 1,
          outcome: "error",
          verdict: undefined,
          error: "setup failed",
        }),
        result({
          simulation: multiSimulation,
          runIndex: 2,
          outcome: "pass",
          verdict: {
            passed: true,
            rubricResults: [
              {
                id: "<cap-out>",
                criterion: "The <b>cap</b> is gone.",
                passed: true,
                reasoning: "Removed.",
                evidence: ["  removeFromCart -> ok  "],
              },
            ],
            turnsUsed: 1,
            durationMs: 200,
            endedBy: "user",
          },
        }),
      ]),
    );
    assert.doesNotMatch(oneJudgedOfTwoHtml, /Rubric pass rates across/);
    assert.match(oneJudgedOfTwoHtml, />removeFromCart -&gt; ok<\/li>/);
  });

  it("shows every run's audit trail as soon as a multi-run card is expanded", () => {
    const html = renderSimulationReport(
      config,
      resultsOf([result({ runIndex: 1 }), result({ runIndex: 2 })]),
    );

    const runDisclosures = html.match(/<details class="group\/run"[^>]*>/g) || [];
    assert.strictEqual(runDisclosures.length, 2);
    assert.ok(
      runDisclosures.every((details) => details.includes("open")),
      "expanding the simulation card must reveal every run without another click",
    );
  });

  it("names all three model roles, since a reader cannot infer who graded", () => {
    const html = renderSimulationReport(config, resultsOf([result()]));

    assert.match(html, />Agent</);
    assert.match(html, /Simulated user/);
    assert.match(html, /judge-model/);
  });

  it("escapes authored text rather than letting it into the markup", () => {
    const html = renderSimulationReport(
      config,
      resultsOf([
        result({
          simulation: {
            name: "<script>alert(1)</script>",
            userScenario: "x",
            maxTurns: 1,
            rubrics: [{ id: "<img onerror=1>", criterion: "<b>y</b>" }],
          },
          verdict: {
            passed: true,
            rubricResults: [
              {
                id: "<img onerror=1>",
                criterion: "<b>y</b>",
                passed: true,
                reasoning: "<svg onload=1>",
                evidence: ["<script>alert(2)</script>"],
              },
            ],
            turnsUsed: 1,
            durationMs: 100,
            endedBy: "user",
          },
        }),
      ]),
    );

    assert.ok(!html.includes("<script>alert(1)</script>"));
    assert.ok(!html.includes("<script>alert(2)</script>"));
    assert.ok(!html.includes("<img onerror=1>"));
    assert.ok(!html.includes("<svg onload=1>"));
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(html, /&lt;img onerror=1&gt;/);
    assert.match(html, /&lt;b&gt;y&lt;\/b&gt;/);
    assert.match(html, /&lt;svg onload=1&gt;/);
    assert.match(html, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
  });

  it("renders case metrics per run and in the summary, in the words every report uses", () => {
    const withoutMetrics = renderSimulationReport(config, resultsOf([result()]));
    assert.doesNotMatch(withoutMetrics, /Case metrics|Case \/ tool metrics|LLM steps/);

    const r1 = result({
      runIndex: 1,
      metrics: buildCaseRunMetrics({
        durationMs: 1200,
        llm: {
          llmSteps: 3,
          tokenUsage: { inputTokens: 300, outputTokens: 80, totalTokens: 380 },
        },
        toolAttempts: [
          {
            invocationId: "inv-1",
            functionName: "removeFromCart",
            arguments: { productId: "p9" },
            outcome: "completed",
            durationMs: 15,
            reportedFailure: "tool reported failure: Unknown item",
          },
          {
            invocationId: "inv-2",
            functionName: "removeFromCart",
            arguments: { productId: "p4" },
            outcome: "completed",
            durationMs: 25,
          },
        ],
      }),
    });
    const r2 = result({
      runIndex: 2,
      outcome: "fail",
      metrics: buildCaseRunMetrics({
        durationMs: 800,
        llm: { llmSteps: 1 },
        toolAttempts: [
          {
            invocationId: "inv-1",
            functionName: "checkout",
            arguments: {},
            outcome: "pending",
            pendingReason: "no-response",
          },
        ],
      }),
    });
    const results = [r1, r2];
    const withMetrics = renderSimulationReport(config, {
      ...resultsOf(results),
      caseMetricsSummary: summarizeCaseMetrics(results, { recovery: true }),
    });

    // Per run.
    assert.match(
      withMetrics,
      /duration: 1200 ms · tool calls: 2 \(succeeded 1, reported a failure 1, errors 0\) · LLM steps: 3 · tokens: 380 \(in 300 \/ out 80\)/,
    );
    assert.match(
      withMetrics,
      /inv-1<\/span> removeFromCart: completed \(15 ms\) — tool reported failure: Unknown item/,
    );
    assert.match(
      withMetrics,
      /duration: 800 ms · tool calls: 1 \(succeeded 0, errors 0, pending 1\) · LLM steps: 1</,
    );
    assert.match(
      withMetrics,
      /inv-1<\/span> checkout: pending — no response before the case run ended/,
    );

    // Across runs.
    assert.match(withMetrics, /<h3[^>]*>Case \/ tool metrics<\/h3>/);
    assert.match(withMetrics, /case runs: 2</);
    assert.match(withMetrics, /case duration: total 2000 ms, average 1000 ms \(2\/2 case runs\)/);
    assert.match(withMetrics, /tool success rate: 50\.0% \(1 of 2 calls that finished\)/);
    assert.match(withMetrics, /tool calls without a response: 1 /);
    assert.match(
      withMetrics,
      /recovery: 1\/1 case runs with a failed tool call still passed \(100\.0%\)/,
    );
    assert.match(withMetrics, /LLM steps: total 4, average 2\.0 \(2\/2 case runs\)/);
    assert.match(
      withMetrics,
      /tokens: total 380 \(in 300 \/ out 80\), average 380 \(1\/2 case runs\)/,
    );
    assert.match(withMetrics, />Tool metrics<\/h4>/);
  });

  it("says that an extension's LLM steps and tokens cannot be observed", () => {
    const run = result({
      metrics: buildCaseRunMetrics({ durationMs: 500, toolAttempts: [] }),
    });
    const html = renderSimulationReport(config, {
      ...resultsOf([run]),
      extension: { id: "a".repeat(32), name: "WebMCP Extension" },
      caseMetricsSummary: summarizeCaseMetrics([run], { recovery: true }),
    });
    assert.match(html, /The extension uses its own model/);
    assert.match(html, /tool calls: 0 \(succeeded 0, errors 0\)/);
    assert.match(html, /tool success rate: unavailable \(no call finished\)/);
    assert.match(html, /no tool calls recorded/);
    assert.doesNotMatch(html, /recovery:/);
  });

  it("renders schema projection diagnostics in simulation summary when turns stripped unions", () => {
    const run = result({
      conversation: {
        turns: [
          {
            index: 1,
            userMessage: "Search flights",
            agentText: "Done",
            toolCalls: [],
            steps: [
              {
                availableTools: [
                  {
                    functionName: "search_flights",
                    description: "Search flights",
                    parameters: {},
                    schemaProjection: {
                      strippedOneOfPaths: ["properties.cabin"],
                      strippedAnyOfPaths: [],
                    },
                  },
                ],
              },
            ],
          },
        ],
        turnsUsed: 1,
        agentTurnsStarted: 1,
        endedBy: "user",
        durationMs: 100,
      },
    });
    const html = renderSimulationReport(config, resultsOf([run]));
    assert.match(html, /Schema projection diagnostics/);
    assert.match(html, /search_flights: stripped oneOf@properties\.cabin/);
    assert.match(html, /Projection: stripped oneOf@properties\.cabin/);
  });
});
