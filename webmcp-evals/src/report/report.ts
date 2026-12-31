/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Config, WebmcpConfig } from "../types/config.js";
import {
  BrowserConsoleError,
  CaseMetricsSummary,
  CaseRunMetrics,
  EvalTermination,
  FunctionCall,
  Message,
  TestResult,
  TestResults,
  ToolCallOutcome,
} from "../types/evals.js";
import { DEFAULT_CONFIRM_POLICY, describeExtensionBrowser } from "../extension/contract.js";
import {
  collectSchemaProjectionSummaries,
  collectSchemaProjectionsFromResults,
  formatSchemaProjectionDetails,
  formatSchemaProjectionReport,
} from "../evaluator/mappers.js";
import { matchesArgument } from "../matcher.js";
import { sortObjectKeys } from "../utils.js";
import {
  caseMetricsHeading,
  caseMetricsNotes,
  caseMetricsSummaryItems,
  caseRunMetricsItems,
  formatToolAttemptOutcome,
  type MetricsTable,
  toolFailureExamples,
  toolMetricsTable,
} from "./caseMetricsFormat.js";

export function escapeHtml(str: string | null | undefined): string {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export function getDetailedTimestamp(date: Date = new Date()): string {
  return date.toLocaleString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  });
}

export function getCompactTimestamp(date: Date = new Date()): string {
  return date.toLocaleTimeString("en-US");
}

export function renderReport(config: Config, testResults: TestResults): string {
  const detailedTimestamp = getDetailedTimestamp();
  const compactTimestamp = getCompactTimestamp();

  return `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>WebMCP Evals Results ${compactTimestamp}</title>
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
    <script src="https://cdn.tailwindcss.com"></script>
    <script>
      tailwind.config = {
        theme: {
          extend: {
            fontFamily: {
              sans: ['Inter', 'sans-serif'],
            }
          }
        }
      }
    </script>
</head>
<body class="bg-slate-50 text-slate-900 font-sans p-8 antialiased">
    <div class="max-w-5xl mx-auto space-y-8">
        <header class="border-b border-slate-200 pb-6 mb-8">
            <h1 class="text-3xl font-bold tracking-tight text-slate-900">Evaluation Results</h1>
            <p class="text-sm text-slate-500 mt-1">Generated on ${detailedTimestamp}</p>
        </header>
        
        <section class="bg-white rounded-xl shadow-sm border border-slate-200 p-6">
            <h2 class="text-xl font-semibold mb-4 text-slate-800">Configuration</h2>
            ${renderConfiguration(config)}
        </section>

        <section class="bg-white rounded-xl shadow-sm border border-slate-200 p-6">
            <h2 class="text-xl font-semibold mb-4 text-slate-800">Summary</h2>
            ${renderEvalsSummary(testResults)}
        </section>

        <section class="space-y-6">
            <h2 class="text-xl font-semibold text-slate-800 pb-2 border-b border-slate-200">Details</h2>
            ${renderDetails(testResults.results)}
        </section>
    </div>
</body>    
</html>`;
}

function caseNameOf(result: TestResult, fallbackIndex?: number): string {
  if (result.test.name) return result.test.name;
  const firstTurnMsg = result.test.turns?.[0]?.message;
  if (firstTurnMsg) return firstTurnMsg;
  const firstMsg = result.test.messages[0];
  if (firstMsg && firstMsg.type === "message") return firstMsg.content;
  return fallbackIndex !== undefined ? `Test case #${fallbackIndex}` : "";
}

function renderEvalsSummary(testResults: TestResults): string {
  const totalEvals = testResults.passCount + testResults.failCount + testResults.errorCount;
  const passRate = (totalEvals > 0 ? (testResults.passCount / totalEvals) * 100 : 0).toFixed(1);

  const caseNames = new Set(testResults.results.map((r) => caseNameOf(r)));
  const totalCases = caseNames.size;
  const runs = testResults.results.reduce((max, r) => Math.max(max, r.runIndex || 1), 1);

  return `
        <p class="text-sm text-slate-500 mb-4 font-medium">
          Evaluated <strong class="font-semibold text-slate-700">${totalCases} test case${totalCases !== 1 ? "s" : ""}</strong> across <strong class="font-semibold text-slate-700">${runs} run${runs !== 1 ? "s" : ""}</strong>.
        </p>
        <div class="grid grid-cols-2 md:grid-cols-5 gap-4">
            <div class="bg-slate-50 p-4 rounded-lg border border-slate-100 flex flex-col">
                <span class="text-sm text-slate-500 font-medium">Total Evals</span>
                <span class="text-2xl font-bold text-slate-900">${totalEvals}</span>
            </div>
            <div class="bg-emerald-50 p-4 rounded-lg border border-emerald-100 flex flex-col">
                <span class="text-sm text-emerald-600 font-medium">Passed</span>
                <span class="text-2xl font-bold text-emerald-700">${testResults.passCount}</span>
            </div>
            <div class="bg-rose-50 p-4 rounded-lg border border-rose-100 flex flex-col">
                <span class="text-sm text-rose-600 font-medium">Failed</span>
                <span class="text-2xl font-bold text-rose-700">${testResults.failCount}</span>
            </div>
            <div class="bg-amber-50 p-4 rounded-lg border border-amber-100 flex flex-col">
                <span class="text-sm text-amber-600 font-medium">Errors</span>
                <span class="text-2xl font-bold text-amber-700">${testResults.errorCount}</span>
            </div>
            <div class="bg-blue-50 p-4 rounded-lg border border-blue-100 flex flex-col">
                <span class="text-sm text-blue-600 font-medium">Pass Rate</span>
                <span class="text-2xl font-bold text-blue-700">${passRate}%</span>
            </div>            
        </div>
        ${renderCaseMetricsSummary(testResults.caseMetricsSummary, {
          extensionAgent: Boolean(testResults.extension),
        })}
        ${renderSchemaProjectionSection(testResults)}`;
}

