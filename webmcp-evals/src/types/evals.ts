/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Tool, ToolCall } from "./tools.js";

export type Message = ContentMessage | FunctionCallMessage | FunctionResponseMessage;

export type ContentMessage = {
  role: "user" | "model";
  type: "message";
  content: string;
};

export type FunctionCallMessage = {
  role: "model";
  type: "functioncall";
  name: string;
  arguments: object;
};

export type FunctionResponseMessage = {
  role: "user";
  type: "functionresponse";
  name: string;
  response: object;
};

export type ExpectedCallNode =
  | FunctionCall
  | { unordered: ExpectedCallNode[] }
  | { ordered: ExpectedCallNode[] };

export type EvalContext = {
  /** Override the date surfaced in the default system prompt (e.g. `"2026-09-30"`). */
  today?: string;
  /** Page the user is currently viewing, surfaced in the system prompt. */
  page?: {
    url?: string;
    title?: string;
  };
};

export type EvalMatchMode = "exact" | "prefix";

/**
 * One live user message and the tool calls expected after it for browser
 * multi-turn evals (`turns`). `expectedCall: null` means the turn must make
 * no tool calls.
 */
export type EvalTurn = {
  message: string;
  expectedCall: ExpectedCallNode[] | null;
};

export type Eval = {
  name?: string;
  /**
   * Legacy single-shot conversation history. Required unless `turns` is set.
   * When `turns` is present the loader leaves this as an empty array.
   */
  messages: Message[];
  /**
   * Legacy expected trajectory for the whole case. Required unless `turns` is
   * set. When `turns` is present the loader leaves this as `null`.
   */
  expectedCall: ExpectedCallNode[] | null;
  /**
   * Browser-only multi-turn form: one live user message per entry, matched
   * with the existing trajectory matcher after that turn alone. Mutually
   * exclusive with authored `messages` / `expectedCall`.
   */
  turns?: EvalTurn[];
  /** Optional per-case context surfaced in the system prompt. */
  context?: EvalContext;
  /** Optional per-case system prompt override (takes precedence over CLI `--system-prompt`). */
  systemPrompt?: string;
  /** Tool names that must never be invoked during this case. */
  forbiddenTools?: string[];
  /**
   * Controls how trailing calls after `expectedCall` are scored:
   * - `"exact"` (default): extra non-optional calls fail (unless permitted by `maxCalls`).
   * - `"prefix"`: only the leading `expectedCall` steps are checked; extra trailing calls
   *   are ignored unless they violate `forbiddenTools` or `maxCalls`.
   */
  matchMode?: EvalMatchMode;
  /**
   * Maximum total tool calls permitted for this case. When greater than the
   * required call count, extra non-forbidden calls up to `maxCalls` are allowed.
   * For `turns` cases this limit applies per turn.
   */
  maxCalls?: number;
  /**
   * Optional per-tool fallback mock outputs for `local` runs when a tool call
   * has no unconsumed `mockOutput` in `expectedCall`.
   */
  mocks?: Record<string, unknown>;
};

export type FunctionCall = {
  functionName: string;
  // Optional: when omitted (or explicitly null), the eval imposes no
  // constraint on the tool call's arguments — any actual args are accepted.
  arguments?: object | null;
  // Optional: when specified, checks whether the actual tool execution result
  // matches this expected value or constraint.
  result?: unknown;
  // Optional: mock output returned to the model when it invokes this tool
  // during a local (non-browser) multi-step trajectory. When omitted, an
  // empty object `{}` is returned. Only consulted by `executeLocalEvals` —
  // browser evals always use real tool results.
  mockOutput?: unknown;
  // When true, this call is not required for the trajectory to pass.
  // Useful for tool calls some models make and others don't (e.g. an
  // eager model calling `get_current_results` for a summary between
  // steps). A skipped optional contributes no PASS, no FAIL, and no
  // consumed actual — it's simply omitted from the reconciliation.
  // If the model does make the call, it matches normally.
  optional?: boolean;
};

export interface TrajectoryStep {
  text?: string;
  reasoningText?: string;
  toolCalls?: any[];
  toolResults?: any[];
  availableTools?: Tool[];
  /** Provider/SDK finish reason for this step (e.g. `"stop"`, `"tool-calls"`, `"length"`). */
  finishReason?: string;
  /** Token usage reported for this step; omitted when unavailable. */
  usage?: LlmTokenUsage;
}

