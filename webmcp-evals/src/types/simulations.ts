/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { EvalContext } from "./evals.js";

/** One atomic, independently-graded requirement. */
export type Rubric = {
  /** Stable identifier, unique within a case. Optional; position is the fallback. */
  id?: string;
  /** A single closed, verifiable statement the judge can answer yes/no against the transcript. */
  criterion: string;
};

/** Authored form of a rubric: either a bare criterion string or a `{ id?, criterion }` object. */
export type RubricInput = string | Rubric;

/**
 * A simulation case: either a brief for a simulated user or one direct user
 * message, plus the outcome checked against the resulting application state.
 * Distinct from `Eval`, which asserts on a trajectory of tool calls.
 */
type SimulationBase = {
  name?: string;
  // Tool calls the harness executes before the agent joins the conversation,
  // so a case can start from a world that is already in some state.
  setup?: SimulationSetupCall[];
  // Optional per-case context surfaced in the agent's system prompt.
  context?: EvalContext;
  // Optional per-case system prompt override for the built-in agent.
  systemPrompt?: string;
  // Wall-clock budget for the whole conversation. Falls back to the CLI
  // default when omitted. `maxTurns` cannot bound a turn that stalls inside a
  // tool call; this can.
  maxDurationMs?: number;
  // Deterministic checks against the final page state.
  assertions?: DomAssertion[];
  // Atomic requirements an LLM judge grades one at a time, written as bare
  // criterion strings or `{ id?, criterion }` objects. A case must define at
  // least one of `assertions`, `rubrics`, or the legacy `successCriteria`.
  rubrics?: RubricInput[];
  // Legacy single-rubric alias: one prose outcome weighed whole by the judge.
  // It is equivalent to a one-entry `rubrics` list and is kept so old files
  // still load; new cases should author `rubrics` directly.
  successCriteria?: string;
};

type SimulatedUserSimulation = SimulationBase & {
  // The brief for the simulated user. Never sees `rubrics` or
  // `successCriteria`: a user that knows the answer hands it to the agent and
  // the case passes for the wrong reason.
  userScenario: string;
  userMessage?: never;
  // Defaults to one. Values above one matter when a simulated user is enabled.
  maxTurns?: number;
};

type DirectUserSimulation = SimulationBase & {
  // Exact message sent to the agent. No user model is invoked in this mode.
  userMessage: string;
  userScenario?: never;
  maxTurns?: never;
};

export type Simulation = SimulatedUserSimulation | DirectUserSimulation;

type AtLeastOne<T> = {
  [Key in keyof T]-?: Required<Pick<T, Key>> & Partial<Omit<T, Key>>;
}[keyof T];

export type AssertionMatcher = AtLeastOne<{
  $any?: true;
  $contains?: string;
  $eq?: unknown;
  $gt?: number | string;
  $gte?: number | string;
  $lt?: number | string;
  $lte?: number | string;
  $not?: unknown;
  $oneOf?: unknown[];
  $pattern?: string;
  $type?: "string" | "number" | "boolean" | "array" | "object" | "null";
}>;

export type DomAssertionExpectation =
  | { exists: boolean }
  | { count: number | AssertionMatcher }
  | { text: string | AssertionMatcher }
  | {
      attribute: {
        name: string;
        value: string | null | AssertionMatcher;
      };
    };

export type DomAssertion = {
  type: "dom";
  selector: string;
  expect: DomAssertionExpectation;
};

/**
 * Spelled like `expectedCall`'s `FunctionCall` so authors moving between the
 * two file types do not learn a second spelling, but `arguments` is required
 * and concrete: setup runs without a model, so there is nobody to fill in a
 * value the author left out.
 */
export type SimulationSetupCall = {
  functionName: string;
  arguments: Record<string, unknown>;
};

/**
 * A simulation with loader defaults and its reporting name resolved.
 *
 * `successCriteria` is resolved away here: the loader folds the legacy alias
 * into `rubrics`, so downstream code sees one shape and never has to ask which
 * judging mode a case used. `rubrics` is always present, empty when the case is
 * graded only by DOM assertions.
 */
export type LoadedSimulation =
  | (Omit<SimulatedUserSimulation, "name" | "maxTurns" | "successCriteria" | "rubrics"> & {
      name: string;
      maxTurns: number;
      rubrics: Rubric[];
    })
  | (Omit<DirectUserSimulation, "name" | "maxTurns" | "successCriteria" | "rubrics"> & {
      name: string;
      maxTurns: 1;
      rubrics: Rubric[];
    });

/**
 * Why a conversation stopped. Reported beside the verdict, never in place of
 * one — exhausting a budget is not itself a failure.
 */
export type SimulationEndReason = "user" | "singleTurn" | "maxTurns" | "timeout" | "error";

/** Which kind of judge produced a verdict. */
export type VerdictEvaluator = "llm" | "decision-model";

/** The verdict for one rubric. */
export type RubricVerdict = {
  id?: string;
  criterion: string;
  passed: boolean;
  // The judge's prose rationale and the quoted tool-result evidence it relied
  // on. The LLM judge (`judgeSimulation`) always requires both to be non-empty;
  // they are optional on this shared type so non-generative / classifier judges
  // can satisfy the same contract without inventing prose. A decision-model
  // judge leaves them undefined and reports `probability` instead.
  reasoning?: string;
  evidence?: string[];
  // Decision-model judges only: calibrated pass probability in [0, 1] and the
  // threshold it was compared against.
  probability?: number;
  threshold?: number;
  // Which judge produced this verdict. Set by both real judges, but optional on
  // this shared type so hand-built verdicts need not name a judge they never ran.
  evaluator?: VerdictEvaluator;
};

export type SimulationVerdict = {
  // Deterministic: true only when EVERY rubric passed.
  passed: boolean;
  rubricResults: RubricVerdict[];
  turnsUsed: number;
  durationMs: number;
  endedBy: SimulationEndReason;
};
