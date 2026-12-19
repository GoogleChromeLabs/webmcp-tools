#!/usr/bin/env node

/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createRequire } from "node:module";
import { Command, InvalidArgumentError, Option } from "commander";
import dotenv from "dotenv";
import {
  runLocalCommand,
  runWebCommand,
  runSimulateCommand,
  runSmokeCommand,
  runAnalyzeCommand,
} from "../commands/index.js";
import { parseOpenAIApi } from "../evaluator/models.js";
import type { ConfirmPolicy, OpenAIApi } from "../types/config.js";
import type { VerdictEvaluator } from "../types/simulations.js";

const require = createRequire(import.meta.url);
const pkg = require("../../package.json");

dotenv.config({ quiet: true });

const program = new Command();

function positiveInteger(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new InvalidArgumentError("Expected a positive integer.");
  }
  return parsed;
}

const VALID_CONFIRM_POLICIES: ReadonlySet<ConfirmPolicy> = new Set([
  "allow-once",
  "always-allow",
  "deny",
  "none",
]);

function parseConfirmPolicy(value: string): ConfirmPolicy {
  const normalized = value.trim().toLowerCase() as ConfirmPolicy;
  if (!VALID_CONFIRM_POLICIES.has(normalized)) {
    throw new InvalidArgumentError(
      'Expected one of: "allow-once", "always-allow", "deny", "none".',
    );
  }
  return normalized;
}

const VALID_JUDGE_TYPES: ReadonlySet<VerdictEvaluator> = new Set(["llm", "decision-model"]);

function parseJudgeType(value: string): VerdictEvaluator {
  const normalized = value.trim().toLowerCase() as VerdictEvaluator;
  if (!VALID_JUDGE_TYPES.has(normalized)) {
    throw new InvalidArgumentError('Expected one of: "llm", "decision-model".');
  }
  return normalized;
}

function unitInterval(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    throw new InvalidArgumentError("Expected a number between 0 and 1.");
  }
  return parsed;
}

function parseOpenAIApiOption(value: string): OpenAIApi {
  try {
    return parseOpenAIApi(value);
  } catch {
    throw new InvalidArgumentError('Expected one of: "chat-completions", "responses".');
  }
}

function addExtensionOptions(command: Command): Command {
  return command
    .option(
      "--extension <id-or-name-or-path>",
      "Evaluate WebMCP tools against an installed Chrome extension (by 32-char ID or manifest name) or unpacked directory instead of the built-in agent",
    )
    .option(
      "--browser-url <url>",
      "Attach to an already-running Chrome remote debugging HTTP URL or WebSocket endpoint (leaves Chrome open on exit)",
    )
    .option(
      "--user-data-dir <path>",
      "Persistent Chrome profile directory where the target extension is pre-installed and configured",
    )
    .option(
      "--headless",
      "Force headless Chrome when launching with --extension (default: headless only on Linux without a display)",
    )
    .option(
      "--extension-panel-path <path>",
      "Relative HTML path inside chrome-extension://<id>/ for the extension side panel (default: the manifest's side_panel.default_path, then sidepanel/index.html)",
    )
    .option(
      "--confirm-policy <policy>",
      "How to answer tool permission prompts in the extension: allow-once (default), always-allow, deny, or none (leave prompts for a human to answer, up to the turn timeout)",
      parseConfirmPolicy,
    );
}

program
  .name("webmcp-evals")
  .description("Evaluation framework and CLI for WebMCP tools and agentic workflows")
  .version(pkg.version);

// Global options shared across commands
program
  .option("-m, --model <model>", "Model identifier", "gemini-3.5-flash")
  .option(
    "--openai-api <transport>",
    "OpenAI API transport for openai: models: chat-completions (default) or responses (env: WEBMCP_EVALS_OPENAI_API)",
    parseOpenAIApiOption,
  )
  .option("-r, --runs <number>", "Number of runs per test case", (v) => parseInt(v, 10), 1)
  .option("--max-steps <number>", "Maximum agent step count", (v) => parseInt(v, 10))
  .option("--reporter <reporters...>", "Reporters to use (console, json, html)", [
    "console",
    "html",
  ])
  .option("-o, --output-dir <path>", "Directory for reports", ".evals")
  .option("--analyzer-model <model>", "Model identifier for report analysis", "gemini-3.5-flash")
  .option(
    "--open-analysis",
    "Automatically open the analysis markdown report upon completion",
    false,
  )
  .option(
    "--chrome-channel <channel>",
    "Chrome browser channel (chrome, chrome-beta, chrome-canary, chrome-dev)",
    "chrome-canary",
  );

function deprecatedBackendOption(): Option {
  return new Option(
    "-b, --backend <backend>",
    "Deprecated no-op flag; all models now run through the built-in AI SDK via --model",
  ).hideHelp();
}