function renderMetricsTable(table: MetricsTable): string {
  const cell = (tag: "th" | "td", text: string) =>
    `<${tag} class="px-2 py-1 text-left border-b border-slate-100">${escapeHtml(text)}</${tag}>`;
  return `
          <div class="overflow-x-auto">
            <table class="text-xs text-slate-600 font-mono">
              <thead><tr>${table.headers.map((header) => cell("th", header)).join("")}</tr></thead>
              <tbody>
                ${table.rows.map((row) => `<tr>${row.map((text) => cell("td", text)).join("")}</tr>`).join("\n                ")}
              </tbody>
            </table>
          </div>`;
}

/**
 * The case metrics rollup, shared by every report. Which items and tables it
 * shows depends on what the run measured, not on the command.
 */
export function renderCaseMetricsSummary(
  summary: CaseMetricsSummary | undefined,
  options: { extensionAgent?: boolean } = {},
): string {
  if (!summary) return "";
  const items = caseMetricsSummaryItems(summary)
    .map((item) => `<li>${escapeHtml(`${item.label}: ${item.value}`)}</li>`)
    .join("\n            ");
  const toolTable = toolMetricsTable(summary);
  const failures = toolFailureExamples(summary);
  const toolMetrics =
    toolTable.rows.length > 0
      ? `
          <h4 class="text-xs font-semibold text-slate-700 mt-4 mb-2">Tool metrics</h4>${renderMetricsTable(toolTable)}`
      : "";
  const failureExamples =
    failures.length > 0
      ? `
          <h4 class="text-xs font-semibold text-slate-700 mt-4 mb-2">Failed tool calls, one example per tool</h4>
          <ul class="text-xs text-slate-600 space-y-1 list-disc list-inside font-mono">
            ${failures.map((item) => `<li>${escapeHtml(`${item.label}: ${item.value}`)}</li>`).join("\n            ")}
          </ul>`
      : "";
  return `
        <div class="mt-6 border-t border-slate-100 pt-4">
          <h3 class="text-sm font-semibold text-slate-700 mb-2">${caseMetricsHeading(summary)}</h3>
          <p class="text-xs text-slate-500 mb-2">
            ${escapeHtml(caseMetricsNotes(summary, options).join(" "))}
          </p>
          <ul class="text-xs text-slate-600 space-y-1 list-disc list-inside font-mono">
            ${items}
          </ul>${toolMetrics}${failureExamples}
        </div>`;
}

export function renderSchemaProjectionSection(
  results: Parameters<typeof collectSchemaProjectionsFromResults>[0],
): string {
  const lines = formatSchemaProjectionReport(collectSchemaProjectionsFromResults(results));
  if (lines.length === 0) return "";
  return `
        <div class="mt-6 border-t border-slate-100 pt-4">
          <h3 class="text-sm font-semibold text-slate-700 mb-2">Schema projection diagnostics</h3>
          <p class="text-xs text-slate-500 mb-2">oneOf/anyOf paths stripped for provider compatibility (not proof of live model acceptance).</p>
          <ul class="text-xs font-mono text-slate-600 space-y-1 list-disc list-inside">
            ${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}
          </ul>
        </div>`;
}

function renderConfiguration(config: Config): string {
  return `
<ul class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-3 text-sm text-slate-600">
    <li class="flex flex-col"><strong class="text-slate-900 font-medium">Tool definitions</strong> <code class="mt-1 px-2 py-1 bg-slate-100 rounded text-xs text-slate-800 font-mono break-all">${escapeHtml(config.toolSchemaFile)}</code></li>
    <li class="flex flex-col"><strong class="text-slate-900 font-medium">Evals</strong> <code class="mt-1 px-2 py-1 bg-slate-100 rounded text-xs text-slate-800 font-mono break-all">${escapeHtml(config.evalsFile)}</code></li>
    <li class="flex flex-col"><strong class="text-slate-900 font-medium">Model</strong> <span class="mt-1 text-slate-800">${escapeHtml(config.model)}</span></li>
    <li class="flex flex-col"><strong class="text-slate-900 font-medium">Chrome channel</strong> <span class="mt-1 text-slate-800">${escapeHtml(config.chromeChannel || "chrome-canary")}</span></li>
    ${config.today ? `<li class="flex flex-col"><strong class="text-slate-900 font-medium">Today</strong> <span class="mt-1 text-slate-800">${escapeHtml(config.today)}</span></li>` : ""}
    ${config.concurrency && config.concurrency > 1 ? `<li class="flex flex-col"><strong class="text-slate-900 font-medium">Concurrency</strong> <span class="mt-1 text-slate-800">${escapeHtml(String(config.concurrency))}</span></li>` : ""}
</ul>`;
}

interface TestStep {
  stepIndex: number;
  originalIndex: number;
  result: TestResult;
}

interface TestRun {
  runIndex: number;
  steps: TestStep[];
  outcome: "pass" | "fail" | "error";
  messages: Message[];
  turnMessages?: Map<number, Message[]>;
  trajectory?: any[];
  turnTrajectories?: Map<number, any[]>;
  browserConsoleErrors?: BrowserConsoleError[];
  error?: string;
  termination?: EvalTermination;
  setupCalls?: ToolCallOutcome[];
  /**
   * One entry per case/run. Runs are grouped by case name, which need not be
   * unique, so a run can hold the metrics of more than one case.
   */
  metrics: CaseRunMetrics[];
}

interface TestCase {
  name: string;
  runs: TestRun[];
  passCount: number;
  failCount: number;
  errorCount: number;
  totalCount: number;
}

