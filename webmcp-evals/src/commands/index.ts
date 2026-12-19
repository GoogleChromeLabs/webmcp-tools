/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Command } from "commander";
import { readFile, writeFile, mkdir } from "fs/promises";
import { existsSync } from "fs";
import { resolve, basename, extname } from "path";
import { SingleBar } from "cli-progress";
import chalk from "chalk";
import Table from "cli-table3";
import open from "open";
import ora from "ora";
import type { ChromeReleaseChannel } from "puppeteer-core";
import {
  type ConfirmPolicy,
  Config,
  type ExtensionConfigOptions,
  type OpenAIApi,
  SimulationConfig,
  WebmcpConfig,
} from "../types/config.js";
import { type CaseMetricsSummary, FunctionCall, type TestResult } from "../types/evals.js";
import { Tool, ToolsSchema } from "../types/tools.js";
import {
  executeLocalEvals,
  executeInBrowserEvals,
  executeExtensionBrowserEvals,
  executeSimulations,
  executeSmokeEvals,
} from "../evaluator/index.js";
import { isTurnsEval, validateEvals } from "../evaluator/evalsLoader.js";
import type { SimulationResult, SimulationResults } from "../evaluator/simulationEvaluator.js";
import type { RubricVerdict, SimulationVerdict, VerdictEvaluator } from "../types/simulations.js";
import { rubricLabel } from "../simulate/judge.js";
import { loadSimulations } from "../simulate/loadSimulations.js";
import { renderReport, renderWebmcpReport } from "../report/report.js";
import { renderSimulationReport } from "../report/simulationReport.js";
import {
  caseMetricsHeading,
  caseMetricsSummaryItems,
  caseRunMetricsTable,
  caseRunRows,
  type CaseRunRow,
  type MetricsTable,
  toolFailureExamples,
  toolMetricsTable,
} from "../report/caseMetricsFormat.js";
import type { RunEvent } from "../evaluator/agentRunner.js";
import { matchesArgument } from "../matcher.js";
import { analyzeEvalReport, ANALYZER_MODEL_DEFAULT, formatShortTitle } from "../analyzer/index.js";
import { DEFAULT_CONFIRM_POLICY } from "../extension/index.js";
import {
  collectSchemaProjectionsFromResults,
  formatSchemaProjectionReport,
  mapToolSchemaEntriesToTools,
} from "../evaluator/mappers.js";

export interface CommandOptions {
  model: string;
  openaiApi?: OpenAIApi;
  runs: number;
  reporter: string[];
  outputDir: string;
  maxSteps?: number;
  backend?: string;
  tools?: string;
  evals?: string;
  url?: string;
  open?: boolean;
  analyze?: boolean;
  analyzerModel?: string;
  openAnalysis?: boolean;
  chromeChannel?: ChromeReleaseChannel;
  timeout?: number;
  turnTimeout?: number;
  verbose?: boolean;
  simulations?: string;
  judgeModel?: string;
  judgeType?: VerdictEvaluator;
  judgeEndpoint?: string;
  judgeThreshold?: number;
  userModel?: string;
  maxDuration?: number;
  extension?: string;
  browserUrl?: string;
  userDataDir?: string;
  headless?: boolean;
  extensionPanelPath?: string;
  confirmPolicy?: ConfirmPolicy;
  systemPrompt?: string;
  systemPromptFile?: string;
  today?: string;
  filter?: string;
  concurrency?: number;
}

/**
 * Resolves `--system-prompt` / `--system-prompt-file` into a single prompt string.
 * Rejects passing both flags together to avoid ambiguity.
 */
export async function resolveSystemPromptOption(
  opts: Pick<CommandOptions, "systemPrompt" | "systemPromptFile">,
): Promise<string | undefined> {
  if (opts.systemPrompt && opts.systemPromptFile) {
    throw new Error("Cannot specify both --system-prompt and --system-prompt-file.");
  }
  if (opts.systemPromptFile) {
    return await readFile(resolve(process.cwd(), opts.systemPromptFile), "utf-8");
  }
  return opts.systemPrompt;
}

/**
 * Filters eval or simulation cases by name. Supports either a case-insensitive
 * substring (e.g. `"lodging"`) or a regex literal (e.g. `"/^lodging-safety/"`).
 */