/**
 * How an evaluation's agent loop ended:
 * - `"completed"`: the model stopped normally.
 * - `"step-limit"`: the loop hit its configured step cap while still requesting tool calls.
 * - `"error"`: a provider or evaluator failure interrupted the run.
 */
export type EvalTermination = "completed" | "step-limit" | "error";

export type BrowserConsoleError = {
  kind: "console" | "pageerror";
  message: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  toolCalls: Array<Pick<ToolCall, "functionName" | "args">>;
};

/**
 * One tool call the harness ran on the page itself, such as a simulation's
 * `setup` or a replayed `functioncall` step. Not the agent's work.
 */
export type ToolCallOutcome = {
  /** 1-based position in the sequence. */
  index: number;
  functionName: string;
  arguments: Record<string, unknown>;
  outcome: "pass" | "error";
  result?: unknown;
  /**
   * The bare reason, with no framing: the caller knows which case this call
   * belongs to and phrases the error for its own report.
   */
  error?: string;
};

/**
 * Optional page-side browser timing telemetry collected around a tool call.
 * Missing or unsupported browser signals remain `null` rather than coerced to 0.
 */
export type ToolCallPageTiming = {
  eventTimingSupported: boolean | null;
  eventTimingCount: number | null;
  maxEventTimingMs: number | null;
  loafSupported: boolean | null;
  loafCount: number | null;
  maxLoafDurationMs: number | null;
  totalLoafBlockingMs: number | null;
  loafInvokers: string[];
  /** Milliseconds from tool callback settlement to the next painted animation frame. */
  paintSettleMs: number | null;
  /** `ontoolactivated` timestamp minus callback settlement (negative when fired early on async tools). */
  toolActivatedDeltaMs: number | null;
};

/**
 * One tool call the agent made on the page.
 *
 * `outcome` is about the protocol, not about business success:
 * - `completed`: the tool answered. If its answer says it failed, for example
 *   `{ success: false }` or text that starts with "Error:", `reportedFailure`
 *   holds what it said and the attempt is not counted as a success.
 * - `error`: the call failed at the protocol level, for example an `Error`
 *   status, a thrown exception, `isError`, or a tool the page does not have.
 * - `pending`: the call had not finished when the case ended. It has no
 *   duration and is left out of the success rate. `pendingReason` says why.
 *
 * Missing measurements stay absent (never coerced to 0).
 */
export type AttemptedToolCallMetric = {
  /** Distinct within a case/run; two calls with the same tool name stay separate. */
  invocationId: string;
  functionName: string;
  arguments: Record<string, unknown>;
  outcome: "completed" | "error" | "pending";
  /** Wall-clock ms from the call to the tool's answer; omitted when unavailable. */
  durationMs?: number;
  error?: string;
  /** What a `completed` attempt's answer said went wrong. */
  reportedFailure?: string;
  /**
   * Why a `pending` attempt had not finished. `form-submission`: a declarative
   * form tool filled in its form and waits for a person to submit it, which is
   * how such a tool works. `no-response`: the tool had not answered, which can
   * mean that it hangs.
   */
  pendingReason?: "form-submission" | "no-response";
  /** Optional page-side Event Timing, LoAF, paint-settle, and `ontoolactivated` metrics. */
  pageTiming?: ToolCallPageTiming;
};

/**
 * Tool call counts. `attempted` is recorded in every mode (`local`, `browser`,
 * `simulate`). The outcome fields (`completed`, `errors`, `reportedFailures`,
 * `pending`, `unanswered`) are present when tools ran on a live page, where
 * `attempted` = `completed` + `errors` + `pending`, and omitted in `local` runs.
 */
export type ToolAttemptCounts = {
  attempted: number;
  /** Calls the tool answered, including those whose answer reported a failure. */
  completed: number;
  /** Calls that failed at the protocol level. */
  errors: number;
  /** Of `completed`, the calls whose answer reported a failure. */
  reportedFailures: number;
  /** Calls that had not finished when the case ended. */
  pending: number;
  /** Of `pending`, the calls the tool had not answered. */
  unanswered: number;
};