function renderDetails(testResults: Array<TestResult>): string {
  const groupsMap = new Map<string, TestCase>();
  let originalIndex = 1;

  for (const result of testResults) {
    const caseName = caseNameOf(result, originalIndex);

    if (!groupsMap.has(caseName)) {
      groupsMap.set(caseName, {
        name: caseName,
        runs: [],
        passCount: 0,
        failCount: 0,
        errorCount: 0,
        totalCount: 0,
      });
    }

    const group = groupsMap.get(caseName)!;
    const runIdx = result.runIndex || 1;

    let run = group.runs.find((r) => r.runIndex === runIdx);
    if (!run) {
      run = {
        runIndex: runIdx,
        steps: [],
        outcome: "pass",
        messages: result.test.messages,
        trajectory: result.trajectory,
        metrics: [],
      };
      group.runs.push(run);
    }

    if (result.turnIndex !== undefined) {
      run.turnMessages ??= new Map();
      if (!run.turnMessages.has(result.turnIndex)) {
        run.turnMessages.set(result.turnIndex, result.test.messages);
      }
      if (result.trajectory?.length) {
        run.turnTrajectories ??= new Map();
        if (!run.turnTrajectories.has(result.turnIndex)) {
          run.turnTrajectories.set(result.turnIndex, result.trajectory);
        }
      }
    }

    if (result.browserConsoleErrors?.length) {
      const existing = (run.browserConsoleErrors ??= []);
      for (const err of result.browserConsoleErrors) {
        if (!existing.includes(err)) {
          existing.push(err);
        }
      }
    }
    if (!run.trajectory?.length && result.trajectory?.length) {
      run.trajectory = result.trajectory;
    }
    if (result.error && !run.error) {
      run.error = result.error;
    }
    if (result.termination) {
      if (
        result.termination === "error" ||
        (result.termination === "step-limit" && run.termination !== "error") ||
        !run.termination
      ) {
        run.termination = result.termination;
      }
    }
    if (result.setupCalls?.length) {
      run.setupCalls = result.setupCalls;
    }
    // The step rows of one case share one metrics object.
    if (result.metrics && !run.metrics.includes(result.metrics)) {
      run.metrics.push(result.metrics);
    }

    run.steps.push({
      stepIndex: result.stepIndex || run.steps.length + 1,
      originalIndex,
      result,
    });

    if (result.outcome === "error") {
      run.outcome = "error";
    } else if (result.outcome === "fail" && run.outcome !== "error") {
      run.outcome = "fail";
    }

    group.totalCount++;
    if (result.outcome === "pass") {
      group.passCount++;
    } else if (result.outcome === "fail") {
      group.failCount++;
    } else {
      group.errorCount++;
    }

    originalIndex++;
  }

  const groups = Array.from(groupsMap.values());
  const totalCases = groups.length;

  return `
    <div class="space-y-6">
      ${groups.map((group, index) => renderTestCase(group, index + 1, totalCases)).join("")}
    </div>
  `;
}

function renderTestCase(group: TestCase, caseIndex: number, totalCases: number): string {
  const hasFailures = group.failCount > 0 || group.errorCount > 0;
  const hasBrowserErrors = group.runs.some((run) => run.browserConsoleErrors?.length);
  const isOpen = hasFailures || hasBrowserErrors ? "open" : "";

  let containerClass = "border border-slate-200 rounded-xl bg-white shadow-sm overflow-hidden";
  let headerBgClass = "bg-slate-50 hover:bg-slate-100";
  let titleColorClass = "text-slate-800";

  if (group.passCount === group.totalCount) {
    containerClass = "border border-emerald-200 rounded-xl bg-white shadow-sm overflow-hidden";
    headerBgClass = "bg-emerald-50/40 hover:bg-emerald-50/70";
    titleColorClass = "text-emerald-900";
  } else if (hasFailures) {
    containerClass = "border border-rose-200 rounded-xl bg-white shadow-sm overflow-hidden";
    headerBgClass = "bg-rose-50/40 hover:bg-rose-50/70";
    titleColorClass = "text-rose-900";
  }

  const badgeClass =
    group.passCount === group.totalCount
      ? "bg-emerald-100 text-emerald-800 border-emerald-200"
      : "bg-rose-100 text-rose-800 border-rose-200";

  const passRateText = `${group.passCount}/${group.totalCount} Passed`;
  const totalRuns = group.runs.length;

  return `
    <div class="${containerClass}">
      <details class="group/case" ${isOpen}>
        <summary class="flex items-center justify-between p-5 cursor-pointer ${headerBgClass} transition-all duration-200 select-none">
          <div class="flex items-center space-x-3 flex-1 min-w-0 mr-4">
            <svg class="w-5 h-5 text-slate-400 group-open/case:rotate-90 transition-transform duration-200 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M9 5l7 7-7 7" />
            </svg>
            <div class="truncate">
              <span class="text-[10px] font-semibold text-slate-400 uppercase tracking-wider block mb-0.5">Test case #${caseIndex}/${totalCases}</span>
              <h3 class="text-base font-semibold ${titleColorClass} truncate font-sans">
                ${escapeHtml(group.name)}
              </h3>
            </div>
          </div>
          <div class="flex items-center space-x-3 shrink-0">
            <span class="px-3 py-1 rounded text-xs font-semibold border ${badgeClass}">
              ${passRateText}
            </span>
          </div>
        </summary>
        
        <div class="p-5 border-t border-slate-100 bg-slate-50/50 space-y-5">
          ${group.runs.map((run) => renderRunIteration(run, totalRuns)).join("")}
        </div>
      </details>
    </div>
  `;
}