export function filterEvals<T extends { name?: string }>(
  tests: Array<T>,
  filter?: string,
): Array<T> {
  if (!filter) return tests;
  const regexMatch = /^\/(.+)\/([a-z]*)$/.exec(filter);
  let matcher: (name: string) => boolean;
  if (regexMatch) {
    // Strip stateful flags (`g`, `y`) so `re.test()` never advances `lastIndex` across cases.
    const flags = regexMatch[2].replace(/[gy]/g, "");
    let re: RegExp;
    try {
      re = new RegExp(regexMatch[1], flags);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid --filter regex ${JSON.stringify(filter)}: ${msg}`);
    }
    matcher = (name: string) => re.test(name);
  } else {
    const needle = filter.toLowerCase();
    matcher = (name: string) => name.toLowerCase().includes(needle);
  }
  const matched = tests.filter((t) => matcher(t.name ?? ""));
  if (matched.length === 0) {
    throw new Error(`No cases matched --filter ${JSON.stringify(filter)}.`);
  }
  return matched;
}

export function resolveExtensionCliOptions(opts: Partial<CommandOptions>): ExtensionConfigOptions {
  // An empty value (for example `--extension "$EXT"` with EXT unset) would otherwise
  // fall back to the built-in agent, which calls a model and can cost money.
  if (opts.extension !== undefined && !opts.extension.trim()) {
    throw new Error(
      "--extension needs a value: a 32-character extension ID, a manifest name, or an unpacked extension directory.",
    );
  }
  if (opts.browserUrl && opts.userDataDir) {
    throw new Error(
      "Cannot specify both --browser-url and --user-data-dir. Use --browser-url to attach to a running Chrome or --user-data-dir to launch Chrome with a persistent profile.",
    );
  }
  if (
    !opts.extension &&
    (opts.browserUrl ||
      opts.userDataDir ||
      opts.extensionPanelPath ||
      opts.headless ||
      opts.confirmPolicy ||
      opts.turnTimeout)
  ) {
    throw new Error(
      "--extension <id-or-name-or-path> is required when passing extension browser options (--browser-url, --user-data-dir, --headless, --extension-panel-path, --confirm-policy, --turn-timeout).",
    );
  }
  if (opts.browserUrl && opts.headless) {
    throw new Error(
      "--headless only applies when launching Chrome, not when attaching via --browser-url.",
    );
  }
  if (!opts.extension) {
    return {};
  }

  return {
    extension: opts.extension,
    ...(opts.browserUrl ? { browserUrl: opts.browserUrl } : {}),
    ...(opts.userDataDir ? { userDataDir: opts.userDataDir } : {}),
    ...(opts.headless ? { headless: true } : {}),
    ...(opts.extensionPanelPath ? { extensionPanelPath: opts.extensionPanelPath } : {}),
    confirmPolicy: opts.confirmPolicy ?? DEFAULT_CONFIRM_POLICY,
  };
}

/**
 * Warns when the deprecated `-b` / `--backend` flag is passed. The flag is
 * kept as a hidden no-op on `local` and `browser` so existing scripts do not
 * break; all models now run through the built-in AI SDK via `--model`.
 */
export function warnDeprecatedBackendFlag(backend?: string): void {
  if (backend === undefined) return;
  const normalized = backend.trim().toLowerCase();
  if (normalized === "gemini") {
    console.warn(
      chalk.yellow(
        "⚠ Warning: --backend is deprecated and ignored. Gemini models run through the built-in AI SDK by default (e.g. --model google:gemini-3.5-flash).",
      ),
    );
  } else if (normalized === "ollama") {
    console.warn(
      chalk.yellow(
        "⚠ Warning: --backend is deprecated and ignored. Select Ollama models with --model ollama:<model> instead (e.g. --model ollama:qwen2.5:14b).",
      ),
    );
  } else {
    console.warn(
      chalk.yellow(
        "⚠ Warning: --backend is deprecated and ignored. All models now run through the built-in AI SDK via --model.",
      ),
    );
  }
}

export async function runLocalCommand(options: CommandOptions, command?: Command): Promise<void> {
  const opts: CommandOptions = command?.optsWithGlobals ? command.optsWithGlobals() : options;

  warnDeprecatedBackendFlag(opts.backend);

  const toolsFile = opts.tools!;
  const evalsFile = opts.evals!;

  let progressBar: SingleBar | undefined;
  try {
    const systemPrompt = await resolveSystemPromptOption(opts);

    const config: Config = {
      toolSchemaFile: toolsFile,
      evalsFile,
      model: opts.model,
      ...(opts.openaiApi ? { openaiApi: opts.openaiApi } : {}),
      runs: opts.runs,
      maxSteps: opts.maxSteps,
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(opts.today ? { today: opts.today } : {}),
      ...(opts.concurrency ? { concurrency: opts.concurrency } : {}),
      outputDir: opts.outputDir,
      reporter: opts.reporter,
    };

    const toolsSchema: ToolsSchema = JSON.parse(
      await readFile(resolve(process.cwd(), toolsFile), "utf-8"),
    );
    const tools: Array<Tool> = mapToolSchemaEntriesToTools(toolsSchema.tools);

    const rawTests = JSON.parse(await readFile(resolve(process.cwd(), evalsFile), "utf-8"));
    const tests = filterEvals(validateEvals(rawTests, "local"), opts.filter);

    const reporters = opts.reporter || ["console", "html"];
    const useConsole = reporters.includes("console");
    const finalReporters =
      opts.analyze && !reporters.includes("json") ? [...reporters, "json"] : reporters;

    if (opts.analyze && !reporters.includes("json")) {
      console.log(chalk.blue("ℹ Info: JSON reporter enabled automatically for report analysis."));
    }

    if (useConsole) {
      progressBar = new SingleBar({
        format: "progress [{bar}] {percentage}% | ETA: {eta}s | {value}/{total}",
      });
    }

    const finalResults = await executeLocalEvals(tests, tools, config, (event) => {
      if (useConsole && progressBar) {
        if (event.type === "start") {
          console.log(event.message);
          progressBar.start(event.total, 0);
        } else if (event.type === "progress") {
          progressBar.update(event.testCaseNumber);
        }
      }
    });

    if (useConsole && progressBar) {
      progressBar.stop();
      printConsoleSummary(finalResults);
    }

    if (opts.analyze) {
      // Override open for outputReports so we only open the analysis markdown report (if requested)
      const { jsonPath } = await outputReports(
        config,
        finalResults,
        finalReporters,
        opts.outputDir,
        opts.open,
      );
      if (jsonPath) {
        await runAnalyzeCommand(jsonPath, opts, command);
      }
    } else {
      await outputReports(config, finalResults, finalReporters, opts.outputDir, opts.open);
    }

    // Match `browser` and `simulate`: set exit code 1 when any case fails or errors so CI can gate.
    if (finalResults.failCount > 0 || finalResults.errorCount > 0) process.exitCode = 1;
  } catch (error) {
    progressBar?.stop();
    const message = error instanceof Error ? error.message : String(error);
    console.error(`\n${chalk.red.bold("❌ Error:")} ${message}\n`);
    process.exitCode = 1;
  }
}

export function getProgressBar(ratio: number, size = 10): string {
  // Normalize ratio to [0, 1] and default NaN to 0 to prevent RangeError
  const safeRatio = isNaN(ratio) ? 0 : Math.max(0, Math.min(1, ratio));
  const filled = Math.floor(safeRatio * size);
  const empty = size - filled;
  const filledPart = chalk.cyan("━".repeat(filled));
  const emptyPart = chalk.gray.dim("─".repeat(empty));
  return `${filledPart}${emptyPart}`;
}

/** Warns about global flags that `--extension` runs ignore, so a silent no-op is not mistaken for a setting. */
export function warnIgnoredExtensionFlags(
  extOptions: ExtensionConfigOptions,
  command: Pick<Command, "getOptionValueSourceWithGlobals"> | undefined,
  extraIgnored: Array<{ key: string; flag: string }>,
): void {
  if (!extOptions.extension) return;
  const getSource = (key: string) => command?.getOptionValueSourceWithGlobals(key);
  const ignored: string[] = [];
  for (const { key, flag } of extraIgnored) {
    if (getSource(key) === "cli") ignored.push(flag);
  }
  if (getSource("maxSteps") === "cli") ignored.push("--max-steps");
  if (ignored.length > 0) {
    console.warn(
      chalk.yellow(
        `⚠ Warning: ${ignored.join(", ")} ${ignored.length === 1 ? "is" : "are"} ignored when --extension is set.`,
      ),
    );
  }
  if (extOptions.browserUrl && getSource("chromeChannel") === "cli") {
    console.warn(
      chalk.yellow(
        "⚠ Warning: --chrome-channel is ignored with --browser-url, because webmcp-evals attaches to the running Chrome instead of launching one.",
      ),
    );
  }
}

export async function runWebCommand(options: CommandOptions, command?: Command): Promise<void> {
  const opts: CommandOptions = command?.optsWithGlobals ? command.optsWithGlobals() : options;

  warnDeprecatedBackendFlag(opts.backend);

  const url = opts.url!;
  const evalsFile = opts.evals!;

  process.on("SIGINT", () => {
    console.log("\nGracefully shutting down from SIGINT (Ctrl-C)");
    process.exit(1);
  });

  try {
    const extOptions = resolveExtensionCliOptions(opts);
    warnIgnoredExtensionFlags(extOptions, command, [
      { key: "model", flag: "--model" },
      ...(!opts.analyze ? [{ key: "openaiApi", flag: "--openai-api" }] : []),
      { key: "systemPrompt", flag: "--system-prompt" },
      { key: "systemPromptFile", flag: "--system-prompt-file" },
      { key: "today", flag: "--today" },
    ]);

    const systemPrompt = extOptions.extension ? undefined : await resolveSystemPromptOption(opts);

    const config: WebmcpConfig = {
      url,
      evalsFile,
      model: extOptions.extension ? `extension:${extOptions.extension}` : opts.model,
      ...(!extOptions.extension && opts.openaiApi ? { openaiApi: opts.openaiApi } : {}),
      runs: opts.runs,
      maxSteps: opts.maxSteps,
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(!extOptions.extension && opts.today ? { today: opts.today } : {}),
      timeoutMs: opts.timeout,
      ...(opts.turnTimeout ? { turnTimeoutMs: opts.turnTimeout } : {}),
      verbose: opts.verbose,
      outputDir: opts.outputDir,
      reporter: opts.reporter,
      chromeChannel: opts.chromeChannel || "chrome-canary",
      ...extOptions,
    };

    const rawTests = JSON.parse(await readFile(resolve(process.cwd(), evalsFile), "utf-8"));
    const tests = filterEvals(validateEvals(rawTests, "browser"), opts.filter);

    if (config.extension && tests.some(isTurnsEval)) {
      throw new Error(
        'Browser "turns" cases are not supported with --extension yet. ' +
          "Run without --extension, or convert the case to legacy messages/expectedCall.",
      );
    }

    const reporters = opts.reporter || ["console", "html"];
    const useConsole = reporters.includes("console");
    const finalReporters =
      opts.analyze && !reporters.includes("json") ? [...reporters, "json"] : reporters;

    if (opts.analyze && !reporters.includes("json")) {
      console.log(chalk.blue("ℹ Info: JSON reporter enabled automatically for report analysis."));
    }

    let spinner: ReturnType<typeof ora> | undefined;
    const resultsList: any[] = [];

    if (useConsole) {
      spinner = ora({ discardStdin: false });
    }

    const onRunEvent = (event: RunEvent) => {
      if (useConsole && spinner) {
        if (event.type === "start") {
          console.log("\nRunning evals...");
          const bar = getProgressBar(0);
          const coloredPercentage = chalk.cyan("0%");
          spinner.start(
            `${bar} ${coloredPercentage}  [Run 1/${config.runs || 1}] Test Case 1/${tests.length}`,
          );
        } else if (event.type === "progress") {
          resultsList.push(event.result);
          const currentRun = event.result.runIndex || 1;
          const caseIndex = event.testCaseNumber - (currentRun - 1) * tests.length;
          const totalCases = tests.length * (config.runs || 1);
          const ratio = event.testCaseNumber / totalCases;
          const percentage = Math.round(ratio * 100);
          const bar = getProgressBar(ratio);
          const coloredPercentage = chalk.cyan(`${percentage}%`);
          spinner.text = `${bar} ${coloredPercentage}  [Run ${currentRun}/${config.runs || 1}] Test Case ${caseIndex}/${tests.length}`;
        }
      }
    };

    const finalResults = config.extension
      ? await executeExtensionBrowserEvals(tests, config, onRunEvent)
      : await executeInBrowserEvals(tests, config, onRunEvent);

    if (useConsole && spinner) {
      const finalBar = getProgressBar(1);
      const coloredPercentage = chalk.cyan("100%");
      spinner.succeed(`Evals completed! ${finalBar} ${coloredPercentage}`);
      printConsoleSummary(finalResults);
    }

    if (opts.analyze) {
      // Override open for outputReports so we only open the analysis markdown report (if requested)
      const { jsonPath } = await outputReports(
        config,
        finalResults,
        finalReporters,
        opts.outputDir,
        opts.open,
        "web",
      );
      if (jsonPath) {
        await runAnalyzeCommand(jsonPath, opts, command);
      }
    } else {
      await outputReports(config, finalResults, finalReporters, opts.outputDir, opts.open, "web");
    }

    // As in `simulate`, failed or errored cases set exit code 1 so CI can gate on the run.
    if (finalResults.failCount > 0 || finalResults.errorCount > 0) process.exitCode = 1;
  } catch (error: any) {
    console.error(`\n${chalk.red.bold("❌ Error:")} ${error.message || error}\n`);
    process.exit(1);
  }
}

export async function runSmokeCommand(options: CommandOptions, command?: Command): Promise<void> {
  const opts: CommandOptions = command?.optsWithGlobals ? command.optsWithGlobals() : options;
  const url = opts.url!;
  const evalsFile = opts.evals!;

  try {
    const rawTests = JSON.parse(await readFile(resolve(process.cwd(), evalsFile), "utf-8"));
    const tests = filterEvals(validateEvals(rawTests, "smoke"), opts.filter);
    const finalResults = await executeSmokeEvals(tests, {
      url,
      timeoutMs: opts.timeout,
      verbose: opts.verbose,
      chromeChannel: opts.chromeChannel as ChromeReleaseChannel,
    });

    console.log("\n" + chalk.bold.underline("Smoke Test Summary") + ` for ${url}` + "\n");
    const table = new Table({
      head: ["Case", "Step", "Status", "Tool", "Error"],
      style: { head: ["cyan"], border: ["grey"] },
    });
    for (const result of finalResults.results) {
      table.push([
        result.testName,
        result.stepIndex,
        result.outcome === "pass" ? chalk.green("PASS") : chalk.red("ERROR"),
        result.functionName,
        result.error || "-",
      ]);
    }
    console.log(table.toString());

    const totalSteps = finalResults.totalExpectedSteps || finalResults.results.length;
    const color = finalResults.errorCount === 0 ? chalk.green : chalk.red;
    console.log(
      `\nPassed steps: ${color(`${finalResults.passCount}/${totalSteps}`)} ` +
        `across ${finalResults.testCount} case(s).\n`,
    );
    if (finalResults.errorCount > 0) process.exitCode = 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`\n${chalk.red.bold("❌ Error:")} ${message}\n`);
    process.exitCode = 1;
  }
}

/** How wide a result summary fits in a console cell. */
const REASONING_PREVIEW_LENGTH = 64;

function formatObservedValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  return JSON.stringify(value) ?? String(value);
}

function assertionKind(result: NonNullable<SimulationResult["assertionResults"]>[number]): string {
  const expectation = result.assertion.expect;
  if ("exists" in expectation) return "exists";
  if ("count" in expectation) return "count";
  if ("text" in expectation) return "text";
  return `attribute ${expectation.attribute.name}`;
}

function summarizeResult(result: SimulationResult): string {
  const failedAssertion = result.assertionResults?.find(
    (assertion) => assertion.outcome !== "pass",
  );
  const assertionSummary = failedAssertion
    ? `DOM ${failedAssertion.assertion.selector} ${assertionKind(failedAssertion)}: expected ${formatObservedValue(failedAssertion.expected)}, got ${formatObservedValue(failedAssertion.actual)}`
    : result.assertionResults?.length
      ? `${result.assertionResults.length} DOM assertion${result.assertionResults.length === 1 ? "" : "s"} passed`
      : "-";
  const text = verdictReason(result.verdict) || result.error || assertionSummary;
  const firstLine = text.split("\n")[0].trim();
  return firstLine.length > REASONING_PREVIEW_LENGTH
    ? `${firstLine.slice(0, REASONING_PREVIEW_LENGTH - 1)}…`
    : firstLine;
}

/**
 * The one-line explanation for a single rubric: the judge's reasoning when it
 * wrote one, otherwise a decision model's calibrated probability against the
 * threshold it was compared with, otherwise the criterion itself.
 */
function featuredReason(rubric: RubricVerdict): string {
  const reasoning = rubric.reasoning?.trim();
  if (reasoning) return reasoning;
  if (rubric.probability !== undefined) {
    const threshold = rubric.threshold !== undefined ? ` >= ${rubric.threshold}` : "";
    return `${rubric.criterion} (p=${rubric.probability}${threshold})`;
  }
  return rubric.criterion;
}

/**
 * The line a reader needs to understand a verdict: the first failed rubric's
 * reasoning, or the first rubric's when everything passed. For multi-rubric
 * cases, prefixes the pass count (and failing rubric label) so console rows
 * show which rubric failed without opening the HTML report.
 */
function verdictReason(verdict: SimulationVerdict | undefined): string {
  if (!verdict || verdict.rubricResults.length === 0) return "";
  const failedIndex = verdict.rubricResults.findIndex((rubric) => !rubric.passed);
  const index = failedIndex === -1 ? 0 : failedIndex;
  const featured = verdict.rubricResults[index];
  const reason = featuredReason(featured);
  if (verdict.rubricResults.length === 1) return reason;

  const passedCount = verdict.rubricResults.filter((rubric) => rubric.passed).length;
  const totalCount = verdict.rubricResults.length;
  if (failedIndex === -1) {
    return `${passedCount}/${totalCount} rubrics passed: ${reason}`;
  }
  return `${passedCount}/${totalCount} rubrics (${rubricLabel(featured, index)}): ${reason}`;
}

const VERDICT_COLOURS = {
  pass: chalk.green,
  fail: chalk.red,
  error: chalk.yellow,
} as const;

export function generateSimulationSummaryTable(results: SimulationResults): Table.Table {
  const table = new Table({
    // "Reason" rather than "Judge's reasoning": an errored row has no judge to
    // quote, and the column carries whatever went wrong instead.
    head: ["Run", "Verdict", "Turns", "Ended by", "Reason"],
    style: { head: ["whiteBright"], border: ["grey"] },
  });

  const grouped = new Map<string, SimulationResult[]>();
  for (const result of results.results) {
    const name = result.simulation.name;
    if (!grouped.has(name)) grouped.set(name, []);
    grouped.get(name)!.push(result);
  }

  for (const [name, runs] of grouped.entries()) {
    const passes = runs.filter((run) => run.outcome === "pass").length;
    const rate = `${passes}/${runs.length}`;
    table.push([
      {
        colSpan: 5,
        content: `${chalk.bold.blue(`Simulation: ${name}`)} ${chalk.dim(`(${rate} passed)`)}`,
      },
    ]);

    for (const run of runs) {
      const colour = VERDICT_COLOURS[run.outcome];
      table.push([
        run.runIndex,
        colour(run.outcome.toUpperCase()),
        run.verdict?.turnsUsed ?? run.conversation?.turnsUsed ?? "-",
        // Neutral on purpose: a run that used its whole turn budget and still
        // achieved the goal is a pass, not a problem (ADR D6).
        chalk.dim(run.verdict?.endedBy || run.conversation?.endedBy || "-"),
        summarizeResult(run),
      ]);
    }
  }

  return table;
}

function indentMultiline(text: string, prefix: string, continuationIndent: string): string {
  const lines = text.split("\n");
  return lines
    .map((line, index) => (index === 0 ? `${prefix}${line}` : `${continuationIndent}${line}`))
    .join("\n");
}

function findMatchingRubricResult(
  rubricResults: SimulationVerdict["rubricResults"],
  label: string,
  index: number,
): SimulationVerdict["rubricResults"][number] | undefined {
  const atIndex = rubricResults[index];
  if (atIndex && rubricLabel(atIndex, index) === label) return atIndex;
  return rubricResults.find(
    (candidate, candidateIndex) => rubricLabel(candidate, candidateIndex) === label,
  );
}

/**
 * Formats per-rubric verdicts (status, criterion, full reasoning, and cited
 * evidence) for console output, plus cross-run per-rubric pass rates when a
 * simulation was judged across multiple runs. Returns an empty string when no
 * runs have rubric verdicts.
 */
export function formatSimulationRubricReport(results: SimulationResults): string {
  const grouped = new Map<string, SimulationResult[]>();
  for (const result of results.results) {
    const name = result.simulation.name;
    if (!grouped.has(name)) grouped.set(name, []);
    grouped.get(name)!.push(result);
  }

  const sections: string[] = [];
  for (const [name, runs] of grouped.entries()) {
    const judgedRuns = runs.filter((run) => run.verdict && run.verdict.rubricResults.length > 0);
    if (judgedRuns.length === 0) continue;

    const lines: string[] = [chalk.bold.blue(`Simulation: ${name}`)];

    if (judgedRuns.length > 1) {
      const rubrics =
        runs[0].simulation.rubrics.length > 0
          ? runs[0].simulation.rubrics
          : judgedRuns[0].verdict!.rubricResults;
      lines.push(chalk.dim(`  Rubric pass rates across ${judgedRuns.length} judged runs:`));
      rubrics.forEach((rubric, index) => {
        const label = rubricLabel(rubric, index);
        let passed = 0;
        let evaluated = 0;
        for (const run of judgedRuns) {
          const match = findMatchingRubricResult(run.verdict!.rubricResults, label, index);
          if (!match) continue;
          evaluated++;
          if (match.passed) passed++;
        }
        if (evaluated === 0) return;
        const rateText = `${passed}/${evaluated} passed`;
        const colouredRate = passed === evaluated ? chalk.green(rateText) : chalk.red(rateText);
        lines.push(`    [${label}] ${colouredRate} — ${rubric.criterion}`);
      });
    }

    for (const run of judgedRuns) {
      if (runs.length > 1) {
        lines.push(chalk.dim(`  Run #${run.runIndex}/${runs.length}:`));
      }
      const baseIndent = runs.length > 1 ? "    " : "  ";
      const detailIndent = `${baseIndent}  `;
      run.verdict!.rubricResults.forEach((rubric, index) => {
        const badge = rubric.passed ? chalk.green("PASS") : chalk.red("FAIL");
        const label = rubricLabel(rubric, index);
        lines.push(`${baseIndent}${badge} [${label}] ${rubric.criterion}`);
        const reasoning = rubric.reasoning?.trim();
        if (reasoning) {
          lines.push(
            indentMultiline(reasoning, `${detailIndent}Reasoning: `, `${detailIndent}           `),
          );
        }
        const evidence = rubric.evidence
          ?.map((item) => item.trim())
          .filter((item) => item.length > 0);
        if (evidence?.length) {
          lines.push(`${detailIndent}Evidence:`);
          for (const item of evidence) {
            lines.push(indentMultiline(item, `${detailIndent}  - `, `${detailIndent}    `));
          }
        }
      });
    }

    sections.push(lines.join("\n"));
  }

  if (sections.length === 0) return "";
  return `${chalk.bold("Rubric details")}\n${sections.join("\n\n")}`;
}