/** Aggregated LLM token counts for one case or summary. Missing counts stay absent. */
export type LlmTokenUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
};

/** Per case/run metrics. Independent of trajectory-step `passCount`. */
export type CaseRunMetrics = {
  /** Case wall-clock ms (not the sum of parallel tool durations). */
  durationMs?: number;
  /**
   * LLM steps that finished. A step is one request to the agent's model and
   * the tool calls it asked for. Omitted when unavailable.
   */
  llmSteps?: number;
  /** Token usage summed over those steps; omitted when unavailable. */
  tokenUsage?: LlmTokenUsage;
  /**
   * Tool calls the agent made on the page, in call order. Omitted, together
   * with the outcome fields of `ToolAttemptCounts`, when the run has no page
   * to observe (`local`, which still records `attempted`).
   */
  toolAttempts?: AttemptedToolCallMetric[];
  /**
   * Call efficiency of a trajectory-matched case (`local` and `browser`), from 0 to 1.
   * For a no-call case (`expectedCall` is null, or `[]` in exact mode without `maxCalls`):
   * 1 when 0 calls were made, else 0. Otherwise 0 when no calls were made, or
   * `min(1, expectedCalls / effectiveCalls)` where `effectiveCalls` is
   * `min(actualCalls, expectedCalls)` in `"prefix"` mode and `actualCalls` in `"exact"` mode.
   * Omitted for errored runs, `simulate`, and open-ended cases with no active expected calls
   * (`prefix`/`maxCalls`).
   */
  callEfficiency?: number;
  /**
   * Argument accuracy of a trajectory-matched case (`local` and `browser`), from 0 to 1.
   * Field-weighted across active expected calls (excluding skipped or failing optional calls),
   * pairing each actual call to at most one expected call of the same tool (1/1 for an
   * expected call with no argument constraints when paired). For a no-call case: 1 when 0
   * calls were made, else 0. Omitted for errored runs, `simulate`, and open-ended cases with
   * no active expected calls (`prefix`/`maxCalls`).
   */
  argumentAccuracy?: number;
} & Partial<ToolAttemptCounts>;

export type TestResult = {
  test: Eval;
  response: ToolCall | null;
  outcome: "pass" | "fail" | "error";
  /** Specific trajectory failure explanation (e.g. forbidden tool or maxCalls exceeded). */
  failureReason?: string;
  /** Why the case could not be evaluated, when `outcome` is `error`. */
  error?: string;
  /**
   * How the built-in agent loop ended (`"completed"`, `"step-limit"`, or `"error"`).
   * Omitted for `--extension` runs.
   */
  termination?: EvalTermination;
  /** Earlier `functioncall` steps replayed on the live page (`--extension` only). */
  setupCalls?: ToolCallOutcome[];
  trajectory?: TrajectoryStep[];
  browserConsoleErrors?: BrowserConsoleError[];
  runIndex?: number;
  stepIndex?: number;
  /** 1-based turn index for browser `turns` cases; omitted for legacy cases. */
  turnIndex?: number;
  /**
   * When a later turn never ran because an earlier turn failed or errored.
   * Distinguishes "not scored" from an ordinary trajectory mismatch.
   */
  turnStatus?: "executed" | "unexecuted";

  /**
   * Case/run metrics. Attached to every step row for the same run so JSON
   * consumers can read them without joining on stepIndex. In memory those
   * rows share one object, which is how `summarizeCaseMetrics` counts each
   * case/run once. Do not use `passCount` as a case-success numerator when
   * aggregating.
   */
  metrics?: CaseRunMetrics;
};

/** One tool's page attempts across every case/run. */
export type ToolMetricsSummary = { functionName: string } & ToolAttemptCounts & {
    /**
     * Share of the attempts that finished (`completed` + `errors`) that
     * succeeded, from 0 to 1; null when none finished.
     */
    successRate: number | null;
    /** Number of cases in which the agent called this tool. */
    caseCount: number;
    /** Number of attempts with a known duration. */
    attemptsWithDuration: number;
    /** Sum of known attempt durations only; null when no attempt reported one. */
    totalDurationMs: number | null;
    /** Longest known attempt duration; null when no attempt reported one. */
    maxDurationMs: number | null;
    /** What one failed attempt said: its error, or the failure its answer reported. */
    sampleFailure?: string;
  };

