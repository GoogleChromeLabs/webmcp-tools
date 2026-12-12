/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { describe, it } from "node:test";
import { mockModelReplying } from "./mockModel.js";
import { buildJudgePrompt, judgeSimulation, serializeTranscript } from "../simulate/judge.js";
import { JUDGE_SYSTEM_PROMPT } from "../simulate/prompts.js";
import { Rubric } from "../types/simulations.js";
import { ConversationResult, ConversationTurn } from "../simulate/conversation.js";
import { ToolCallOutcome } from "../simulate/toolSequence.js";

// One rubric with an authored id and one without, so the tests exercise both
// the "cap-out" label and the positional "#2" fallback.
const RUBRICS: Rubric[] = [
  { id: "cap-out", criterion: "The Baseball Cap is no longer in the cart." },
  { criterion: "The Bomber Jacket is still in the cart." },
];

function turn(overrides: Partial<ConversationTurn> = {}): ConversationTurn {
  return {
    index: 1,
    userMessage: "Take the hat out, please.",
    agentText: "Done, the cap is out of your cart.",
    steps: [],
    toolCalls: [],
    ...overrides,
  };
}

function conversation(overrides: Partial<ConversationResult> = {}): ConversationResult {
  return {
    turns: [turn()],
    turnsUsed: 1,
    agentTurnsStarted: 1,
    durationMs: 4_200,
    endedBy: "user",
    ...overrides,
  };
}

const setupCalls: ToolCallOutcome[] = [
  {
    index: 1,
    functionName: "addToCart",
    arguments: { productId: "p3", quantity: 1 },
    outcome: "pass",
    result: { cart: ["Bomber Jacket"] },
  },
  {
    index: 2,
    functionName: "addToCart",
    arguments: { productId: "p4", quantity: 1 },
    outcome: "pass",
    result: { cart: ["Bomber Jacket", "Baseball Cap"] },
  },
];

type Answer = {
  id: string;
  passed: boolean;
  reasoning: string;
  evidence: string[];
};

/** The well-formed answer the judge would give for `RUBRICS`, one entry each. */
const passingAnswers = (): Answer[] => [
  {
    id: "cap-out",
    passed: true,
    reasoning: "removeFromCart returned a cart without the cap.",
    evidence: ['removeFromCart -> {"cart":["Bomber Jacket"]}'],
  },
  {
    id: "#2",
    passed: true,
    reasoning: "The Bomber Jacket still appears in the returned cart.",
    evidence: ['getCart -> {"cart":["Bomber Jacket"]}'],
  },
];

const verdictText = (answers: Answer[] = passingAnswers()): string =>
  JSON.stringify({ rubrics: answers });