export function printSimulationSummary(results: SimulationResults, url: string): void {
  console.log("\n" + chalk.bold.underline("Simulation summary") + ` for ${url}` + "\n");
  console.log(generateSimulationSummaryTable(results).toString());

  const total = results.results.length;
  const colour =
    results.passCount === total ? chalk.green : results.passCount === 0 ? chalk.red : chalk.yellow;
  const rate = total > 0 ? ((results.passCount / total) * 100).toFixed(1) : "0.0";
  console.log(
    `\nPassed: ${colour(`${results.passCount}/${total}`)} (${rate}%) ` +
      `across ${results.simulationCount} simulation(s)` +
      (results.errorCount > 0 ? chalk.yellow(` — ${results.errorCount} ended with errors`) : "") +
      "\n",
  );

  const rubricDetails = formatSimulationRubricReport(results);
  if (rubricDetails) {
    console.log(rubricDetails);
    console.log("");
  }

  if (results.caseMetricsSummary) {
    console.log(
      formatCaseMetricsReport(
        results.caseMetricsSummary,
        caseRunRows(results.results, (result) => result.simulation.name),
      ),
    );
    console.log("");
  }

  printSchemaProjectionDiagnostics(results);
}

export async function runSimulateCommand(
  options: CommandOptions,
  command?: Command,
): Promise<void> {
  const opts: CommandOptions = command?.optsWithGlobals ? command.optsWithGlobals() : options;
  const url = opts.url!;
  const simulationsFile = opts.simulations!;

  try {
    const extOptions = resolveExtensionCliOptions(opts);
    // Validate the whole file before launching a browser, as `smoke` does: a
    // typo in the last case should not cost a full run of the earlier ones.
    const rawSimulations = await loadSimulations(simulationsFile);
    const simulations = filterEvals(rawSimulations, opts.filter);

    const needsUserModel = simulations.some((s) => s.userScenario !== undefined);
    const needsJudgeModel = simulations.some((s) => s.rubrics.length > 0);
    // With --extension, --model is only the default for the simulated user's model.
    const modelUnused = Boolean(opts.userModel) || !needsUserModel;
    const openaiApiUnused = !needsUserModel && !needsJudgeModel && !opts.analyze;
    warnIgnoredExtensionFlags(extOptions, command, [
      ...(modelUnused ? [{ key: "model", flag: "--model" }] : []),
      ...(openaiApiUnused ? [{ key: "openaiApi", flag: "--openai-api" }] : []),
      { key: "systemPrompt", flag: "--system-prompt" },
      { key: "systemPromptFile", flag: "--system-prompt-file" },
      { key: "today", flag: "--today" },
    ]);

    // A decision model judges over HTTP, so it needs an endpoint rather than a
    // judge model. The endpoint may also come from the environment, so a suite
    // does not have to repeat it on every run. Only a suite that actually has
    // rubrics needs a judge, so an assertion-only run is left alone.
    const judgeType: VerdictEvaluator = opts.judgeType ?? "llm";
    const judgeEndpoint = opts.judgeEndpoint ?? process.env.WEBMCP_JUDGE_ENDPOINT;
    if (
      judgeType === "decision-model" &&
      simulations.some((simulation) => simulation.rubrics.length > 0) &&
      !judgeEndpoint
    ) {
      throw new Error(
        "--judge-type decision-model needs --judge-endpoint (or WEBMCP_JUDGE_ENDPOINT in the environment).",
      );
    }

    const systemPrompt = extOptions.extension ? undefined : await resolveSystemPromptOption(opts);
    const config: SimulationConfig = {
      url,
      simulationsFile,
      model: opts.model,
      ...(opts.openaiApi ? { openaiApi: opts.openaiApi } : {}),
      judgeType,
      ...(opts.judgeModel ? { judgeModel: opts.judgeModel } : {}),
      ...(judgeEndpoint ? { judgeEndpoint } : {}),
      ...(opts.judgeThreshold !== undefined ? { judgeThreshold: opts.judgeThreshold } : {}),
      ...(opts.userModel ? { userModel: opts.userModel } : {}),
      runs: opts.runs,
      maxSteps: opts.maxSteps,
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(!extOptions.extension && opts.today ? { today: opts.today } : {}),
      maxDurationMs: opts.maxDuration,
      timeoutMs: opts.timeout,
      verbose: opts.verbose,
      outputDir: opts.outputDir,
      reporter: opts.reporter,
      chromeChannel: (opts.chromeChannel as ChromeReleaseChannel) || "chrome-canary",
      ...extOptions,
    };

    const reporters = opts.reporter || ["console", "html"];
    const useConsole = reporters.includes("console");
    const finalReporters =
      opts.analyze && !reporters.includes("json") ? [...reporters, "json"] : reporters;

    if (opts.analyze && !reporters.includes("json")) {
      console.log(chalk.blue("ℹ Info: JSON reporter enabled automatically for report analysis."));
    }

    let spinner: ReturnType<typeof ora> | undefined;
    if (useConsole) spinner = ora({ discardStdin: false });

    const results = await executeSimulations(simulations, config, (event) => {
      if (!useConsole || !spinner) return;
      if (event.type === "start") {
        console.log(`\n${event.message}...`);
        spinner.start(`${getProgressBar(0)} ${chalk.cyan("0%")}  Simulation 1/${event.total}`);
      } else if (event.type === "progress") {
        const total = simulations.length * (config.runs || 1);
        const ratio = event.simulationNumber / total;
        spinner.text =
          `${getProgressBar(ratio)} ${chalk.cyan(`${Math.round(ratio * 100)}%`)}  ` +
          `Simulation ${event.simulationNumber}/${total}`;
      }
    });

    if (useConsole && spinner) {
      spinner.succeed(`Simulations completed! ${getProgressBar(1)} ${chalk.cyan("100%")}`);
      printSimulationSummary(results, url);
    }

    const { jsonPath } = await outputReports(
      config,
      results,
      finalReporters,
      opts.outputDir,
      opts.open,
      "simulation",
    );

    if (opts.analyze && jsonPath) {
      await runAnalyzeCommand(jsonPath, opts, command);
    }

    // A case that never reached a verdict is not a pass, so it counts against
    // the exit code just as a failure does.
    if (results.failCount > 0 || results.errorCount > 0) process.exitCode = 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`\n${chalk.red.bold("❌ Error:")} ${message}\n`);
    process.exitCode = 1;
  }
}

