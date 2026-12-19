/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  generateText,
  type LanguageModel,
  stepCountIs,
  type StopCondition,
  ToolLoopAgent,
} from "ai";
import { DEFAULT_TOOL_TIMEOUT_MS, TimeoutError, withTimeout } from "../simulate/toolSequence.js";
import type { OpenAIApi } from "../types/config.js";
import type {
  BrowserConsoleError,
  Eval,
  EvalTermination,
  LlmTokenUsage,
  TestResult,
  TestResults,
  TrajectoryStep,
} from "../types/evals.js";
import type { Tool, ToolCall } from "../types/tools.js";
import { ConsoleLogger } from "../utils/logger.js";
import { extractTokenUsage, type RawTokenUsage } from "../utils/tokenUsage.js";
import { toTrajectoryStep } from "../utils/trajectory.js";
import { BrowserToolRegistry, DEFAULT_SETTLE_TIMEOUT_MS } from "./browser.js";
import {
  mapJsonSchemaToAiTools,
  mapJsonSchemaToAiToolsWithDiagnostics,
  mapMessages,
} from "./mappers.js";
import { getModel, getOpenAIResponsesProviderOptions } from "./models.js";
import { buildSystemPrompt } from "./prompts.js";
import type { ToolRegistry } from "./toolRegistry.js";

/**
 * Default upper bound on the local agent loop's step count. Large enough for
 * any reasonable trajectory in `evals.json`; small enough that a stuck model
 * terminates without burning tokens. Overridable via `--max-steps=N`.
 */
export const DEFAULT_LOCAL_MAX_STEPS = 6;

/**
 * Matches `ToolLoopAgent`'s built-in 20-step default for browser evals when
 * `--max-steps` is not specified.
 */
export const DEFAULT_BROWSER_MAX_STEPS = 20;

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
 * calls, tool results, finish reason, and per-step token usage.
 *
 * `llmSteps` is the number of LLM steps that finished. A step is one request
 * to the model and the tool calls it asked for. It is 0 when the first request
 * failed.
 *
 * `tokenUsage` is the token usage summed over those steps. It is omitted
 * when the provider reports none, and never filled with zeros.
 *
 * `termination` records how the built-in agent loop ended (`"completed"`,
 * `"step-limit"`, or `"error"`).
 *
 * `error` is set, instead of throwing, when the model run failed, so that the
 * `llmSteps`, `steps`, and `tokenUsage` of the steps that finished are not
 * lost. The evaluator reports the case as an error.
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
 * `tokenUsage`, `termination`, and `error` mean what they mean in
 * `LocalEvalResult`.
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

export type RunEvent =
  | { type: "start"; total: number; message: string }
  | { type: "progress"; testCaseNumber: number; result: TestResult }
  | { type: "completed"; results: TestResults; reportFile?: string }
  | { type: "error"; message: string };

export type AgentRunOptions = {
  /** Pre-resolved AI SDK model instance (overrides `modelName`/`provider`/`openaiApi`). */
  model?: LanguageModel;
  modelName?: string;
  provider?: string;
  openaiApi?: OpenAIApi;
  maxSteps?: number;
  debug?: boolean;
  timeoutMs?: number;
  systemPrompt?: string;
  today?: string;
};

/**
 * Wraps `stepCountIs(maxSteps)` so callers can tell exactly whether the AI SDK
 * stopped because the step limit was reached (rather than exiting normally).
 * The AI SDK only invokes `stopWhen` when the loop would otherwise take another
 * step, avoiding both false positives and false negatives from inspecting
 * `finishReason`.
 */
export function createStepLimitCondition(maxSteps: number): {
  stopWhen: StopCondition<any>;
  wasHit: () => boolean;
} {
  let hitStepLimit = false;
  const base = stepCountIs(maxSteps);
  const stopWhen: StopCondition<any> = async (options) => {
    const reached = await base(options);
    if (reached) {
      hitStepLimit = true;
    }
    return reached;
  };
  return { stopWhen, wasHit: () => hitStepLimit };
}

function createToolExecutionCallbacks(logger: ConsoleLogger) {
  return {
    onToolExecutionStart: (event: any) => {
      logger.debug(`\n[DEBUG] Tool "${event.toolCall.toolName}" starting...`);
      logger.dir(event.toolCall.args || event.toolCall.input, {
        depth: null,
        colors: true,
      });
    },
    onToolExecutionEnd: (event: any) => {
      if (event.toolOutput.type === "tool-result") {
        logger.debug(
          `[DEBUG] Tool "${event.toolCall.toolName}" completed in ${event.toolExecutionMs}ms`,
        );
        if (event.toolOutput.output) {
          logger.dir(event.toolOutput.output, { depth: null, colors: true });
        }
      } else {
        logger.error(`[DEBUG] Tool "${event.toolCall.toolName}" failed:`, event.toolOutput.error);
      }
    },
  };
}

