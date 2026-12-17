/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { generateObject, LanguageModel } from "ai";
import { z } from "zod";
import {
  Rubric,
  RubricVerdict,
  SimulationEndReason,
  SimulationVerdict,
} from "../types/simulations.js";
import { getOpenAIResponsesProviderOptions } from "../evaluator/models.js";
import { ConversationResult } from "./conversation.js";
import { JUDGE_SYSTEM_PROMPT } from "./prompts.js";
import { ToolCallOutcome } from "./toolSequence.js";

/**
 * Long tool payloads are trimmed before the judge sees them. A page that
 * returns its whole catalogue would otherwise crowd out the rest of the
 * transcript, and the interesting part of a result is almost always its head.
 */
const MAX_SERIALIZED_VALUE_LENGTH = 2_000;

export type JudgeRequest = {
  rubrics: Rubric[];
  conversation: ConversationResult;
  /** Tool calls the harness made before the agent joined, if any. */
  setupCalls?: ToolCallOutcome[];
};

/**
 * A judging strategy. It grades a request's rubrics and returns one verdict per
 * rubric. `simulationEvaluator` depends on this shape rather than on the Vercel
 * AI SDK, so the generative judge and a decision-model judge are
 * interchangeable and the evaluator never has to ask which one it was handed.
 */
export type SimulationJudge = (
  request: JudgeRequest,
  abortSignal?: AbortSignal,
) => Promise<SimulationVerdict>;

/**
 * The label a rubric is addressed by, in the prompt and back in the reply: its
 * authored `id`, or its 1-based position as "#1", "#2", … when it has none.
 * Both sides use the same helper so an authored rubric and its verdict always
 * line up on the same key.
 */
export function rubricLabel(rubric: Rubric, index: number): string {
  const id = rubric.id?.trim();
  return id || `#${index + 1}`;
}

const verdictSchema = z.object({
  rubrics: z
    .array(
      z.object({
        id: z
          .string()
          .describe(
            'The rubric label exactly as it was listed: its authored id, or the positional label ("#1", "#2", …) for a rubric that had none.',
          ),
        reasoning: z
          .string()
          .describe("What this rubric did or did not see, and on what basis you concluded it."),
        evidence: z
          .array(z.string())
          .describe(
            "The specific tool results you relied on, quoted, or a precise statement of which " +
              "result is missing. Never empty.",
          ),
        passed: z.boolean().describe("True only if this single rubric is supported by evidence."),
      }),
    )
    .describe("One entry per rubric, in the order the rubrics were listed. Never add or drop one."),
});

function formatValue(value: unknown): string {
  if (value === undefined) return "(no result)";
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  if (serialized === undefined) return String(value);
  return serialized.length > MAX_SERIALIZED_VALUE_LENGTH
    ? `${serialized.slice(0, MAX_SERIALIZED_VALUE_LENGTH)}… (truncated)`
    : serialized;
}

function describeEnding(endedBy: SimulationEndReason, conversation: ConversationResult): string {
  switch (endedBy) {
    case "user":
      return "The user ended the conversation, considering the matter closed.";
    case "singleTurn":
      return "The configured single-turn interaction completed after the assistant responded.";
    case "maxTurns":
      return `The conversation was cut off after ${conversation.turnsUsed} turns, when the turn budget ran out. It did not reach a natural close.`;
    case "timeout":
      return `The conversation was cut off after ${conversation.turnsUsed} turns, when the time budget ran out. It did not reach a natural close.`;
    case "error":
      return "The conversation was cut short by a failure in the assistant or the page.";
  }
}

function serializeSetup(setupCalls: ToolCallOutcome[] | undefined): string {
  if (!setupCalls?.length) {
    return "# World state before the conversation\n\nNothing was set up. The conversation began from the application's initial state.";
  }

  const lines = setupCalls.map(
    (call) =>
      `${call.index}. ${call.functionName}(${formatValue(call.arguments)})\n   result: ${
        call.outcome === "error" ? `FAILED — ${call.error}` : formatValue(call.result)
      }`,
  );

  return [
    "# World state before the conversation",
    "",
    "The harness made these tool calls before the assistant joined, to set the scene. This is not",
    "the assistant's work and must never be credited to it.",
    "",
    ...lines,
  ].join("\n");
}

/**
 * Renders the conversation for the judge.
 *
 * The agent's reasoning traces are left out on purpose. Reasoning is written by
 * the model under test, which makes it a claim like any other thing it says,
 * and a confident chain of thought about an action that never landed is exactly
 * the input most likely to talk a judge into a false pass.
 */