function getFailReasonDetail(res: any): string {
  if (typeof res.failureReason === "string" && res.failureReason.trim()) {
    return res.failureReason;
  }
  // A step without a call has a `{ text }` or `{ missing }` response, not `null`.
  if (!res.response?.functionName) return "No tool called";

  const expected = res.test.expectedCall?.[0] as FunctionCall | undefined;
  if (!expected) return "Unexpected tool call";

  if (expected.functionName !== res.response.functionName) {
    return `Function mismatch (expected "${expected.functionName}", got "${res.response.functionName}")`;
  }

  if (expected.arguments != null && !matchesArgument(expected.arguments, res.response.args)) {
    return "Arguments mismatch";
  }

  if (expected.result !== undefined && !matchesArgument(expected.result, res.response.result)) {
    const expStr =
      typeof expected.result === "object"
        ? JSON.stringify(expected.result)
        : String(expected.result);
    const actStr =
      typeof res.response.result === "object"
        ? JSON.stringify(res.response.result)
        : String(res.response.result ?? null);
    const truncatedAct = actStr.length > 40 ? actStr.slice(0, 37) + "..." : actStr;
    return `Result mismatch: expected "${expStr}", got "${truncatedAct}"`;
  }

  return "Failed";
}

function getFailureDetail(res: any): string {
  if (res.outcome === "pass") return "-";
  if (res.outcome === "error") {
    const firstLine = typeof res.error === "string" ? res.error.split("\n")[0].trim() : "";
    if (!firstLine) return "Execution error";
    return firstLine.length > 60 ? `${firstLine.slice(0, 57)}...` : firstLine;
  }
  const detail = getFailReasonDetail(res);
  return res.termination === "step-limit" ? `${detail} (step-limit)` : detail;
}