// Command: run static file evals
program
  .command("local")
  .description("Run evals against a static JSON tool schema definition file")
  .addOption(deprecatedBackendOption())
  .requiredOption("-t, --tools <path>", "Path to tool schema JSON file")
  .requiredOption("-e, --evals <path>", "Path to evals test suite JSON file")
  .option("--system-prompt <text>", "Custom system prompt text replacing the default prompt")
  .option("--system-prompt-file <path>", "Path to a file containing a custom system prompt")
  .option("--today <date>", "Override the date injected into the system prompt (e.g. 2026-09-30)")
  .option(
    "--filter <pattern>",
    "Only run cases whose name matches a substring or /regex/flags pattern",
  )
  .option(
    "-c, --concurrency <number>",
    "Number of test cases to execute concurrently",
    positiveInteger,
    1,
  )
  .option("--open", "Automatically open the HTML report in browser upon completion", false)
  .option("--analyze", "Automatically run LLM report analysis upon completion", false)
  .action(runLocalCommand);

// Command: run live browser evals
addExtensionOptions(
  program
    .command("browser")
    .description("Run evals live against WebMCP tools exposed on a web page via Puppeteer")
    .addOption(deprecatedBackendOption())
    .requiredOption("-u, --url <url>", "Target web page URL")
    .requiredOption("-e, --evals <path>", "Path to evals test suite JSON file")
    .option("--system-prompt <text>", "Custom system prompt text replacing the default prompt")
    .option("--system-prompt-file <path>", "Path to a file containing a custom system prompt")
    .option("--today <date>", "Override the date injected into the system prompt (e.g. 2026-09-30)")
    .option(
      "--filter <pattern>",
      "Only run cases whose name matches a substring or /regex/flags pattern",
    )
    .option(
      "--timeout <milliseconds>",
      "Timeout per page navigation, extension panel readiness, or setup step",
      positiveInteger,
      30000,
    )
    .option(
      "--turn-timeout <milliseconds>",
      "Maximum time to wait for the extension to finish one turn (with --extension; default: 120000)",
      positiveInteger,
    )
    .option("-v, --verbose", "Print live page and turn logs", false)
    .option("--open", "Automatically open the HTML report in browser upon completion", false)
    .option("--analyze", "Automatically run LLM report analysis upon completion", false),
).action(runWebCommand);

// Command: run deterministic browser smoke tests without an LLM
program
  .command("smoke")
  .description("Execute concrete expected tool calls against a live WebMCP page")
  .requiredOption("-u, --url <url>", "Target web page URL")
  .requiredOption("-e, --evals <path>", "Path to evals test suite JSON file")
  .option(
    "--filter <pattern>",
    "Only run cases whose name matches a substring or /regex/flags pattern",
  )
  .option("--timeout <milliseconds>", "Timeout per navigation or tool step", positiveInteger, 30000)
  .option("-v, --verbose", "Print live step-by-step navigation and tool call logs", false)
  .action(runSmokeCommand);

// Command: run goal-oriented simulations against a live WebMCP page
addExtensionOptions(
  program
    .command("simulate")
    .description(
      "Run goal-oriented simulations and check the final state with DOM assertions, an LLM judge, or both",
    )
    .requiredOption("-u, --url <url>", "Target web page URL")
    .requiredOption("-s, --simulations <path>", "Path to simulations JSON file")
    .option(
      "--system-prompt <text>",
      "Custom system prompt text for the built-in agent replacing the default prompt",
    )
    .option(
      "--system-prompt-file <path>",
      "Path to a file containing a custom system prompt for the built-in agent",
    )
    .option(
      "--today <date>",
      "Override the date injected into the built-in agent system prompt (e.g. 2026-09-30)",
    )
    .option(
      "--filter <pattern>",
      "Only run simulations whose name matches a substring or /regex/flags pattern",
    )
    .option(
      "--judge-model <model>",
      "Model identifier for the judge (defaults to the analyzer model, so the agent does not grade itself)",
    )
    .option(
      "--judge-type <type>",
      'How cases with rubrics are graded: "llm" (default, generative reasoning + evidence) or "decision-model" (fast, calibrated probabilities)',
      parseJudgeType,
      "llm",
    )
    .option(
      "--judge-endpoint <url>",
      "HTTP endpoint for the decision-model judge (required with --judge-type decision-model; falls back to WEBMCP_JUDGE_ENDPOINT)",
    )
    .option(
      "--judge-threshold <number>",
      "Probability a rubric must reach to pass under a decision-model judge, 0-1",
      unitInterval,
      0.5,
    )
    .option("--user-model <model>", "Model identifier for the simulated user (defaults to --model)")
    .option(
      "--max-duration <milliseconds>",
      "Wall-clock budget for the conversation of a case that omits maxDurationMs (including extension turns)",
      positiveInteger,
      300000,
    )
    .option(
      "--timeout <milliseconds>",
      "Timeout per-operation limit for navigation, extension panel readiness, setup tool calls, and the judge request",
      positiveInteger,
      30000,
    )
    .option("--open", "Automatically open the HTML report in browser upon completion", false)
    .option("--analyze", "Automatically run LLM report analysis upon completion", false)
    .option("-v, --verbose", "Print live page and turn logs", false),
).action(runSimulateCommand);

// Command: analyze evaluation report using an LLM
program
  .command("analyze")
  .description(
    "Analyze an evaluation JSON report using an LLM to identify root causes and hypotheses for eval failures",
  )
  .argument("<report-path>", "Path to the JSON report file (e.g. .evals/report-*.json)")
  .option("-m, --model <model>", "Model identifier for the analyzer (defaults to gemini-3.5-flash)")
  .option("--open", "Automatically open the analysis markdown report upon completion", false)
  .action(runAnalyzeCommand);

program.parse(process.argv);
