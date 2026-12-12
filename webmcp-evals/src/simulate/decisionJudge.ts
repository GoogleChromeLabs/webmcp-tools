/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The decision-model judge: a fast, cheap alternative to the generative LLM
 * judge. Instead of asking a model to write a rationale per rubric, it posts the
 * shared transcript and the rubric list to a generic HTTP endpoint and reads
 * back one calibrated pass probability per rubric. The verdict is thresholded
 * and aggregated exactly like the generative judge's, so a suite does not care
 * which one graded it beyond the metadata the report surfaces.
 *
 * The endpoint contract is deliberately small and provider-agnostic, so any
 * server that speaks it — a logprobs/classifier endpoint, a hosted decision
 * model, or a thin adapter in front of either — works behind it:
 *
 *   POST <endpoint>  { model?, rubrics: [{ id, criterion }], transcript }
 *   200 OK           { results: [{ id, probability }] }   // probability in [0, 1]
 */

import { RubricVerdict, SimulationVerdict } from "../types/simulations.js";
import { JudgeRequest, SimulationJudge, rubricLabel, serializeTranscript } from "./judge.js";

/** A rubric must reach this probability to count as passed when none is set. */
export const DEFAULT_JUDGE_THRESHOLD = 0.5;

export type DecisionJudgeOptions = {
  /** HTTP(S) endpoint that scores rubrics. */
  endpoint: string;
  /** Probability at or above which a rubric passes. In [0, 1]. Defaults to 0.5. */
  threshold?: number;
  /** Sent as `Authorization: Bearer <apiKey>` when present. */
  apiKey?: string;
  /** Forwarded as `model`, for an endpoint that hosts more than one. */
  model?: string;
  /** Injected for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
};

/** One rubric as the endpoint receives it. `id` is the label it echoes back. */
type DecisionRequestRubric = { id: string; criterion: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Reads the per-rubric probabilities out of an endpoint's reply, rejecting
 * anything that is not a clean 1-to-1 answer to the rubrics that were sent. The
 * same discipline the generative judge applies to its own reply: a verdict that
 * drops, invents, or duplicates a rubric is grading something other than the
 * criteria, so it is thrown away as a judge failure rather than trusted.
 */
function parseProbabilities(payload: unknown, expectedLabels: string[]): Map<string, number> {
  if (!isRecord(payload) || !Array.isArray(payload.results)) {
    throw new Error("The decision-model judge replied without a `results` array.");
  }

  const byLabel = new Map<string, number>();
  for (const entry of payload.results) {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.probability !== "number") {
      throw new Error(
        "The decision-model judge returned a result without a string `id` and a numeric `probability`.",
      );
    }
    if (!Number.isFinite(entry.probability) || entry.probability < 0 || entry.probability > 1) {
      throw new Error(
        `The decision-model judge returned probability ${entry.probability} for rubric ` +
          `"${entry.id}"; expected a number in [0, 1].`,
      );
    }
    if (!expectedLabels.includes(entry.id)) {
      throw new Error(
        `The decision-model judge scored rubric "${entry.id}", which is not one of the rubrics ` +
          `it was given (${expectedLabels.join(", ")}).`,
      );
    }
    if (byLabel.has(entry.id)) {
      throw new Error(`The decision-model judge scored rubric "${entry.id}" more than once.`);
    }
    byLabel.set(entry.id, entry.probability);
  }

  const missing = expectedLabels.filter((label) => !byLabel.has(label));
  if (missing.length > 0) {
    throw new Error(`The decision-model judge did not score rubric(s): ${missing.join(", ")}.`);
  }
  return byLabel;
}

/**
 * Builds a decision-model judge bound to `options.endpoint`. The threshold is
 * resolved once, so every rubric of every case this judge grades is compared
 * against the same value.
 */
export function createDecisionModelJudge(options: DecisionJudgeOptions): SimulationJudge {
  const threshold = options.threshold ?? DEFAULT_JUDGE_THRESHOLD;
  if (!(threshold >= 0 && threshold <= 1)) {
    throw new Error(`The judge threshold must be between 0 and 1; got ${threshold}.`);
  }
  const doFetch = options.fetch ?? fetch;

  return async (request: JudgeRequest, abortSignal?: AbortSignal): Promise<SimulationVerdict> => {
    const expectedLabels = request.rubrics.map((rubric, index) => rubricLabel(rubric, index));
    const rubrics: DecisionRequestRubric[] = request.rubrics.map((rubric, index) => ({
      id: rubricLabel(rubric, index),
      criterion: rubric.criterion,
    }));
    const body = {
      ...(options.model ? { model: options.model } : {}),
      rubrics,
      transcript: serializeTranscript(request),
    };

    const response = await doFetch(options.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      ...(abortSignal ? { signal: abortSignal } : {}),
    });

    if (!response.ok) {
      // The body often carries the provider's own explanation; keep a bounded
      // slice of it so an operator can tell a bad request from an outage.
      const detail = await response.text().catch(() => "");
      throw new Error(
        `The decision-model judge request failed with HTTP ${response.status}` +
          (detail ? `: ${detail.slice(0, 500)}` : "."),
      );
    }

    const probabilities = parseProbabilities(await response.json(), expectedLabels);

    const rubricResults: RubricVerdict[] = request.rubrics.map((rubric, index) => {
      const label = rubricLabel(rubric, index);
      // `parseProbabilities` guarantees every expected label is present.
      const probability = probabilities.get(label)!;
      return {
        ...(rubric.id !== undefined ? { id: rubric.id } : {}),
        criterion: rubric.criterion,
        // At the threshold, not above it: a rubric calibrated at exactly 0.5 is
        // as likely as not, and the CLI documents the threshold as inclusive.
        passed: probability >= threshold,
        probability,
        threshold,
        evaluator: "decision-model",
      };
    });

    return {
      // Deterministic aggregation, identical to the generative judge: the case
      // passes only when every rubric passed.
      passed: rubricResults.every((result) => result.passed),
      rubricResults,
      // Harness-measured facts, never something the endpoint is asked to restate.
      turnsUsed: request.conversation.turnsUsed,
      durationMs: request.conversation.durationMs,
      endedBy: request.conversation.endedBy,
    };
  };
}
