/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChromeReleaseChannel } from "puppeteer-core";
import type { VerdictEvaluator } from "./simulations.js";

export type OpenAIApi = "chat-completions" | "responses";

export type Config = {
  toolSchemaFile: string;
  evalsFile: string;
  backend: string;
  provider?: string;
  model: string;
  /** OpenAI API transport for `openai:` models (`"chat-completions"` default, or `"responses"`). */
  openaiApi?: OpenAIApi;
  debug?: boolean;
  runs?: number;
  // Upper bound on the built-in agent loop's step count (`local` defaults to 6,
  // `browser` defaults to 20). Larger values let longer trajectories complete;
  // smaller values cap runaway loops.
  maxSteps?: number;
  /** Custom system prompt text (replaces default SYSTEM_PROMPT when set). */
  systemPrompt?: string;
  /** Override the date injected into the default system prompt (e.g. `"2026-09-30"`). */
  today?: string;
  /** Number of test cases to execute concurrently in `local` mode (default: 1). */
  concurrency?: number;
  outputDir?: string;
  reporter?: string[];
  chromeChannel?: ChromeReleaseChannel;
};

export type ConfirmPolicy = "allow-once" | "always-allow" | "deny" | "none";

/**
 * Shared options for evaluating a website's WebMCP tools against an external
 * Chrome MV3 agent extension (`--extension`) instead of the built-in Node.js
 * agent in `browser` and `simulate` commands.
 */
export type ExtensionConfigOptions = {
  /**
   * Installed extension identifier (32-char Chrome extension ID or manifest
   * `name`) or path to an unpacked extension directory containing `manifest.json`.
   */
  extension?: string;
  /**
   * Remote debugging HTTP URL or WebSocket endpoint of an already-running
   * Chrome instance (e.g. `http://127.0.0.1:9222`). Leaves the browser open on exit.
   */
  browserUrl?: string;
  /**
   * Persistent Chrome profile directory where the extension is already
   * installed and configured.
   */
  userDataDir?: string;
  /**
   * Explicit headless override when launching Chrome. When omitted in extension
   * mode, launches headed if a GUI display is available and headless otherwise.
   */
  headless?: boolean;
  /**
   * Relative HTML path of the extension's side panel or UI page inside
   * `chrome-extension://<id>/` (defaults to manifest `side_panel.default_path`,
   * then `sidepanel/index.html`).
   */
  extensionPanelPath?: string;
  /**
   * Policy for tool confirmation prompts surfaced in the extension UI
   * (`allow-once` by default).
   */
  confirmPolicy?: ConfirmPolicy;
};

export type WebmcpConfig = ExtensionConfigOptions & {
  url: string;
  evalsFile: string;
  backend: string;
  provider?: string;
  model: string;
  /** OpenAI API transport for `openai:` models (`"chat-completions"` default, or `"responses"`). */
  openaiApi?: OpenAIApi;
  debug?: boolean;
  runs?: number;
  maxSteps?: number;
  /** Custom system prompt text (replaces default SYSTEM_PROMPT when set). */
  systemPrompt?: string;
  /** Override the date injected into the default system prompt (e.g. `"2026-09-30"`). */
  today?: string;
  /** Timeout for each page navigation, extension panel readiness wait, and setup tool call. */
  timeoutMs?: number;
  /** Maximum time to wait for the extension to finish one turn (`--extension` only). */
  turnTimeoutMs?: number;
  verbose?: boolean;
  outputDir?: string;
  reporter?: string[];
  chromeChannel?: ChromeReleaseChannel;
};

/**
 * Configuration for the `simulate` command. Up to three models may be in play:
 * the built-in agent driving the page's WebMCP tools (unless `--extension`
 * delegates agent turns to a Chrome extension), the optional simulated user,
 * and the optional judge.
 */
export type SimulationConfig = ExtensionConfigOptions & {
  url: string;
  simulationsFile: string;
  provider?: string;
  /** Model for the built-in agent. Also the default for cases that use a simulated user. */
  model: string;
  /** OpenAI API transport for `openai:` models (`"chat-completions"` default, or `"responses"`). */
  openaiApi?: OpenAIApi;
  /** Defaults to the analyzer's model, not to the agent's: a model should not
   * grade itself, and the judge's job is closer to the analyzer's than to the
   * agent's. */
  judgeModel?: string;
  /** Model used only by cases with `userScenario`. */
  userModel?: string;
  /**
   * How cases with `rubrics` are graded. `"llm"` (default) runs the generative
   * judge and reports per-rubric reasoning and evidence; `"decision-model"`
   * posts the transcript to `judgeEndpoint` and reports a calibrated
   * probability per rubric instead. Overall aggregation is identical either
   * way: the case passes only when every rubric passes.
   */
  judgeType?: VerdictEvaluator;
  /** Decision-model HTTP endpoint. Required when `judgeType` is `"decision-model"`. */
  judgeEndpoint?: string;
  /** Probability at or above which a rubric passes a decision-model judge (default: 0.5). */
  judgeThreshold?: number;
  runs?: number;
  /** Cap on the agent's tool-calling steps within one turn. */
  maxSteps?: number;
  /** Custom system prompt text for the built-in agent (replaces default SYSTEM_PROMPT). */
  systemPrompt?: string;
  /** Override the date injected into the default agent system prompt (e.g. `"2026-09-30"`). */
  today?: string;
  /**
   * Wall-clock budget applied to cases that do not state their own. A case's
   * `maxDurationMs` always wins. There is no CLI equivalent for `maxTurns`,
   * which is an optional case-specific limit for simulated-user conversations
   * and defaults to one turn when omitted. Direct-message cases are always
   * single-turn and cannot set it.
   */
  maxDurationMs?: number;
  /** Per-operation timeout for `setup`, page navigation, extension panel readiness, and the LLM judge. */
  timeoutMs?: number;
  debug?: boolean;
  verbose?: boolean;
  outputDir?: string;
  reporter?: string[];
  chromeChannel?: ChromeReleaseChannel;
};