function renderRunIteration(run: TestRun, totalRuns: number): string {
  const isPass = run.outcome === "pass";
  const browserErrorCount = run.browserConsoleErrors?.length || 0;
  const isOpen = !isPass || browserErrorCount > 0 ? "open" : "";

  const totalSteps = run.steps.length;
  const passedSteps = run.steps.filter((s) => s.result.outcome === "pass").length;

  const badgeClass =
    run.outcome === "pass"
      ? "bg-emerald-100 text-emerald-800 border-emerald-200"
      : run.outcome === "fail"
        ? "bg-rose-100 text-rose-800 border-rose-200"
        : "bg-amber-100 text-amber-800 border-amber-200";

  const runBadgeText = `${passedSteps}/${totalSteps} Passed`;

  return `
    <div class="border border-slate-200 rounded-lg bg-white shadow-xs overflow-hidden">
      <details class="group/run" ${isOpen}>
        <summary class="flex items-center justify-between p-4 cursor-pointer hover:bg-slate-50/80 transition-all duration-200 select-none font-medium text-slate-700 text-sm">
          <div class="flex items-center space-x-2">
            <svg class="w-4 h-4 text-slate-400 group-open/run:rotate-90 transition-transform duration-200" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7" />
            </svg>
            <span class="font-semibold">Run #${run.runIndex}/${totalRuns}</span>
          </div>
          <div class="flex items-center gap-2">
            ${
              run.termination === "step-limit"
                ? `<span class="px-2.5 py-0.5 rounded text-xs font-semibold border bg-amber-100 text-amber-800 border-amber-200">
                    step-limit
                  </span>`
                : ""
            }
            ${
              browserErrorCount > 0
                ? `<span class="px-2.5 py-0.5 rounded text-xs font-semibold border bg-amber-100 text-amber-800 border-amber-200">
                    ${browserErrorCount} browser error${browserErrorCount === 1 ? "" : "s"}
                  </span>`
                : ""
            }
            <span class="px-2.5 py-0.5 rounded text-xs font-semibold border ${badgeClass}">
              ${runBadgeText}
            </span>
          </div>
        </summary>
        
        <div class="p-4 border-t border-slate-100 bg-slate-50/30 space-y-5">
          <details class="group/msgs bg-white rounded-lg border border-slate-200 overflow-hidden">
            <summary class="p-3 font-semibold text-xs text-slate-600 cursor-pointer hover:bg-slate-50 flex items-center justify-between select-none">
              <span>Prompt & Expected Messages</span>
              <svg class="w-4 h-4 text-slate-400 group-open/msgs:rotate-180 transition-transform duration-200" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
              </svg>
            </summary>
            <div class="p-3 border-t border-slate-150 bg-slate-50/20">
              ${run.turnMessages?.size ? renderTurnMessages(run.turnMessages) : renderMessages(run.messages)}
            </div>
          </details>

          ${renderRunError(run.error)}

          ${renderSetupCalls(run.setupCalls)}

          ${run.metrics.map((metrics) => renderRunMetrics(metrics)).join("")}

          <div class="space-y-4">
            <h4 class="text-xs font-semibold text-slate-500 uppercase tracking-wider">Steps Evaluation</h4>
            ${run.steps.map((step) => renderStepDetails(step, run.steps.length)).join("")}
          </div>

          ${renderBrowserConsoleErrors(run.browserConsoleErrors)}

          ${run.turnTrajectories?.size ? renderTurnTrajectories(run.turnTrajectories) : renderTrajectory(run.trajectory)}
        </div>
      </details>
    </div>
  `;
}

/**
 * The metrics of one case/run, shared by every report. Tool attempts are
 * listed only when the run observed a page; `local` has none to list.
 */
export function renderRunMetrics(metrics?: CaseRunMetrics): string {
  if (!metrics) return "";
  const line = caseRunMetricsItems(metrics)
    .map((item) => `${item.label}: ${item.value}`)
    .join(" · ");
  let attemptList = "";
  if (metrics.toolAttempts) {
    const attemptRows =
      metrics.toolAttempts.length === 0
        ? `<li class="text-slate-500">no tool calls recorded</li>`
        : metrics.toolAttempts
            .map(
              (a) =>
                `<li><span class="font-semibold">${escapeHtml(a.invocationId)}</span> ${escapeHtml(a.functionName)}: ${escapeHtml(formatToolAttemptOutcome(a))}</li>`,
            )
            .join("");
    attemptList = `\n      <ul class="list-disc list-inside font-mono space-y-0.5">${attemptRows}</ul>`;
  }
  return `
    <div class="bg-white rounded-lg border border-slate-200 p-3 text-xs text-slate-700 space-y-2">
      <h4 class="font-semibold text-slate-600 uppercase tracking-wider text-[10px]">Case metrics</h4>
      <p class="font-mono">${escapeHtml(line)}</p>${attemptList}
    </div>`;
}

function renderRunError(error?: string): string {
  if (!error) return "";
  return `
    <div class="bg-amber-50 rounded-lg border border-amber-200 p-3">
      <h5 class="text-xs font-semibold text-amber-900 uppercase tracking-wider">Could not evaluate</h5>
      <p class="mt-1 text-sm text-amber-800 whitespace-pre-wrap break-words">${escapeHtml(error)}</p>
    </div>`;
}

/**
 * Under its own heading, and never among the agent's tool calls: crediting the
 * agent with work the harness did is the one misreading this report has to make
 * impossible (ADR D5).
 */