function extractExecutedToolCalls(
  steps: ReadonlyArray<{ toolCalls?: any[]; toolResults?: any[] }>,
  logger: ConsoleLogger,
  validToolNames?: ReadonlySet<string>,
): ToolCall[] {
  const executedCalls: ToolCall[] = [];
  for (const step of steps) {
    for (const call of step.toolCalls ?? []) {
      if (validToolNames && !validToolNames.has(call.toolName)) {
        continue;
      }
      const matchingResult: any = (step.toolResults ?? []).find((r: any) =>
        call.toolCallId ? r.toolCallId === call.toolCallId : r.toolName === call.toolName,
      );
      if (!matchingResult && call.toolCallId) {
        logger.debug(
          `[DEBUG] Could not find matching tool result for call ID "${call.toolCallId}" (${call.toolName})`,
        );
      }
      const result = matchingResult ? (matchingResult.result ?? matchingResult.output) : undefined;
      executedCalls.push({
        functionName: call.toolName,
        args: call.input || call.args || call.arguments || {},
        result,
      });
    }
  }
  return executedCalls;
}

function resolveModel(options: AgentRunOptions): LanguageModel {
  return (
    options.model ??
    getModel({
      model: options.modelName,
      provider: options.provider,
      openaiApi: options.openaiApi,
    })
  );
}

/**
 * Runs a single static-schema (`local`) evaluation case through the AI SDK
 * `generateText` multi-step tool loop.
 */
export async function runLocalEval(
  test: Eval,
  registry: ToolRegistry,
  options: AgentRunOptions = {},
): Promise<LocalEvalResult> {
  const aiModel = resolveModel(options);
  const logger = new ConsoleLogger();
  logger.setDebugEnabled(!!options.debug);

  const aiMessages = mapMessages(test.messages);
  const stepsHistory: TrajectoryStep[] = [];
  const stepUsages: RawTokenUsage[] = [];
  const system = buildSystemPrompt({
    systemPrompt: test.systemPrompt ?? options.systemPrompt,
    today: options.today,
    context: test.context,
  });

  const executableTools = mapJsonSchemaToAiTools(registry.getCurrentTools(), (fnName, args) =>
    registry.executeTool(fnName, args),
  );
  const providerOptions = getOpenAIResponsesProviderOptions(aiModel);
  const stepLimit = createStepLimitCondition(options.maxSteps ?? DEFAULT_LOCAL_MAX_STEPS);

  const pendingResult = generateText({
    model: aiModel,
    system,
    messages: aiMessages,
    tools: executableTools,
    ...(providerOptions ? { providerOptions } : {}),
    // Enables multi-step trajectories. Tools have execute functions now,
    // so without a stopWhen the loop would run until the model itself
    // stops calling tools — which can be never. Cap it explicitly.
    stopWhen: stepLimit.stopWhen,
    ...createToolExecutionCallbacks(logger),
    onStepFinish: (event) => {
      logger.debug(
        `[DEBUG] Step ${event.stepNumber} finished (${event.finishReason}). Total Tokens: ${event.usage?.totalTokens}`,
      );
      if (event.usage) {
        stepUsages.push(event.usage);
      }
      stepsHistory.push(toTrajectoryStep(event));
    },
  });

  let aiResult: Awaited<typeof pendingResult>;
  try {
    aiResult = await pendingResult;
  } catch (error) {
    // The steps that finished before the failure still used tokens and hold
    // partial trajectory evidence for debugging.
    const tokenUsage = extractTokenUsage(undefined, stepUsages);
    return {
      toolCalls: [],
      steps: stepsHistory,
      llmSteps: stepsHistory.length,
      ...(tokenUsage ? { tokenUsage } : {}),
      termination: "error",
      error,
    };
  }

  const validToolNames = new Set(registry.getCurrentTools().map((t) => t.functionName));
  const toolCalls = extractExecutedToolCalls(aiResult.steps ?? [], logger, validToolNames);

  const steps: TrajectoryStep[] = (aiResult.steps ?? []).map((step, idx) =>
    toTrajectoryStep(step, { fallback: stepsHistory[idx] }),
  );

  const tokenUsage = extractTokenUsage(aiResult.usage, stepUsages);
  const termination: EvalTermination = stepLimit.wasHit() ? "step-limit" : "completed";

  return {
    toolCalls,
    text: aiResult.text,
    steps,
    llmSteps: steps.length,
    ...(tokenUsage ? { tokenUsage } : {}),
    termination,
  };
}

/** Bound each built-in browser call independently. A timeout asks Chrome to
 * cancel the invocation, while the model gets a result even if Chrome is slow. */
export async function executeBrowserTool(
  registry: ToolRegistry,
  name: string,
  args: Record<string, unknown>,
  timeoutMs = DEFAULT_TOOL_TIMEOUT_MS,
): Promise<unknown> {
  const controller = new AbortController();
  try {
    return await withTimeout(
      registry.executeTool(name, args, { signal: controller.signal }),
      timeoutMs,
      `Tool "${name}"`,
    );
  } catch (error) {
    if (!(error instanceof TimeoutError)) throw error;
    controller.abort();
    return { error: error.message };
  }
}