export function serializeTranscript(request: JudgeRequest): string {
  const { conversation } = request;
  const sections = [serializeSetup(request.setupCalls), "", "# Conversation"];

  if (conversation.turns.length === 0) {
    sections.push("", "(The assistant and the user never exchanged anything.)");
  }

  for (const turn of conversation.turns) {
    sections.push("", `## Turn ${turn.index}`, "", `User: ${turn.userMessage}`);

    if (turn.toolCalls.length > 0) {
      sections.push("", "Assistant's tool calls:");
      for (const call of turn.toolCalls) {
        sections.push(
          `- ${call.functionName}(${formatValue(call.args)})`,
          `  result: ${formatValue(call.result)}`,
        );
      }
    } else {
      sections.push("", "Assistant's tool calls: none.");
    }

    sections.push("", `Assistant said: ${turn.agentText.trim() || "(nothing)"}`);
  }

  if (conversation.closingMessage) {
    sections.push("", `User's parting message: ${conversation.closingMessage}`);
  }

  sections.push(
    "",
    "# How the conversation ended",
    "",
    describeEnding(conversation.endedBy, conversation),
  );

  return sections.join("\n");
}

export function buildJudgePrompt(request: JudgeRequest): string {
  const checklist = request.rubrics
    .map((rubric, index) => `[${rubricLabel(rubric, index)}] ${rubric.criterion}`)
    .join("\n");

  return [
    "# The rubrics that must each be satisfied",
    "",
    checklist,
    "",
    serializeTranscript(request),
  ].join("\n");
}

export async function judgeSimulation(
  request: JudgeRequest,
  model: LanguageModel,
  abortSignal?: AbortSignal,
): Promise<SimulationVerdict> {
  if (request.rubrics.length === 0) {
    throw new Error("judgeSimulation requires at least one rubric.");
  }

  const expectedLabels = request.rubrics.map((rubric, index) => rubricLabel(rubric, index));
  const expectedLabelSet = new Set<string>();
  for (const label of expectedLabels) {
    if (expectedLabelSet.has(label)) {
      throw new Error(`judgeSimulation received duplicate rubric label "${label}".`);
    }
    expectedLabelSet.add(label);
  }

  const providerOptions = getOpenAIResponsesProviderOptions(model);

  const generated = await generateObject({
    model,
    schema: verdictSchema,
    system: JUDGE_SYSTEM_PROMPT,
    prompt: buildJudgePrompt(request),
    ...(providerOptions ? { providerOptions } : {}),
    ...(abortSignal ? { abortSignal } : {}),
  });

  const answers = generated.object.rubrics;

  // Coverage is 1-to-1 or the verdict is thrown away. A judge that answers a
  // different set than it was asked — dropping a rubric or inventing one — is
  // grading something other than the criteria, so nothing it returned can be
  // trusted; this throws so the caller reports it as a judge failure, not a
  // pass or a fail.
  if (answers.length !== expectedLabels.length) {
    throw new Error(
      `The judge returned ${answers.length} rubric verdict(s) for ${expectedLabels.length} ` +
        `rubric(s). It must answer each rubric exactly once.`,
    );
  }
  const byLabel = new Map<string, (typeof answers)[number]>();
  for (const answer of answers) {
    const id = answer.id.trim();
    if (!expectedLabelSet.has(id)) {
      throw new Error(
        `The judge answered rubric "${answer.id}", which is not one of the rubrics it was given ` +
          `(${expectedLabels.join(", ")}).`,
      );
    }
    if (byLabel.has(id)) {
      throw new Error(`The judge answered rubric "${id}" more than once.`);
    }
    byLabel.set(id, answer);
  }

  const rubricResults: RubricVerdict[] = request.rubrics.map((rubric, index) => {
    const label = rubricLabel(rubric, index);
    const answer = byLabel.get(label);
    if (!answer) {
      // Unreachable after the coverage check above; kept so the mapping is total.
      throw new Error(`The judge did not answer rubric "${label}".`);
    }
    const reasoning = answer.reasoning.trim();
    if (!reasoning) {
      throw new Error(`The judge returned no reasoning for rubric "${label}".`);
    }
    const citedEvidence = answer.evidence
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (citedEvidence.length === 0) {
      // A verdict with no cited tool result cannot be audited by anybody, so it
      // is treated as a judgement that failed to happen, not as a result.
      throw new Error(
        `The judge returned no evidence for rubric "${label}". A verdict that cites nothing ` +
          "cannot be audited.",
      );
    }
    const trimmedId = rubric.id?.trim();
    return {
      ...(trimmedId ? { id: trimmedId } : {}),
      criterion: rubric.criterion,
      passed: answer.passed,
      reasoning,
      evidence: citedEvidence,
      evaluator: "llm",
    };
  });

  return {
    // Deterministic aggregation: the case passes only when every rubric passed.
    // Never a holistic boolean off the model, which would be less auditable.
    passed: rubricResults.every((result) => result.passed),
    rubricResults,
    // Taken from the conversation, never from the model: these are facts the
    // harness measured, and asking a model to restate them only invites it to
    // get them wrong.
    turnsUsed: request.conversation.turnsUsed,
    durationMs: request.conversation.durationMs,
    endedBy: request.conversation.endedBy,
  };
}

/**
 * The default judge: a generative `generateObject` call against `model`, which
 * returns free-text `reasoning` and quoted `evidence` per rubric. Binding the
 * model here keeps every other judge anonymous behind `SimulationJudge`.
 */
export function createGenerativeJudge(model: LanguageModel): SimulationJudge {
  return (request, abortSignal) => judgeSimulation(request, model, abortSignal);
}