export function generateConsoleSummaryTable(finalResults: any): Table.Table {
  const table = new Table({
    head: ["Step", "Status", "Expected Function", "Actual Function", "Details"],
    style: {
      head: ["whiteBright"],
      border: ["grey"],
    },
  });

  // Group by testName, then by runIndex
  const groupedResults = new Map<string, Map<number, any[]>>();
  for (const res of finalResults.results) {
    const run = res.runIndex || 1;
    const name = res.test.name || "Unnamed Test";
    if (!groupedResults.has(name)) {
      groupedResults.set(name, new Map<number, any[]>());
    }
    const testMap = groupedResults.get(name)!;
    if (!testMap.has(run)) {
      testMap.set(run, []);
    }
    testMap.get(run)!.push(res);
  }

  for (const [testName, runs] of groupedResults.entries()) {
    // Add overarching row for Test Case
    table.push([{ colSpan: 4, content: chalk.bold.blue(`Test Case: ${testName}`) }]);

    for (const [runIndex, steps] of runs.entries()) {
      // Add a grouping header row for the Run
      table.push([{ colSpan: 4, content: chalk.bold.magenta(` • [Run ${runIndex}]`) }]);

      for (const res of steps) {
        const passed = res.outcome === "pass";
        const stepLabel =
          res.turnIndex !== undefined ? `T${res.turnIndex} · ${res.stepIndex}` : res.stepIndex;
        table.push([
          stepLabel,
          passed ? chalk.green("PASS") : chalk.red(res.outcome.toUpperCase()),
          (res.test.expectedCall?.[0] as FunctionCall)?.functionName || "-",
          res.response?.functionName || "-",
          getFailureDetail(res),
        ]);
      }
    }
  }

  return table;
}