/**
 * Runs a single live-page (`browser`) evaluation case through the AI SDK
 * `ToolLoopAgent`, refreshing page-registered WebMCP tools between steps.
 */
export async function runBrowserEval(
  test: Eval,
  registry: ToolRegistry,
  options: AgentRunOptions = {},
): Promise<BrowserEvalResult> {
  const aiModel = resolveModel(options);
  const logger = new ConsoleLogger();
  logger.setDebugEnabled(!!options.debug);

  const availableToolsPerStep: Array<Array<Tool>> = [];
  const stepsHistory: TrajectoryStep[] = [];
  const stepUsages: RawTokenUsage[] = [];
  const getBrowserConsoleErrors = () =>
    registry instanceof BrowserToolRegistry ? registry.getBrowserConsoleErrors() : undefined;

  const buildErrorTrajectory = () =>
    stepsHistory.map((step, idx) => ({
      ...step,
      availableTools: availableToolsPerStep[idx] || [],
    }));

  try {
    let currentTools = registry.getCurrentTools();

    const aiToolsWithExecution: Record<string, any> = {};
    const rebuildTools = (toolsList: Tool[]): Tool[] => {
      for (const key in aiToolsWithExecution) {
        delete aiToolsWithExecution[key];
      }
      const { aiTools, toolsWithProjections } = mapJsonSchemaToAiToolsWithDiagnostics(
        toolsList,
        (fnName, args) => executeBrowserTool(registry, fnName, args, options.timeoutMs),
      );
      Object.assign(aiToolsWithExecution, aiTools);
      return toolsWithProjections;
    };

    rebuildTools(currentTools);

    const system = buildSystemPrompt({
      systemPrompt: test.systemPrompt ?? options.systemPrompt,
      today: options.today,
      context: test.context,
    });

    const providerOptions = getOpenAIResponsesProviderOptions(aiModel);
    const stepLimit = createStepLimitCondition(options.maxSteps ?? DEFAULT_BROWSER_MAX_STEPS);

    const agentWithExec = new ToolLoopAgent({
      model: aiModel,
      tools: aiToolsWithExecution,
      instructions: system,
      ...(providerOptions ? { providerOptions } : {}),
      stopWhen: stepLimit.stopWhen,
      ...createToolExecutionCallbacks(logger),
      onStepFinish: (event) => {
        logger.debug(
          `[DEBUG] Step ${event.stepNumber || ""} finished (${event.finishReason}). Total Tokens: ${event.usage?.totalTokens}`,
        );
        if (event.usage) {
          stepUsages.push(event.usage);
        }
        stepsHistory.push(toTrajectoryStep(event));
      },
      prepareStep: async (opts) => {
        if (opts.stepNumber > 0) {
          await registry.waitForToolsToSettle?.(
            options.timeoutMs !== undefined && options.timeoutMs > 0
              ? { timeoutMs: Math.min(options.timeoutMs, DEFAULT_SETTLE_TIMEOUT_MS) }
              : undefined,
          );
        }
        currentTools = registry.getCurrentTools();
        const snapshotTools = rebuildTools(currentTools);
        availableToolsPerStep.push(snapshotTools);
        return undefined;
      },
    });

    const aiMessages = mapMessages(test.messages);
    const resultPayload = await agentWithExec.generate({ messages: aiMessages });

    const rawSteps =
      resultPayload.steps && resultPayload.steps.length > 0 ? resultPayload.steps : stepsHistory;

    const executedCalls = extractExecutedToolCalls(rawSteps, logger);

    const steps = rawSteps.map((step, idx) =>
      toTrajectoryStep(step, {
        availableTools: availableToolsPerStep[idx] || [],
        fallback: stepsHistory[idx],
      }),
    );

    const tokenUsage = extractTokenUsage(
      resultPayload.usage,
      stepUsages.length > 0 ? stepUsages : (resultPayload.steps ?? []).map((step) => step.usage),
    );
    const termination: EvalTermination = stepLimit.wasHit() ? "step-limit" : "completed";

    return {
      toolCalls: executedCalls,
      text: resultPayload.text,
      steps,
      llmSteps: steps.length,
      ...(tokenUsage ? { tokenUsage } : {}),
      termination,
      browserConsoleErrors: getBrowserConsoleErrors(),
    };
  } catch (e: unknown) {
    logger.warn("Error running test in browser:", e);
    // The steps that finished before the failure still used tokens.
    const tokenUsage = extractTokenUsage(undefined, stepUsages);
    return {
      toolCalls: [],
      steps: buildErrorTrajectory(),
      llmSteps: stepsHistory.length,
      ...(tokenUsage ? { tokenUsage } : {}),
      termination: "error",
      browserConsoleErrors: getBrowserConsoleErrors(),
      error: e,
    };
  }
}
