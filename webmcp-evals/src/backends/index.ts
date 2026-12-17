/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BrowserConsoleError,
  Eval,
  EvalTermination,
  LlmTokenUsage,
  TestResult,
  TestResults,
  TrajectoryStep,
} from "../types/evals.js";
import { ToolCall } from "../types/tools.js";
import { ToolRegistry } from "../evaluator/toolRegistry.js";

export type { BrowserPage } from "../evaluator/browser.js";

/**
 * Result of running a single test through the local (non-browser) path.
 *
 * `toolCalls` is the full trajectory of tool invocations the model made
 * across all agent-loop steps — in order — not just the first one. An
 * empty array means the model responded with text and no tool calls.
 *
 * `text` is the model's final natural-language response, if any.
 *
 * `steps` is the per-step trajectory — the model's own text, reasoning, tool
 * calls and tool results for each agent-loop step. Optional so a backend that
 * cannot expose it still satisfies the interface.
 *
 * `llmSteps` is the number of LLM steps that finished. A step is one request
 * to the model and the tool calls it asked for. It is 0 when the first request
 * failed.
 *
 * `tokenUsage` is the token usage summed over those steps. It is omitted
 * when the provider reports none, and never filled with zeros.
 *
 * `termination` records how the built-in agent loop ended (`"completed"`,
 * `"step-limit"`, or `"error"`). Omitted by single-shot backends on success.
 *
 * `error` is set, instead of throwing, when the model run failed, so that the
 * `llmSteps` and `tokenUsage` of the steps that finished are not lost. The
 * evaluator reports the case as an error.
 */
export type LocalEvalResult = {
  toolCalls: ToolCall[];
  text?: string;
  steps?: TrajectoryStep[];
  llmSteps: number;
  tokenUsage?: LlmTokenUsage;
  termination?: EvalTermination;
  error?: unknown;
};

/**
 * Result of running a single test against a live page. `llmSteps`,
 * `tokenUsage`, `termination`, and `error` mean what they mean in `LocalEvalResult`.
 */
export type BrowserEvalResult = {
  toolCalls: ToolCall[];
  text?: string;
  steps?: TrajectoryStep[];
  llmSteps: number;
  tokenUsage?: LlmTokenUsage;
  termination?: EvalTermination;
  browserConsoleErrors?: BrowserConsoleError[];
  error?: unknown;
};

export interface Backend {
  executeLocalEvals(test: Eval, registry: ToolRegistry): Promise<LocalEvalResult>;

  executeInBrowserEval(test: Eval, registry: ToolRegistry): Promise<BrowserEvalResult>;

  describe(): string;
}

export type RunEvent =
  | { type: "start"; total: number; message: string }
  | { type: "progress"; testCaseNumber: number; result: TestResult }
  | { type: "completed"; results: TestResults; reportFile?: string }
  | { type: "error"; message: string };

export { createBackend } from "./factory.js";