export function renderSetupCalls(setupCalls?: ToolCallOutcome[]): string {
  if (!setupCalls?.length) return "";

  return `
    <div class="bg-white rounded-lg border border-violet-200 overflow-hidden">
      <div class="p-3 bg-violet-50/60 border-b border-violet-200">
        <h5 class="text-xs font-semibold text-violet-900 uppercase tracking-wider">World state before the conversation</h5>
        <p class="text-xs text-violet-700 mt-1">Performed by the harness to set the scene. Not the agent's work.</p>
      </div>
      <ul class="divide-y divide-slate-100">
        ${setupCalls
          .map(
            (call) => `
          <li class="p-3 space-y-1">
            <div class="flex items-center gap-2">
              <span class="text-[10px] font-semibold text-slate-400">#${call.index}</span>
              <span class="font-mono text-xs font-semibold text-slate-800">${escapeHtml(call.functionName)}</span>
              ${
                call.outcome === "error"
                  ? `<span class="px-2 py-0.5 rounded text-[10px] font-semibold border bg-amber-100 text-amber-800 border-amber-200">FAILED</span>`
                  : ""
              }
            </div>
            <pre class="whitespace-pre-wrap break-words text-xs text-slate-600 font-mono m-0">${escapeHtml(JSON.stringify(call.arguments, null, 2))}</pre>
            <pre class="whitespace-pre-wrap break-words text-xs ${call.outcome === "error" ? "text-amber-800" : "text-slate-500"} font-mono m-0">${escapeHtml(
              call.outcome === "error" ? call.error || "" : JSON.stringify(call.result ?? null),
            )}</pre>
          </li>`,
          )
          .join("")}
      </ul>
    </div>`;
}

export function renderBrowserConsoleErrors(errors?: BrowserConsoleError[]): string {
  if (!errors?.length) return "";

  return `
    <details class="group/console bg-white rounded border border-amber-200" open>
      <summary class="p-3 font-medium text-sm text-amber-900 cursor-pointer bg-amber-50/60 border-b border-amber-200">
        Browser console errors (${errors.length})
      </summary>
      <ul class="divide-y divide-slate-100">
        ${errors
          .map((error) => {
            let location = error.url || "";
            if (error.lineNumber !== undefined) location += `:${error.lineNumber}`;
            if (error.columnNumber !== undefined) location += `:${error.columnNumber}`;
            const hasOverlappingCalls = error.toolCalls.length > 1;

            return `
              <li class="p-3 space-y-1">
                <span class="text-[10px] font-semibold uppercase text-amber-700">
                  ${error.kind === "pageerror" ? "Uncaught exception" : "Console error"}
                </span>
                ${error.toolCalls
                  .map(
                    (toolCall) => `
                      <div>
                        <p class="text-xs text-slate-600">
                          ${hasOverlappingCalls ? "Possible source" : "During tool"} <span class="font-mono font-semibold text-slate-800">${escapeHtml(toolCall.functionName)}</span>
                        </p>
                        <pre class="whitespace-pre-wrap text-xs text-slate-600 font-mono">${escapeHtml(JSON.stringify(toolCall.args, null, 2))}</pre>
                      </div>`,
                  )
                  .join("")}
                <pre class="whitespace-pre-wrap text-xs text-slate-800 font-mono">${escapeHtml(error.message)}</pre>
                ${
                  location
                    ? `<p class="text-[11px] text-slate-500 font-mono break-all">${escapeHtml(location)}</p>`
                    : ""
                }
              </li>`;
          })
          .join("")}
      </ul>
    </details>
  `;
}

