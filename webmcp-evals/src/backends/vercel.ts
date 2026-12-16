/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { generateText, stepCountIs, ToolLoopAgent } from "ai";
import { Config, WebmcpConfig } from "../types/config.js";
import { Eval, EvalTermination, TrajectoryStep } from "../types/evals.js";
import { Tool, ToolCall } from "../types/tools.js";

import { Backend, BrowserEvalResult, LocalEvalResult } from "../backends/index.js";
import { BrowserToolRegistry, DEFAULT_SETTLE_TIMEOUT_MS } from "../evaluator/browser.js";
import { mapJsonSchemaToVercelTools, mapMessages } from "../evaluator/mappers.js";
import { getModel, getOpenAIResponsesProviderOptions } from "../evaluator/models.js";
import { buildSystemPrompt } from "../evaluator/prompts.js";
import { ConsoleLogger } from "../utils/logger.js";
import { extractTokenUsage, type RawTokenUsage } from "../utils/tokenUsage.js";
import { ToolRegistry } from "../evaluator/toolRegistry.js";

// Default upper bound on the local agent loop's step count. Large enough for
// any reasonable trajectory in evals.json; small enough that a stuck model
// terminates without burning tokens. Overridable via `--max-steps=N`.
const DEFAULT_MAX_STEPS = 6;