/** Keeps one tool failure on one console line. */
const FAILURE_PREVIEW_LENGTH = 160;

function toConsoleTable(table: MetricsTable): string {
  const consoleTable = new Table({
    head: table.headers,
    style: { head: ["whiteBright"], border: ["grey"] },
  });
  consoleTable.push(...table.rows);
  return consoleTable.toString();
}

/**
 * The case metrics printed under a summary table: the rollup, one row per case
 * run, and one row per tool. Each part appears only when the run measured it,
 * so `local`, which has no page, prints no tool table.
 */
export function formatCaseMetricsReport(
  summary: CaseMetricsSummary,
  caseRuns: readonly CaseRunRow[],
): string {
  const lines = [
    `${chalk.bold(caseMetricsHeading(summary))} (per case run)`,
    ...caseMetricsSummaryItems(summary).map((item) => chalk.dim(`  ${item.label}: ${item.value}`)),
  ];
  if (caseRuns.length > 0) {
    lines.push("", toConsoleTable(caseRunMetricsTable(caseRuns)));
  }
  const toolTable = toolMetricsTable(summary);
  if (toolTable.rows.length > 0) {
    lines.push("", chalk.bold("Tool metrics"), toConsoleTable(toolTable));
  }
  const failures = toolFailureExamples(summary);
  if (failures.length > 0) {
    lines.push("", chalk.bold("Failed tool calls, one example per tool"));
    for (const { label, value } of failures) {
      const firstLine = value.split("\n")[0].trim();
      const preview =
        firstLine.length > FAILURE_PREVIEW_LENGTH
          ? `${firstLine.slice(0, FAILURE_PREVIEW_LENGTH - 1)}…`
          : firstLine;
      lines.push(chalk.dim(`  ${label}: ${preview}`));
    }
  }
  return lines.join("\n");
}