function renderStepDetails(stepEval: TestStep, totalSteps: number): string {
  const { stepIndex, result } = stepEval;
  const isUnexecuted = result.turnStatus === "unexecuted";
  const expected = result.test.expectedCall?.[0] as FunctionCall | undefined;
  const isUnexpectedCall =
    !isUnexecuted && expected === undefined && Boolean(result.response?.functionName);

  type CellStatus = "pass" | "fail" | "unexecuted";
  const statusTextClass = (status: CellStatus): string =>
    status === "pass"
      ? "text-emerald-600"
      : status === "unexecuted"
        ? "text-slate-500"
        : "text-rose-600";

  const functionNameOutcome: CellStatus = isUnexecuted
    ? "unexecuted"
    : result.outcome !== "error" &&
        (expected?.functionName || null) === (result.response?.functionName || null)
      ? "pass"
      : "fail";

  const safeMatches = (pattern: unknown, actual: unknown): boolean => {
    try {
      return matchesArgument(pattern, actual);
    } catch {
      return false;
    }
  };

  const argsOutcome: CellStatus = isUnexecuted
    ? "unexecuted"
    : result.outcome !== "error" &&
        (expected?.arguments == null || safeMatches(expected?.arguments, result.response?.args))
      ? "pass"
      : "fail";

  const hasExpectedResult = expected?.result !== undefined;
  const hasActualResult = result.response?.result !== undefined;
  const hasResultRow = hasExpectedResult || hasActualResult;

  const resultOutcome: CellStatus = isUnexecuted
    ? "unexecuted"
    : result.outcome !== "error" &&
        (expected?.result === undefined || safeMatches(expected?.result, result.response?.result))
      ? "pass"
      : "fail";

  const statusColor =
    result.outcome === "pass"
      ? "text-emerald-700 bg-emerald-50 border-emerald-200"
      : result.outcome === "fail"
        ? "text-rose-700 bg-rose-50 border-rose-200"
        : "text-amber-700 bg-amber-50 border-amber-200";

  const stepLabel =
    result.turnIndex !== undefined
      ? `Turn ${result.turnIndex} · Step #${stepIndex}/${totalSteps}`
      : `Step #${stepIndex}/${totalSteps}`;

  return `
    <div class="bg-white rounded-lg border border-slate-200 overflow-hidden">
      <div class="flex items-center justify-between bg-slate-50/80 p-3 border-b border-slate-200">
        <h5 class="text-xs font-semibold text-slate-700">
          ${stepLabel}
        </h5>
        <div class="flex items-center gap-2">
          ${
            isUnexecuted
              ? `<span class="px-2 py-0.5 rounded text-[10px] font-semibold border text-slate-600 bg-slate-100 border-slate-200">
                  UNEXECUTED
                </span>`
              : ""
          }
          <span class="px-2 py-0.5 rounded text-[10px] font-semibold border ${statusColor}">
            ${result.outcome.toUpperCase()}
          </span>
        </div>
      </div>
      ${
        isUnexecuted && (result.failureReason || result.error)
          ? `<div class="border-b ${
              result.outcome === "error"
                ? "border-amber-200 bg-amber-50 text-amber-800"
                : "border-rose-200 bg-rose-50 text-rose-800"
            } px-4 py-3 text-xs">
              <strong class="font-semibold">Turn not executed</strong>
              <span class="ml-1">${escapeHtml(result.failureReason || result.error)}</span>
            </div>`
          : result.failureReason
            ? `<div class="border-b border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-800">
                <strong class="font-semibold">Trajectory violation</strong>
                <span class="ml-1">${escapeHtml(result.failureReason)}</span>
              </div>`
            : isUnexpectedCall
              ? `<div class="border-b border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-800">
                <strong class="font-semibold">Unexpected tool call</strong>
                <span class="ml-1">No tool call was expected, but <code class="font-mono font-semibold">${escapeHtml(result.response?.functionName)}</code> was executed.</span>
              </div>`
              : ""
      }
      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs text-slate-600">
          <thead class="bg-slate-50 text-slate-500 border-b border-slate-200 font-medium">
            <tr>
              <th class="px-4 py-2">Type</th>
              <th class="px-4 py-2">Expected Pattern</th>
              <th class="px-4 py-2">Actual Result</th>
              <th class="px-4 py-2 w-24">Status</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100">
            <tr class="hover:bg-slate-50/30">
              <td class="px-4 py-3 font-semibold text-slate-700 whitespace-nowrap">Function Name</td>
              <td class="px-4 py-3">${
                isUnexpectedCall
                  ? `<span class="text-xs italic text-slate-500">No call expected</span>`
                  : `<code class="px-1.5 py-0.5 bg-slate-100 text-slate-800 rounded font-mono text-xs">${escapeHtml(expected?.functionName || null)}</code>`
              }</td>
              <td class="px-4 py-3"><code class="px-1.5 py-0.5 bg-slate-100 text-slate-800 rounded font-mono text-xs">${escapeHtml(result.response?.functionName || null)}</code></td>
              <td class="px-4 py-3">
                <span class="${statusTextClass(functionNameOutcome)} font-bold text-xs">
                  ${functionNameOutcome.toUpperCase()}
                </span>
              </td>
            </tr>
            <tr class="hover:bg-slate-50/30">
              <td class="px-4 py-3 font-semibold text-slate-700 whitespace-nowrap align-top">Arguments</td>
              <td class="px-4 py-3">
                <div class="bg-slate-800 rounded-md p-3 overflow-x-auto max-w-md">
                  <pre class="text-xs text-slate-200 font-mono m-0 leading-relaxed">${escapeHtml(JSON.stringify(sortObjectKeys(expected?.arguments) || null, null, 2))}</pre>
                </div>
              </td>
              <td class="px-4 py-3">
                <div class="bg-slate-800 rounded-md p-3 overflow-x-auto max-w-md">
                  <pre class="text-xs text-slate-200 font-mono m-0 leading-relaxed">${escapeHtml(JSON.stringify(sortObjectKeys(result.response?.args) || null, null, 2))}</pre>
                </div>
              </td>
              <td class="px-4 py-3 align-top">
                <span class="${statusTextClass(argsOutcome)} font-bold text-xs mt-2 inline-block">
                  ${argsOutcome.toUpperCase()}
                </span>
              </td>
            </tr>
            ${
              hasResultRow
                ? `
            <tr class="hover:bg-slate-50/30">
              <td class="px-4 py-3 font-semibold text-slate-700 whitespace-nowrap align-top">Result</td>
              <td class="px-4 py-3">
                ${
                  hasExpectedResult
                    ? `<div class="bg-slate-800 rounded-md p-3 overflow-x-auto max-w-md">
                        <pre class="text-xs text-slate-200 font-mono m-0 leading-relaxed">${escapeHtml(
                          typeof expected?.result === "object"
                            ? JSON.stringify(sortObjectKeys(expected.result), null, 2)
                            : String(expected?.result ?? null),
                        )}</pre>
                      </div>`
                    : `<span class="text-xs text-slate-400 italic">Unconstrained</span>`
                }
              </td>
              <td class="px-4 py-3">
                ${
                  hasActualResult
                    ? `<div class="bg-slate-800 rounded-md p-3 overflow-x-auto max-w-md">
                        <pre class="text-xs text-slate-200 font-mono m-0 leading-relaxed">${escapeHtml(
                          typeof result.response?.result === "object"
                            ? JSON.stringify(sortObjectKeys(result.response.result), null, 2)
                            : String(result.response?.result ?? null),
                        )}</pre>
                      </div>`
                    : `<span class="text-xs text-slate-400 italic">None</span>`
                }
              </td>
              <td class="px-4 py-3 align-top">
                <span class="${statusTextClass(resultOutcome)} font-bold text-xs mt-2 inline-block">
                  ${resultOutcome.toUpperCase()}
                </span>
              </td>
            </tr>`
                : ""
            }
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function renderTrajectorySteps(trajectory: any[]): string {
  return trajectory
    .map((step, index) => {
      const finishBadge =
        typeof step.finishReason === "string" && step.finishReason.length > 0
          ? `<span class="ml-2 px-1.5 py-0.5 rounded text-[10px] font-mono font-normal bg-slate-100 text-slate-600 border border-slate-200">${escapeHtml(step.finishReason)}</span>`
          : "";
      let html =
        '<div class="relative pl-6 border-l-2 border-slate-200 space-y-3 pb-6 last:pb-0">' +
        '<div class="absolute w-3 h-3 bg-slate-200 rounded-full -left-[7px] top-1"></div>' +
        '<strong class="block text-sm text-slate-900 font-semibold mb-2">Step ' +
        (index + 1) +
        finishBadge +
        "</strong>";

      const thoughts = step.reasoningText || step.text;
      if (thoughts) {
        html +=
          '<div><em class="text-xs font-semibold text-slate-500 uppercase tracking-wider block mb-1">Thoughts:</em>' +
          '<pre class="whitespace-pre-wrap break-words bg-slate-50 p-3 rounded-md text-sm text-slate-700 border border-slate-200 font-sans">' +
          escapeHtml(thoughts) +
          "</pre></div>";
      }
      if (step.availableTools && step.availableTools.length > 0) {
        html +=
          '<div><em class="text-xs font-semibold text-slate-500 uppercase tracking-wider block mb-1">' +
          "Available Tools (" +
          step.availableTools.length +
          "):" +
          "</em>" +
          '<div class="grid grid-cols-[180px_1fr] gap-x-4 gap-y-2.5 mt-2 bg-slate-50 p-3 rounded-md border border-slate-200 max-h-60 overflow-y-auto font-sans">' +
          step.availableTools
            .map((t: any) => {
              const projSummaries = collectSchemaProjectionSummaries([t]);
              const projDetails =
                projSummaries.length > 0 ? formatSchemaProjectionDetails(projSummaries[0]!) : "";
              const projNote = projDetails
                ? `<div class="text-[10px] text-amber-700 mt-1">Projection: ${escapeHtml(projDetails)}</div>`
                : "";
              return (
                '<div class="flex items-start">' +
                '<span class="px-1.5 py-0.5 font-mono font-semibold bg-slate-200 text-slate-800 border border-slate-300 rounded text-[10px] truncate max-w-full" title="' +
                escapeHtml(t.functionName) +
                '">' +
                escapeHtml(t.functionName) +
                "</span>" +
                "</div>" +
                '<div class="text-xs text-slate-600 text-left align-top mt-0.5">' +
                (t.description
                  ? escapeHtml(t.description)
                  : '<em class="text-slate-400">No description</em>') +
                projNote +
                "</div>"
              );
            })
            .join("") +
          "</div></div>";
      }
      if (step.toolCalls && step.toolCalls.length > 0) {
        html +=
          '<div><em class="text-xs font-semibold text-blue-500 uppercase tracking-wider block mb-1">Tool Calls:</em>' +
          '<div class="bg-slate-800 rounded-md p-3 overflow-x-auto border border-slate-700">' +
          '<pre class="text-xs text-blue-300 font-mono m-0">' +
          escapeHtml(JSON.stringify(step.toolCalls, null, 2)) +
          "</pre>" +
          "</div></div>";
      }
      if (step.toolResults && step.toolResults.length > 0) {
        html +=
          '<div><em class="text-xs font-semibold text-emerald-500 uppercase tracking-wider block mb-1">Tool Results:</em>' +
          '<div class="bg-slate-800 rounded-md p-3 overflow-x-auto border border-slate-700">' +
          '<pre class="text-xs text-emerald-300 font-mono m-0">' +
          escapeHtml(JSON.stringify(step.toolResults, null, 2)) +
          "</pre>" +
          "</div></div>";
      }
      html += "</div>";
      return html;
    })
    .join("");
}

export function renderTrajectory(trajectory?: any[]): string {
  if (!trajectory || trajectory.length === 0) return "";

  return `
    <details class="group/traj bg-white rounded border border-slate-200 mt-6">
      <summary class="p-3 font-medium text-sm text-slate-700 cursor-pointer hover:bg-slate-50 border-b border-transparent group-open/traj:border-slate-200">
        Trajectory
      </summary>
      <div class="p-4 space-y-6">
        ${renderTrajectorySteps(trajectory)}
      </div>
    </details>
  `;
}

function renderTurnTrajectories(turnTrajectories: Map<number, any[]>): string {
  const entries = Array.from(turnTrajectories.entries()).sort(([a], [b]) => a - b);
  if (entries.length === 0) return "";

  return `
    <details class="group/traj bg-white rounded border border-slate-200 mt-6">
      <summary class="p-3 font-medium text-sm text-slate-700 cursor-pointer hover:bg-slate-50 border-b border-transparent group-open/traj:border-slate-200">
        Trajectory
      </summary>
      <div class="p-4 space-y-6">
        ${entries
          .map(
            ([turnIndex, steps]) => `
          <div class="space-y-4">
            <h5 class="text-xs font-semibold text-slate-600 uppercase tracking-wider">Turn ${turnIndex}</h5>
            ${renderTrajectorySteps(steps)}
          </div>`,
          )
          .join("")}
      </div>
    </details>
  `;
}

function renderTurnMessages(turnMessages: Map<number, Message[]>): string {
  const entries = Array.from(turnMessages.entries()).sort(([a], [b]) => a - b);
  return `
    <div class="space-y-4">
      ${entries
        .map(
          ([turnIndex, messages]) => `
        <div class="space-y-2">
          <h5 class="text-xs font-semibold text-slate-600 uppercase tracking-wider">Turn ${turnIndex}</h5>
          ${renderMessages(messages)}
        </div>`,
        )
        .join("")}
    </div>`;
}

function renderMessages(messages: Array<Message>): string {
  return `<ul class="space-y-4">${messages.map(renderMessage).join("")}</ul>`;
}

function renderMessage(message: Message): string {
  let content;
  let roleBadgeClass =
    message.role === "user"
      ? "bg-purple-100 text-purple-800 border-purple-200"
      : "bg-blue-100 text-blue-800 border-blue-200";

  switch (message.type) {
    case "message":
      content = `<div class="bg-slate-50 border border-slate-200 p-3 rounded-md text-sm text-slate-700 whitespace-pre-wrap">${escapeHtml(message.content)}</div>`;
      break;
    case "functioncall":
      content = `<div class="bg-slate-800 rounded-md p-3 overflow-x-auto border border-slate-700"><pre class="text-xs font-mono text-blue-300 m-0">${escapeHtml(
        JSON.stringify({ function: message.name, args: message.arguments }, null, 2),
      )}</pre></div>`;
      break;
    case "functionresponse":
      content = `<div class="bg-slate-800 rounded-md p-3 overflow-x-auto border border-slate-700"><pre class="text-xs font-mono text-emerald-300 m-0">${escapeHtml(
        JSON.stringify({ function: message.name, args: message.response }, null, 2),
      )}</pre></div>`;
      break;
  }
  return `
    <li class="flex flex-col space-y-2">
        <div class="flex items-center space-x-2">
          <span class="px-2 py-0.5 rounded text-xs font-medium border capitalize ${roleBadgeClass}">${message.role}</span>
          <span class="text-xs text-slate-500 font-medium uppercase tracking-wider">${message.type}</span>
        </div>
        <div>${content}</div>
    </li>`;
}

export function renderWebmcpReport(config: WebmcpConfig, testResults: TestResults): string {
  const detailedTimestamp = getDetailedTimestamp();
  const compactTimestamp = getCompactTimestamp();

  return `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>WebMCP Evals Results ${compactTimestamp}</title>
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
    <script src="https://cdn.tailwindcss.com"></script>
    <script>
      tailwind.config = {
        theme: {
          extend: {
            fontFamily: {
              sans: ['Inter', 'sans-serif'],
            }
          }
        }
      }
    </script>
