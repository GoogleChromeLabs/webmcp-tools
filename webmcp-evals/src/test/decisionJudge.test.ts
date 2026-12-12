/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { describe, it } from "node:test";
import {
  createDecisionModelJudge,
  DEFAULT_JUDGE_THRESHOLD,
  DecisionJudgeOptions,
} from "../simulate/decisionJudge.js";
import type { JudgeRequest } from "../simulate/judge.js";
import type { ConversationResult, ConversationTurn } from "../simulate/conversation.js";
import type { Rubric } from "../types/simulations.js";

const ENDPOINT = "https://judge.test/score";

// One rubric with an authored id and one without, so both labels reach the
// endpoint and come back: "cap-out" and the positional "#2" fallback.
const RUBRICS: Rubric[] = [
  { id: "cap-out", criterion: "The cap is no longer in the cart." },
  { criterion: "The jacket is still in the cart." },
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

function request(overrides: Partial<JudgeRequest> = {}): JudgeRequest {
  return { rubrics: RUBRICS, conversation: conversation(), ...overrides };
}

type CapturedCall = { url: string; init: RequestInit };

/** Captures every call and answers each with whatever `reply` returns. */
function recordingFetch(reply: () => Response): { fetch: typeof fetch; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return reply();
  };
  return { fetch: fetchImpl as typeof fetch, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A well-formed reply: one probability per rubric, under the labels it was asked for. */
function scoredReply(first: number, second: number): Response {
  return jsonResponse({
    results: [
      { id: "cap-out", probability: first },
      { id: "#2", probability: second },
    ],
  });
}

type DecisionBody = {
  model?: string;
  rubrics: Array<{ id: string; criterion: string }>;
  transcript: string;
};

function bodyOf(call: CapturedCall): DecisionBody {
  return JSON.parse(String(call.init.body)) as DecisionBody;
}

function headersOf(call: CapturedCall): Record<string, string> {
  return call.init.headers as Record<string, string>;
}

/** Builds a judge around a fresh recording fetch, so a test reads exactly one call. */
function judgeWith(options: Partial<DecisionJudgeOptions> = {}): {
  judge: ReturnType<typeof createDecisionModelJudge>;
  calls: CapturedCall[];
} {
  const { fetch, calls } = recordingFetch(() => scoredReply(0.9, 0.9));
  return {
    judge: createDecisionModelJudge({ endpoint: ENDPOINT, fetch, ...options }),
    calls,
  };
}

describe("createDecisionModelJudge", () => {
  it("posts the rubrics and the shared transcript to the endpoint as JSON", async () => {
    const { judge, calls } = judgeWith();

    await judge(request());

    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].url, ENDPOINT);
    assert.strictEqual(calls[0].init.method, "POST");
    assert.strictEqual(headersOf(calls[0])["content-type"], "application/json");
    const body = bodyOf(calls[0]);
    assert.strictEqual(body.rubrics.length, 2);
    assert.deepStrictEqual(body.rubrics[0], {
      id: "cap-out",
      criterion: "The cap is no longer in the cart.",
    });
    assert.deepStrictEqual(body.rubrics[1], {
      id: "#2",
      criterion: "The jacket is still in the cart.",
    });
    assert.match(body.transcript, /Take the hat out/);
    assert.match(body.transcript, /# Conversation/);
    assert.ok(!("model" in body), "no model is named unless one is configured");
    assert.ok(
      !("authorization" in headersOf(calls[0])),
      "no bearer token is sent unless an API key is configured",
    );
  });

  it("names the model when the endpoint hosts more than one", async () => {
    const { judge, calls } = judgeWith({ model: "judge-x" });

    await judge(request());

    assert.strictEqual(bodyOf(calls[0]).model, "judge-x");
  });

  it("sends a bearer token when an API key is configured", async () => {
    const { judge, calls } = judgeWith({ apiKey: "secret" });

    await judge(request());

    assert.strictEqual(headersOf(calls[0]).authorization, "Bearer secret");
  });

  it("maps each probability to its own rubric and ANDs them into one verdict", async () => {
    const { fetch } = recordingFetch(() => scoredReply(0.9, 0.2));
    const judge = createDecisionModelJudge({ endpoint: ENDPOINT, fetch });

    const verdict = await judge(request());

    assert.deepStrictEqual(
      verdict.rubricResults.map((rubric) => rubric.passed),
      [true, false],
    );
    assert.strictEqual(verdict.passed, false);
  });

  it("passes a probability exactly at the default threshold, which is inclusive", async () => {
    const { fetch } = recordingFetch(() => scoredReply(DEFAULT_JUDGE_THRESHOLD, 1));

    const verdict = await createDecisionModelJudge({ endpoint: ENDPOINT, fetch })(request());

    assert.strictEqual(verdict.rubricResults[0].passed, true);
  });

  it("honors a custom threshold, inclusive at its boundary", async () => {
    const passing = recordingFetch(() => scoredReply(0.8, 0.8));
    const atThreshold = await createDecisionModelJudge({
      endpoint: ENDPOINT,
      threshold: 0.8,
      fetch: passing.fetch,
    })(request());
    assert.ok(atThreshold.rubricResults.every((rubric) => rubric.passed));

    const failing = recordingFetch(() => scoredReply(0.79, 0.8));
    const justBelow = await createDecisionModelJudge({
      endpoint: ENDPOINT,
      threshold: 0.8,
      fetch: failing.fetch,
    })(request());
    assert.strictEqual(justBelow.rubricResults[0].passed, false);
  });

  it("rejects a threshold outside [0, 1] up front", () => {
    assert.throws(
      () => createDecisionModelJudge({ endpoint: ENDPOINT, threshold: 1.5 }),
      /between 0 and 1/,
    );
  });

  it("records the probability and threshold per rubric without demanding reasoning or evidence", async () => {
    const { fetch } = recordingFetch(() => scoredReply(0.7, 0.6));

    const verdict = await createDecisionModelJudge({ endpoint: ENDPOINT, fetch })(request());

    const [first, second] = verdict.rubricResults;
    assert.strictEqual(first.id, "cap-out");
    assert.strictEqual(first.probability, 0.7);
    assert.strictEqual(first.threshold, DEFAULT_JUDGE_THRESHOLD);
    assert.strictEqual(first.evaluator, "decision-model");
    assert.strictEqual(first.reasoning, undefined);
    assert.strictEqual(first.evidence, undefined);
    assert.strictEqual(second.id, undefined);
    assert.strictEqual(second.criterion, "The jacket is still in the cart.");
    assert.strictEqual(second.probability, 0.6);
  });

  it("takes the turns, duration, and ending from the harness, not the endpoint", async () => {
    const { fetch } = recordingFetch(() =>
      jsonResponse({
        results: [
          { id: "cap-out", probability: 1, turnsUsed: 99, endedBy: "error" },
          { id: "#2", probability: 1 },
        ],
      }),
    );

    const verdict = await createDecisionModelJudge({ endpoint: ENDPOINT, fetch })(
      request({
        conversation: conversation({ turnsUsed: 3, durationMs: 4_200, endedBy: "maxTurns" }),
      }),
    );

    assert.strictEqual(verdict.turnsUsed, 3);
    assert.strictEqual(verdict.durationMs, 4_200);
    assert.strictEqual(verdict.endedBy, "maxTurns");
  });

  it("refuses a reply that is not a results array", async () => {
    const { fetch } = recordingFetch(() => jsonResponse({ scores: [] }));

    await assert.rejects(
      () => createDecisionModelJudge({ endpoint: ENDPOINT, fetch })(request()),
      /without a `results` array/,
    );
  });

  it("refuses a result without a string id and a numeric probability", async () => {
    const { fetch } = recordingFetch(() =>
      jsonResponse({
        results: [
          { id: "cap-out", probability: "0.9" },
          { id: "#2", probability: 1 },
        ],
      }),
    );

    await assert.rejects(
      () => createDecisionModelJudge({ endpoint: ENDPOINT, fetch })(request()),
      /without a string `id` and a numeric `probability`/,
    );
  });

  it("refuses a probability outside [0, 1]", async () => {
    const { fetch } = recordingFetch(() =>
      jsonResponse({
        results: [
          { id: "cap-out", probability: 1.5 },
          { id: "#2", probability: 1 },
        ],
      }),
    );

    await assert.rejects(
      () => createDecisionModelJudge({ endpoint: ENDPOINT, fetch })(request()),
      /expected a number in \[0, 1\]/,
    );
  });

  it("refuses a reply that scores a rubric it was not given", async () => {
    const { fetch } = recordingFetch(() =>
      jsonResponse({
        results: [
          { id: "mystery", probability: 0.9 },
          { id: "cap-out", probability: 0.9 },
        ],
      }),
    );

    await assert.rejects(
      () => createDecisionModelJudge({ endpoint: ENDPOINT, fetch })(request()),
      /scored rubric "mystery".*not one of the rubrics/is,
    );
  });

  it("refuses a reply that scores the same rubric twice", async () => {
    const { fetch } = recordingFetch(() =>
      jsonResponse({
        results: [
          { id: "cap-out", probability: 0.9 },
          { id: "cap-out", probability: 0.1 },
          { id: "#2", probability: 0.9 },
        ],
      }),
    );

    await assert.rejects(
      () => createDecisionModelJudge({ endpoint: ENDPOINT, fetch })(request()),
      /scored rubric "cap-out" more than once/i,
    );
  });

  it("refuses a reply that skips a rubric", async () => {
    const { fetch } = recordingFetch(() =>
      jsonResponse({ results: [{ id: "cap-out", probability: 0.9 }] }),
    );

    await assert.rejects(
      () => createDecisionModelJudge({ endpoint: ENDPOINT, fetch })(request()),
      /did not score rubric\(s\): #2/,
    );
  });

  it("reports the status and a slice of the body when the endpoint fails", async () => {
    const { fetch } = recordingFetch(() => new Response("model overloaded", { status: 503 }));

    await assert.rejects(
      () => createDecisionModelJudge({ endpoint: ENDPOINT, fetch })(request()),
      /HTTP 503: model overloaded/,
    );
  });

  it("forwards the abort signal to the request", async () => {
    const { judge, calls } = judgeWith();
    const controller = new AbortController();

    await judge(request(), controller.signal);

    assert.strictEqual(calls[0].init.signal, controller.signal);
  });
});