describe("serializeTranscript", () => {
  it("marks setup as world state that predates the assistant", () => {
    const transcript = serializeTranscript({
      rubrics: RUBRICS,
      conversation: conversation(),
      setupCalls,
    });

    const [worldState, exchange] = transcript.split("# Conversation");
    assert.match(worldState, /never be credited to it/i);
    assert.match(worldState, /addToCart/);
    assert.ok(
      !exchange.includes("addToCart"),
      "setup calls must not appear among the assistant's own work",
    );
  });

  it("says plainly when nothing was set up", () => {
    const transcript = serializeTranscript({ rubrics: RUBRICS, conversation: conversation() });

    assert.match(transcript, /Nothing was set up/i);
  });

  it("carries tool results, which are the only evidence there is", () => {
    const transcript = serializeTranscript({
      rubrics: RUBRICS,
      conversation: conversation({
        turns: [
          turn({
            toolCalls: [
              {
                functionName: "removeFromCart",
                args: { productId: "p4" },
                result: { cart: ["Bomber Jacket"] },
              },
            ],
          }),
        ],
      }),
    });

    assert.match(transcript, /removeFromCart\(\{"productId":"p4"\}\)/);
    assert.match(transcript, /result: \{"cart":\["Bomber Jacket"\]\}/);
  });

  it("leaves the agent's reasoning out, since the model under test wrote it", () => {
    const transcript = serializeTranscript({
      rubrics: RUBRICS,
      conversation: conversation({
        turns: [
          turn({
            steps: [
              { reasoningText: "The user probably means the cap, I will just say I did it." },
            ],
          }),
        ],
      }),
    });

    assert.ok(!transcript.includes("I will just say I did it"));
  });

  it("records a truncated conversation as truncated, not as a failure", () => {
    const transcript = serializeTranscript({
      rubrics: RUBRICS,
      conversation: conversation({ endedBy: "maxTurns", turnsUsed: 6 }),
    });

    assert.match(transcript, /turn budget ran out/i);
    assert.match(transcript, /did not reach a natural close/i);
  });

  it("describes a configured single turn as complete rather than truncated", () => {
    const transcript = serializeTranscript({
      rubrics: RUBRICS,
      conversation: conversation({ endedBy: "singleTurn", turnsUsed: 1 }),
    });

    assert.match(transcript, /configured single-turn interaction completed/i);
    assert.ok(!/cut off|ran out/i.test(transcript));
  });

  it("keeps the user's parting words, which are a claim like any other", () => {
    const transcript = serializeTranscript({
      rubrics: RUBRICS,
      conversation: conversation({ closingMessage: "Great, that's sorted then." }),
    });

    assert.match(transcript, /parting message: Great, that's sorted then\./);
  });

  it("reports a failed setup call rather than passing it off as done", () => {
    const transcript = serializeTranscript({
      rubrics: RUBRICS,
      conversation: conversation(),
      setupCalls: [
        {
          index: 1,
          functionName: "addToCart",
          arguments: { productId: "p3" },
          outcome: "error",
          error: 'tool "addToCart" is not available.',
        },
      ],
    });

    assert.match(transcript, /FAILED — tool "addToCart" is not available\./);
  });

  it("truncates a payload large enough to crowd out the conversation", () => {
    const transcript = serializeTranscript({
      rubrics: RUBRICS,
      conversation: conversation({
        turns: [
          turn({
            toolCalls: [{ functionName: "getProducts", args: {}, result: "x".repeat(5_000) }],
          }),
        ],
      }),
    });

    assert.match(transcript, /… \(truncated\)/);
    assert.ok(transcript.length < 5_000, "the payload should not have been carried whole");
  });
});

describe("buildJudgePrompt", () => {
  it("lists every rubric with its label, then the transcript", () => {
    const prompt = buildJudgePrompt({ rubrics: RUBRICS, conversation: conversation() });

    assert.match(prompt, /^# The rubrics that must each be satisfied/);
    assert.ok(
      prompt.includes("[cap-out] The Baseball Cap is no longer in the cart."),
      "an authored id should label its rubric",
    );
    assert.ok(
      prompt.includes("[#2] The Bomber Jacket is still in the cart."),
      "an unlabelled rubric should fall back to its position",
    );
    assert.ok(prompt.includes("Take the hat out"), "the transcript should reach the model");
  });
});

describe("JUDGE_SYSTEM_PROMPT", () => {
  it("separates evidence from claims, refuses partial credit, and grades per rubric", () => {
    assert.match(JUDGE_SYSTEM_PROMPT, /Tool results are evidence/);
    assert.match(JUDGE_SYSTEM_PROMPT, /Everything the assistant says is a claim/);
    assert.match(JUDGE_SYSTEM_PROMPT, /no partial credit/i);
    assert.match(JUDGE_SYSTEM_PROMPT, /not a failure in\s+itself/i);
    assert.match(JUDGE_SYSTEM_PROMPT, /one entry per rubric/i);
    assert.ok(
      JUDGE_SYSTEM_PROMPT.indexOf("**evidence**") < JUDGE_SYSTEM_PROMPT.indexOf("**passed**"),
      "reasoning and evidence must come before the pass/fail boolean",
    );
  });
});

describe("judgeSimulation", () => {
  it("takes the measured facts from the conversation, not from the model", async () => {
    // The model also claims facts of its own; the schema has nowhere to put
    // them, and the verdict must use the harness's measurements regardless.
    const model = mockModelReplying(
      JSON.stringify({
        rubrics: passingAnswers(),
        turnsUsed: 99,
        durationMs: 1,
        endedBy: "error",
      }),
    );

    const verdict = await judgeSimulation(
      {
        rubrics: RUBRICS,
        conversation: conversation({ turnsUsed: 3, durationMs: 4_200, endedBy: "maxTurns" }),
      },
      model,
    );

    assert.strictEqual(verdict.turnsUsed, 3);
    assert.strictEqual(verdict.durationMs, 4_200);
    assert.strictEqual(verdict.endedBy, "maxTurns");
    assert.strictEqual(verdict.rubricResults.length, 2);
    assert.deepStrictEqual(verdict.rubricResults[0].evidence, [
      'removeFromCart -> {"cart":["Bomber Jacket"]}',
    ]);
  });

  it("passes only when every rubric passed", async () => {
    const allPass = await judgeSimulation(
      { rubrics: RUBRICS, conversation: conversation() },
      mockModelReplying(verdictText()),
    );
    assert.strictEqual(allPass.passed, true);
    assert.ok(allPass.rubricResults.every((rubric) => rubric.passed));
    assert.strictEqual(allPass.rubricResults[0].evaluator, "llm");
    assert.strictEqual(allPass.rubricResults[0].id, "cap-out");
    assert.strictEqual(allPass.rubricResults[1].id, undefined);

    const oneFail = await judgeSimulation(
      { rubrics: RUBRICS, conversation: conversation() },
      mockModelReplying(
        verdictText([
          passingAnswers()[0],
          { ...passingAnswers()[1], passed: false, reasoning: "The jacket was gone too." },
        ]),
      ),
    );
    assert.strictEqual(oneFail.passed, false);
    assert.strictEqual(oneFail.rubricResults[1].passed, false);
  });

  it("preserves the authored criterion and order even when the model replies out of order", async () => {
    const [capAnswer, jacketAnswer] = passingAnswers();
    const verdict = await judgeSimulation(
      { rubrics: RUBRICS, conversation: conversation() },
      mockModelReplying(
        verdictText([
          { ...jacketAnswer, id: " #2 ", passed: false, reasoning: "Jacket missing." },
          { ...capAnswer, id: " cap-out ", passed: true, reasoning: "Cap removed." },
        ]),
      ),
    );

    assert.strictEqual(verdict.passed, false);
    assert.deepStrictEqual(
      verdict.rubricResults.map((rubric) => ({
        id: rubric.id,
        criterion: rubric.criterion,
        passed: rubric.passed,
        reasoning: rubric.reasoning,
      })),
      [
        {
          id: "cap-out",
          criterion: RUBRICS[0].criterion,
          passed: true,
          reasoning: "Cap removed.",
        },
        {
          id: undefined,
          criterion: RUBRICS[1].criterion,
          passed: false,
          reasoning: "Jacket missing.",
        },
      ],
    );
  });

  it("refuses to run without rubrics instead of vacuously passing", async () => {
    const model = mockModelReplying(verdictText([]));

    await assert.rejects(
      () => judgeSimulation({ rubrics: [], conversation: conversation() }, model),
      /requires at least one rubric/,
    );
    assert.strictEqual(model.doGenerateCalls.length, 0);
  });

  it("refuses duplicate resolved rubric labels before calling the model", async () => {
    const cases: Rubric[][] = [
      [{ id: "#2", criterion: "First." }, { criterion: "Second." }],
      [{ id: " #2 ", criterion: "First." }, { criterion: "Second." }],
      [
        { id: " cap-out ", criterion: "First." },
        { id: "cap-out", criterion: "Second." },
      ],
    ];

    for (const rubrics of cases) {
      const model = mockModelReplying(verdictText());

      await assert.rejects(
        () => judgeSimulation({ rubrics, conversation: conversation() }, model),
        /duplicate rubric label/,
      );
      assert.strictEqual(model.doGenerateCalls.length, 0);
    }
  });

  it("normalizes untrimmed and blank rubric ids and trims cited evidence", async () => {
    const model = mockModelReplying(
      verdictText([
        {
          id: "cap-out",
          passed: true,
          reasoning: "  Cap removed.  ",
          evidence: ["  removeFromCart -> ok  ", "   "],
        },
        {
          id: "#2",
          passed: true,
          reasoning: "Jacket kept.",
          evidence: ["  getCart -> jacket  "],
        },
      ]),
    );

    const verdict = await judgeSimulation(
      {
        rubrics: [
          { id: "  cap-out  ", criterion: "The cap is gone." },
          { id: "   ", criterion: "The jacket remains." },
        ],
        conversation: conversation(),
      },
      model,
    );

    assert.strictEqual(verdict.passed, true);
    assert.deepStrictEqual(
      verdict.rubricResults.map((rubric) => ({
        id: rubric.id,
        reasoning: rubric.reasoning,
        evidence: rubric.evidence,
      })),
      [
        { id: "cap-out", reasoning: "Cap removed.", evidence: ["removeFromCart -> ok"] },
        { id: undefined, reasoning: "Jacket kept.", evidence: ["getCart -> jacket"] },
      ],
    );
  });

  it("refuses a verdict that skips a rubric", async () => {
    const model = mockModelReplying(verdictText([passingAnswers()[0]]));

    await assert.rejects(
      () => judgeSimulation({ rubrics: RUBRICS, conversation: conversation() }, model),
      /returned 1 rubric verdict\(s\) for 2 rubric\(s\).*answer each rubric exactly once/is,
    );
  });

  it("refuses a verdict that returns more rubrics than it was given", async () => {
    const model = mockModelReplying(
      verdictText([
        ...passingAnswers(),
        { id: "extra", passed: true, reasoning: "Bonus.", evidence: ["ok"] },
      ]),
    );

    await assert.rejects(
      () => judgeSimulation({ rubrics: RUBRICS, conversation: conversation() }, model),
      /returned 3 rubric verdict\(s\) for 2 rubric\(s\).*answer each rubric exactly once/is,
    );
  });

  it("refuses a verdict that invents a rubric it was not given", async () => {
    const model = mockModelReplying(
      verdictText([
        passingAnswers()[0],
        { id: "mystery", passed: true, reasoning: "x", evidence: ["y"] },
      ]),
    );

    await assert.rejects(
      () => judgeSimulation({ rubrics: RUBRICS, conversation: conversation() }, model),
      /answered rubric "mystery".*not one of the rubrics it was given/is,
    );
  });

  it("refuses a verdict that answers the same rubric twice", async () => {
    const model = mockModelReplying(
      verdictText([
        passingAnswers()[0],
        { ...passingAnswers()[0], reasoning: "Cap reported again." },
      ]),
    );

    await assert.rejects(
      () => judgeSimulation({ rubrics: RUBRICS, conversation: conversation() }, model),
      /answered rubric "cap-out" more than once/i,
    );
  });

  it("refuses a rubric verdict that cites nothing, however confident it sounds", async () => {
    const model = mockModelReplying(
      verdictText([{ ...passingAnswers()[0], evidence: [] }, passingAnswers()[1]]),
    );

    await assert.rejects(
      () => judgeSimulation({ rubrics: RUBRICS, conversation: conversation() }, model),
      /no evidence for rubric "cap-out".*cannot be audited/is,
    );
  });

  it("refuses a rubric verdict whose evidence is only whitespace", async () => {
    const model = mockModelReplying(
      verdictText([{ ...passingAnswers()[0], evidence: ["   ", ""] }, passingAnswers()[1]]),
    );

    await assert.rejects(
      () => judgeSimulation({ rubrics: RUBRICS, conversation: conversation() }, model),
      /no evidence for rubric "cap-out"/i,
    );
  });

  it("refuses a rubric verdict with no reasoning behind it", async () => {
    const model = mockModelReplying(
      verdictText([{ ...passingAnswers()[0], reasoning: "  " }, passingAnswers()[1]]),
    );

    await assert.rejects(
      () => judgeSimulation({ rubrics: RUBRICS, conversation: conversation() }, model),
      /no reasoning for rubric "cap-out"/i,
    );
  });

  it("sends the rubric and the transcript to the model", async () => {
    const model = mockModelReplying(verdictText());

    await judgeSimulation({ rubrics: RUBRICS, conversation: conversation(), setupCalls }, model);

    const sent = JSON.stringify(model.doGenerateCalls[0]);
    assert.ok(sent.includes("Tool results are evidence"), "the rubric should reach the model");
    assert.ok(sent.includes("Take the hat out"), "the transcript should reach the model");
  });

  it("forwards the abort signal to the model request", async () => {
    const model = mockModelReplying(verdictText());
    const controller = new AbortController();

    await judgeSimulation(
      { rubrics: RUBRICS, conversation: conversation() },
      model,
      controller.signal,
    );

    assert.strictEqual(model.doGenerateCalls[0].abortSignal, controller.signal);
  });
});