function printSchemaProjectionDiagnostics(
  finalResults: Parameters<typeof collectSchemaProjectionsFromResults>[0],
): void {
  const projectionLines = formatSchemaProjectionReport(
    collectSchemaProjectionsFromResults(finalResults),
  );
  if (projectionLines.length > 0) {
    console.log(
      chalk.bold("Schema projection diagnostics") + " (oneOf/anyOf stripped for provider)",
    );
    for (const line of projectionLines) {
      console.log(chalk.dim(`  ${line}`));
    }
    console.log("");
  }
}

export function printConsoleSummary(finalResults: any): void {
  console.log("\n" + chalk.bold.underline("Evaluation summary") + "\n");
  const table = generateConsoleSummaryTable(finalResults);
  console.log(table.toString());

  const totalSteps = finalResults.results.length;
  const passRate =
    totalSteps > 0 ? ((finalResults.passCount / totalSteps) * 100).toFixed(1) : "0.0";
  const color =
    finalResults.passCount === totalSteps
      ? chalk.green
      : finalResults.passCount === 0
        ? chalk.red
        : chalk.yellow;
  console.log(
    `\nPass count (steps): ${color(`${finalResults.passCount}/${totalSteps}`)} (${passRate}%)\n`,
  );

  const summary: CaseMetricsSummary | undefined = finalResults.caseMetricsSummary;
  if (summary) {
    const caseRuns = caseRunRows(
      finalResults.results as TestResult[],
      (result) => result.test.name || "Unnamed Test",
    );
    console.log(formatCaseMetricsReport(summary, caseRuns));
    console.log("");
  }

  printSchemaProjectionDiagnostics(finalResults);
}