</head>
<body class="bg-slate-50 text-slate-900 font-sans p-8 antialiased">
    <div class="max-w-5xl mx-auto space-y-8">
        <header class="border-b border-slate-200 pb-6 mb-8">
            <h1 class="text-3xl font-bold tracking-tight text-slate-900">Evaluation Results</h1>
            <p class="text-sm text-slate-500 mt-1">Generated on ${detailedTimestamp}</p>
        </header>
        
        <section class="bg-white rounded-xl shadow-sm border border-slate-200 p-6">
            <h2 class="text-xl font-semibold mb-4 text-slate-800">Configuration</h2>
            ${renderWebmcpConfiguration(config, testResults.extension)}
        </section>

        <section class="bg-white rounded-xl shadow-sm border border-slate-200 p-6">
            <h2 class="text-xl font-semibold mb-4 text-slate-800">Summary</h2>
            ${renderEvalsSummary(testResults)}
        </section>

        <section class="space-y-6">
            <h2 class="text-xl font-semibold text-slate-800 pb-2 border-b border-slate-200">Details</h2>
            ${renderDetails(testResults.results)}
        </section>
    </div>
</body>    
</html>`;
}

function renderWebmcpConfiguration(
  config: WebmcpConfig,
  extension?: TestResults["extension"],
): string {
  if (config.extension) {
    const connectionLabel = describeExtensionBrowser(config);
    const extensionLabel = extension ? `${extension.name} (${extension.id})` : config.extension;
    return `