/** Rollup of optional page-side interaction timings across tool attempts. */
export type PageTimingSummary = {
  attemptsWithPageTiming: number;
  eventTimingEntries: number | null;
  maxEventTimingMs: number | null;
  loafEntries: number | null;
  maxLoafDurationMs: number | null;
  totalLoafBlockingMs: number | null;
  maxPaintSettleMs: number | null;
};

/**
 * Rollup across cases (one entry per case/run, not per trajectory step).
 *
 * A group of fields that no case reported is left out, because the command
 * cannot measure it: `local` has no page tool attempts, and `--extension` runs
 * have no LLM steps or tokens. Inside a group that is present, a value that
 * could not be computed is `null`.
 */
export type CaseMetricsSummary = {
  caseCount: number;
  casesWithDuration: number;
  /** Sum of known case durations only; null when no case reported duration. */
  totalDurationMs: number | null;
  /** Number of cases that reported `llmSteps`; omitted when none did. */
  casesWithLlmSteps?: number;
  /** Sum of known LLM steps across cases; omitted when none reported `llmSteps`. */
  totalLlmSteps?: number;
  /** Number of cases that reported token usage; omitted when none did. */
  casesWithTokenUsage?: number;
  /**
   * Token usage summed across the cases that reported usage; omitted when none
   * did. A count is present only when every one of those cases reported it.
   */
  tokenUsage?: LlmTokenUsage;
  /**
   * Number of cases that reported tool calls (`attempted`). In `local` runs
   * only `casesWithToolAttempts` and `attempted` are populated; the outcome
   * fields, `toolSuccessRate`, `toolBreakdown`, and recovery fields are
   * omitted because tools are not executed on a real page.
   */
  casesWithToolAttempts?: number;
  /**
   * Share of the attempts that finished (`completed` + `errors`) that
   * succeeded, from 0 to 1; null when none finished.
   */
  toolSuccessRate?: number | null;
  /** Per-tool breakdown of the attempts, sorted by tool name. */
  toolBreakdown?: ToolMetricsSummary[];
  /**
   * Recovery, for goal-oriented runs only (`simulate`), where a pass means the
   * goal was reached: the cases that got a verdict and had at least one tool
   * attempt that ended in an error or reported a failure.
   */
  casesWithFailedAttempts?: number;
  /** Of `casesWithFailedAttempts`, the cases that still passed. */
  recoveredCases?: number;
  /** `recoveredCases / casesWithFailedAttempts`, from 0 to 1; null when no case qualified. */
  recoveryRate?: number | null;
  /** Number of cases that reported `callEfficiency`; omitted when none did. */
  casesWithCallEfficiency?: number;
  /** Mean `callEfficiency` across `casesWithCallEfficiency`, from 0 to 1; omitted when none did. */
  callEfficiency?: number;
  /** Number of cases that reported `argumentAccuracy`; omitted when none did. */
  casesWithArgumentAccuracy?: number;
  /** Mean `argumentAccuracy` across `casesWithArgumentAccuracy`, from 0 to 1; omitted when none did. */
  argumentAccuracy?: number;
  /** Present only when at least one tool attempt recorded page-side timing. */
  pageTimingSummary?: PageTimingSummary;
} & Partial<ToolAttemptCounts>;

/**
 * Input-schema projection finding (e.g. `oneOf`/`anyOf` paths stripped when
 * mapping tool schemas for the AI SDK).
 */
export type SchemaProjectionFinding = {
  functionName: string;
  strippedOneOfPaths: string[];
  strippedAnyOfPaths: string[];
};

export type TestResults = {
  results: Array<TestResult>;
  testCount: number;
  passCount: number;
  errorCount: number;
  failCount: number;
  /** The extension the evals ran against (`--extension` only). */
  extension?: { id: string; name: string };
  /** Case metrics rollup; omitted when no case metrics were recorded. */
  caseMetricsSummary?: CaseMetricsSummary;
  /**
   * Local/static projection findings recorded during AI SDK tool mapping.
   * Optional so older reports remain readable. Aggregated with trajectory
   * `availableTools` projections by reporters.
   */
  schemaProjections?: SchemaProjectionFinding[];
};