async function outputReports(
  config: any,
  finalResults: any,
  reporters: string[],
  outputDir: string = ".evals",
  shouldOpen: boolean = false,
  // Was a boolean `isWeb` until `simulate` arrived and made it a third case.
  renderer: "local" | "web" | "simulation" = "local",
): Promise<{ htmlPath?: string; jsonPath?: string }> {
  if (reporters.includes("html") || reporters.includes("json")) {
    await mkdir(resolve(process.cwd(), outputDir), { recursive: true });
  }

  const timestamp = Date.now();
  let htmlPath: string | undefined;
  let jsonPath: string | undefined;

  if (reporters.includes("html")) {
    const reportHtml =
      renderer === "simulation"
        ? renderSimulationReport(config, finalResults)
        : renderer === "web"
          ? renderWebmcpReport(config, finalResults)
          : renderReport(config, finalResults);
    htmlPath = resolve(process.cwd(), outputDir, `report-${timestamp}.html`);
    await writeFile(htmlPath, reportHtml);
    console.log(`HTML report saved to ${htmlPath}`);
  }

  if (reporters.includes("json")) {
    jsonPath = resolve(process.cwd(), outputDir, `report-${timestamp}.json`);
    await writeFile(jsonPath, JSON.stringify({ config, results: finalResults }, null, 2));
    console.log(`JSON report saved to ${jsonPath}`);
  }

  if (shouldOpen && htmlPath) {
    await open(htmlPath);
  }

  return { htmlPath, jsonPath };
}

function getUniqueOutputPath(dir: string, base: string): string {
  let candidate = resolve(dir, `${base}-analysis.md`);
  if (!existsSync(candidate)) {
    return candidate;
  }
  let index = 1;
  while (true) {
    candidate = resolve(dir, `${base}-analysis-${index}.md`);
    if (!existsSync(candidate)) {
      return candidate;
    }
    index++;
  }
}

export async function runAnalyzeCommand(
  reportPath: string,
  options: CommandOptions,
  command?: Command,
): Promise<void> {
  const isAnalyzeCommand = command?.name() === "analyze";
  const localOpts = isAnalyzeCommand ? command.opts() : {};
  const globalOpts = command?.optsWithGlobals ? command.optsWithGlobals() : options;

  const config: Config = {
    toolSchemaFile: "",
    evalsFile: "",
    model: localOpts.model || globalOpts.analyzerModel || ANALYZER_MODEL_DEFAULT,
    ...(globalOpts.openaiApi ? { openaiApi: globalOpts.openaiApi } : {}),
    runs: globalOpts.runs,
    outputDir: globalOpts.outputDir,
    reporter: globalOpts.reporter,
  };

  const spinner = ora({ discardStdin: false });
  spinner.start("Analyzing evals report...");

  try {
    const analysisText = await analyzeEvalReport(reportPath, config);
    spinner.stop();

    const outputDir = globalOpts.outputDir || ".evals";
    await mkdir(resolve(process.cwd(), outputDir), { recursive: true });

    // Determine output filename matching the input report filename
    const base = formatShortTitle(basename(reportPath, extname(reportPath)));
    const outputPath = getUniqueOutputPath(resolve(process.cwd(), outputDir), base);

    await writeFile(outputPath, analysisText, "utf-8");

    console.log(`\n${chalk.green.bold("📝 Analysis Report Completed:")}`);
    console.log(`Saved to: ${outputPath}\n`);

    if (localOpts.open || globalOpts.openAnalysis) {
      try {
        await open(outputPath, { app: { name: "google chrome" } });
      } catch {
        await open(outputPath);
      }
    }

    // Log a brief snippet of the summary to console
    const summaryLines = analysisText.split("\n").slice(0, 15).join("\n");
    console.log(summaryLines);
    console.log("\n...\n");
  } catch (error: any) {
    spinner.stop();
    console.error(`\n${chalk.red.bold("❌ Error:")} ${error.message || error}\n`);
    process.exit(1);
  }
}