<ul class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-3 text-sm text-slate-600">
    <li class="flex flex-col"><strong class="text-slate-900 font-medium">URL</strong> <code class="mt-1 px-2 py-1 bg-slate-100 rounded text-xs text-slate-800 font-mono break-all">${escapeHtml(config.url)}</code></li>
    <li class="flex flex-col"><strong class="text-slate-900 font-medium">Evals</strong> <code class="mt-1 px-2 py-1 bg-slate-100 rounded text-xs text-slate-800 font-mono break-all">${escapeHtml(config.evalsFile)}</code></li>
    <li class="flex flex-col"><strong class="text-slate-900 font-medium">Agent extension</strong> <code class="mt-1 px-2 py-1 bg-slate-100 rounded text-xs text-slate-800 font-mono break-all">${escapeHtml(extensionLabel)}</code></li>
    <li class="flex flex-col"><strong class="text-slate-900 font-medium">Browser</strong> <span class="mt-1 text-slate-800">${escapeHtml(connectionLabel)}</span></li>
    <li class="flex flex-col"><strong class="text-slate-900 font-medium">Confirmation policy</strong> <span class="mt-1 text-slate-800">${escapeHtml(config.confirmPolicy || DEFAULT_CONFIRM_POLICY)}</span></li>
</ul>`;
  }

  return `
<ul class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-3 text-sm text-slate-600">
    <li class="flex flex-col"><strong class="text-slate-900 font-medium">URL</strong> <code class="mt-1 px-2 py-1 bg-slate-100 rounded text-xs text-slate-800 font-mono break-all">${escapeHtml(config.url)}</code></li>
    <li class="flex flex-col"><strong class="text-slate-900 font-medium">Evals</strong> <code class="mt-1 px-2 py-1 bg-slate-100 rounded text-xs text-slate-800 font-mono break-all">${escapeHtml(config.evalsFile)}</code></li>${
      config.codemode
        ? `\n    <li class="flex flex-col"><strong class="text-slate-900 font-medium">Mode</strong> <span class="mt-1 text-slate-800">Code mode (@swissspidy/webmcp-codemode)</span></li>`
        : ""
    }
    <li class="flex flex-col"><strong class="text-slate-900 font-medium">Model</strong> <span class="mt-1 text-slate-800">${escapeHtml(config.model)}</span></li>
    <li class="flex flex-col"><strong class="text-slate-900 font-medium">Chrome channel</strong> <span class="mt-1 text-slate-800">${escapeHtml(config.chromeChannel || "chrome-canary")}</span></li>
</ul>`;
}