function toTrajectoryStep(
  step: {
    text?: string;
    reasoningText?: string;
    toolCalls?: any[];
    toolResults?: any[];
    finishReason?: unknown;
    usage?: RawTokenUsage | null;
  },
  extra?: { availableTools?: Tool[]; fallback?: TrajectoryStep },
): TrajectoryStep {
  const finishReason =
    typeof step.finishReason === "string" && step.finishReason.length > 0
      ? step.finishReason
      : extra?.fallback?.finishReason;
  const usage = extractTokenUsage(step.usage) ?? extra?.fallback?.usage;
  return {
    text: step.text,
    reasoningText: step.reasoningText,
    toolCalls: step.toolCalls,
    toolResults: step.toolResults,
    ...(extra?.availableTools !== undefined ? { availableTools: extra.availableTools } : {}),
    ...(finishReason !== undefined ? { finishReason } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

export class VercelBackend implements Backend {
  private aiModel: any;
  private modelName: string;
  private debug: boolean;
  private maxSteps: number;
  private timeoutMs?: number;
  private systemPrompt?: string;
  private today?: string;

  private logger: ConsoleLogger;

  constructor(config: Config | WebmcpConfig) {
    this.modelName = config.model || "gemini-3-flash-preview";
    this.aiModel = getModel(config);
    this.debug = !!config.debug;
    this.maxSteps = config.maxSteps ?? DEFAULT_MAX_STEPS;
    this.timeoutMs = "timeoutMs" in config ? config.timeoutMs : undefined;
    this.systemPrompt = config.systemPrompt;
    this.today = config.today;
    this.logger = new ConsoleLogger();
    this.logger.setDebugEnabled(this.debug);
  }

  async executeLocalEvals(test: Eval, registry: ToolRegistry): Promise<LocalEvalResult> {
    const aiMessages = mapMessages(test.messages);
    const stepsHistory: TrajectoryStep[] = [];
    const stepUsages: RawTokenUsage[] = [];
    const system = buildSystemPrompt({
      systemPrompt: test.systemPrompt ?? this.systemPrompt,
      today: this.today,
      context: test.context,
    });

    const executableTools = mapJsonSchemaToVercelTools(registry.getCurrentTools(), (fnName, args) =>
      registry.executeTool(fnName, args),
    );
    const providerOptions = getOpenAIResponsesProviderOptions(this.aiModel);

    const pendingResult = generateText({
      model: this.aiModel,
      system,
      messages: aiMessages,
      tools: executableTools,
      ...(providerOptions ? { providerOptions } : {}),
      // Enables multi-step trajectories. Tools have execute functions now,
      // so without a stopWhen the loop would run until the model itself
      // stops calling tools — which can be never. Cap it explicitly.
      stopWhen: stepCountIs(this.maxSteps),
      onToolExecutionStart: (event) => {
        this.logger.debug(`\n[DEBUG] Tool "${event.toolCall.toolName}" starting...`);
        this.logger.dir((event.toolCall as any).args || (event.toolCall as any).input, {
          depth: null,
          colors: true,
        });
      },
      onToolExecutionEnd: (event) => {
        if (event.toolOutput.type === "tool-result") {
          this.logger.debug(
            `[DEBUG] Tool "${event.toolCall.toolName}" completed in ${event.toolExecutionMs}ms`,
          );
          if (event.toolOutput.output)
            this.logger.dir(event.toolOutput.output, { depth: null, colors: true });
        } else {
          this.logger.error(
            `[DEBUG] Tool "${event.toolCall.toolName}" failed:`,
            event.toolOutput.error,
          );
        }
      },
      onStepFinish: (event) => {
        this.logger.debug(
          `[DEBUG] Step ${event.stepNumber} finished (${event.finishReason}). Total Tokens: ${event.usage.totalTokens}`,
        );
        stepUsages.push(event.usage);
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
        llmSteps: stepUsages.length,
        ...(tokenUsage ? { tokenUsage } : {}),
        termination: "error",
        error,
      };
    }

    // Gather every tool call from every step in trajectory order. Previously
    // only aiResult.toolCalls[0] was surfaced, which both dropped subsequent
    // steps and dropped parallel calls within a single step.
    const validToolNames = new Set(registry.getCurrentTools().map((t) => t.functionName));
    const toolCalls: ToolCall[] = [];
    for (const step of aiResult.steps ?? []) {
      for (const call of (step.toolCalls ?? []) as any[]) {
        if (validToolNames.has(call.toolName)) {
          const matchingResult: any = (step.toolResults ?? []).find((r: any) =>
            call.toolCallId ? r.toolCallId === call.toolCallId : r.toolName === call.toolName,
          );
          if (!matchingResult && call.toolCallId) {
            this.logger.debug(
              `[DEBUG] Could not find matching tool result for call ID "${call.toolCallId}" (${call.toolName})`,
            );
          }
          const result = matchingResult
            ? (matchingResult.result ?? matchingResult.output)
            : undefined;
          toolCalls.push({
            functionName: call.toolName,
            args: call.input || call.args || call.arguments || {},
            result,
          });
        }
      }
    }

    const steps: TrajectoryStep[] = (aiResult.steps ?? []).map((step, idx) =>
      toTrajectoryStep(step, { fallback: stepsHistory[idx] }),
    );

    const tokenUsage = extractTokenUsage(aiResult.usage, stepUsages);
    const lastFinishReason = steps.at(-1)?.finishReason;
    const hitStepLimit =
      (aiResult as { stoppedBy?: string }).stoppedBy === "stop-condition" ||
      (steps.length >= this.maxSteps && lastFinishReason === "tool-calls");
    const termination: EvalTermination = hitStepLimit ? "step-limit" : "completed";

    return {
      toolCalls,
      text: aiResult.text,
      steps,
      llmSteps: steps.length,
      ...(tokenUsage ? { tokenUsage } : {}),
      termination,
    };
  }

  async executeInBrowserEval(test: Eval, registry: ToolRegistry): Promise<BrowserEvalResult> {
    const availableToolsPerStep: Array<Array<Tool>> = [];
    const stepsHistory: TrajectoryStep[] = [];
    const stepUsages: RawTokenUsage[] = [];
    const getBrowserConsoleErrors = () =>
      registry instanceof BrowserToolRegistry ? registry.getBrowserConsoleErrors() : undefined;

    const buildErrorTrajectory = () => {
      return stepsHistory.map((step, idx) =>
        toTrajectoryStep(step, {
          availableTools: availableToolsPerStep[idx] || [],
          fallback: step,
        }),
      );
    };

    try {
      let currentTools = registry.getCurrentTools();

      const aiToolsWithExecution: Record<string, any> = {};
      const rebuildTools = (toolsList: Tool[]) => {
        for (const key in aiToolsWithExecution) {
          delete aiToolsWithExecution[key];
        }
        const mapped = mapJsonSchemaToVercelTools(toolsList, (fnName, args) =>
          registry.executeTool(fnName, args),
        );
        Object.assign(aiToolsWithExecution, mapped);
      };

      rebuildTools(currentTools);

      const system = buildSystemPrompt({
        systemPrompt: test.systemPrompt ?? this.systemPrompt,
        today: this.today,
        context: test.context,
      });

      const providerOptions = getOpenAIResponsesProviderOptions(this.aiModel);

      const agentWithExec = new ToolLoopAgent({
        model: this.aiModel,
        tools: aiToolsWithExecution,
        instructions: system,
        ...(providerOptions ? { providerOptions } : {}),
        onToolExecutionStart: (event) => {
          this.logger.debug(`\n[DEBUG] Tool "${event.toolCall.toolName}" starting...`);
          this.logger.dir((event.toolCall as any).args || (event.toolCall as any).input, {
            depth: null,
            colors: true,
          });
        },
        onToolExecutionEnd: (event) => {
          if (event.toolOutput.type === "tool-result") {
            this.logger.debug(
              `[DEBUG] Tool "${event.toolCall.toolName}" completed in ${event.toolExecutionMs}ms`,
            );
            if (event.toolOutput.output)
              this.logger.dir(event.toolOutput.output, { depth: null, colors: true });
          } else {
            this.logger.error(
              `[DEBUG] Tool "${event.toolCall.toolName}" failed:`,
              event.toolOutput.error,
            );
          }
        },
        onStepFinish: (event) => {
          this.logger.debug(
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
              this.timeoutMs !== undefined && this.timeoutMs > 0
                ? { timeoutMs: Math.min(this.timeoutMs, DEFAULT_SETTLE_TIMEOUT_MS) }
                : undefined,
            );
          }
          currentTools = registry.getCurrentTools();
          rebuildTools(currentTools);
          availableToolsPerStep.push([...currentTools]);
          return undefined;
        },
      });

      const aiMessages = mapMessages(test.messages);
      const resultPayload = await agentWithExec.generate({ messages: aiMessages });

      // Gather executed tool calls across all steps
      const executedCalls: ToolCall[] = [];
      const stepsToIterate =
        resultPayload.steps && resultPayload.steps.length > 0 ? resultPayload.steps : stepsHistory;
      if (stepsToIterate && stepsToIterate.length > 0) {
        for (const step of stepsToIterate) {
          if (step.toolCalls && step.toolCalls.length > 0) {
            for (const call of step.toolCalls) {
              const matchingResult: any = (step.toolResults ?? []).find((r: any) =>
                call.toolCallId ? r.toolCallId === call.toolCallId : r.toolName === call.toolName,
              );
              if (!matchingResult && call.toolCallId) {
                this.logger.debug(
                  `[DEBUG] Could not find matching tool result for call ID "${call.toolCallId}" (${call.toolName})`,
                );
              }
              const result = matchingResult
                ? (matchingResult.result ?? matchingResult.output)
                : undefined;
              executedCalls.push({
                functionName: call.toolName,
                args: (call as any).input || (call as any).args || (call as any).arguments || {},
                result,
              });
            }
          }
        }
      }

      const rawSteps =
        resultPayload.steps && resultPayload.steps.length > 0 ? resultPayload.steps : stepsHistory;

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
      const hitStepLimit = (resultPayload as { stoppedBy?: string }).stoppedBy === "stop-condition";
      const termination: EvalTermination = hitStepLimit ? "step-limit" : "completed";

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
      this.logger.warn("Error running test in browser:", e);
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

  describe(): string {
    return `Vercel Backend using model: ${this.modelName}`;
  }
}
