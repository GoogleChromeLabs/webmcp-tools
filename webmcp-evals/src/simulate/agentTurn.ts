/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Runs the agent for one turn: the user has just said something, and the agent
 * answers — over as many tool-calling steps as it needs — until it produces text.
 *
 * Used by `simulate` conversations and by browser `turns` evals (issue #197).
 * Kept separate from `evaluator/agentRunner.ts#runBrowserEval` because callers
 * maintain `responseMessages` across turns, support cooperative `abortSignal`
 * cancellation, and stream `onProgress` snapshots.
 */

import { LanguageModel, ModelMessage, ToolLoopAgent } from "ai";
import {
  BrowserConsoleError,
  EvalTermination,
  LlmTokenUsage,
  TrajectoryStep,
} from "../types/evals.js";
import { Tool, ToolCall } from "../types/tools.js";
import { createStepLimitCondition, executeBrowserTool } from "../evaluator/agentRunner.js";
import { BrowserToolRegistry } from "../evaluator/browser.js";
import { mapJsonSchemaToAiToolsWithDiagnostics } from "../evaluator/mappers.js";
import { getOpenAIResponsesProviderOptions } from "../evaluator/models.js";
import { SYSTEM_PROMPT } from "../evaluator/prompts.js";
import { ToolRegistry } from "../evaluator/toolRegistry.js";
import { extractTokenUsage, type RawTokenUsage } from "../utils/tokenUsage.js";
import { toTrajectoryStep } from "../utils/trajectory.js";

export type AgentTurnProgress = {
  text: string;
  steps: TrajectoryStep[];
  toolCalls: ToolCall[];
  /** Number of LLM generation steps completed so far; omitted when not observable (e.g. extension). */
  llmSteps?: number;
  /** Aggregated LLM token usage completed so far; omitted when unavailable. */
  tokenUsage?: LlmTokenUsage;
};

export type AgentTurnRequest = {
  /** The whole conversation so far, including earlier turns' tool traffic. */
  messages: ModelMessage[];
  registry: ToolRegistry;
  model: LanguageModel;
  /** Optional custom system prompt for the agent (defaults to `SYSTEM_PROMPT`). */
  systemPrompt?: string;
  /** Cap on tool-calling steps within this one turn. */
  maxSteps: number;
  /** Per-invocation limit for authored browser turns. Simulations have a conversation budget. */
  toolTimeoutMs?: number;
  /**
   * Requests cancellation of the model call and between-step tool settling when
   * the conversation's wall-clock budget expires. The signal is not forwarded to
   * `ToolRegistry.executeTool`; a page operation already in flight may still
   * finish and mutate the DOM after this turn returns.
   */
  abortSignal?: AbortSignal;
  /** Publishes completed work while the turn is still running. */
  onProgress?: (progress: AgentTurnProgress) => void;
};

export type AgentTurnResult = {
  text: string;
  steps: TrajectoryStep[];
  toolCalls: ToolCall[];
  /** Append to `messages` to carry this turn into the next one. */
  responseMessages: ModelMessage[];
  /** Number of LLM generation steps executed in this turn; omitted when not observable. */
  llmSteps?: number;
  /** Aggregated LLM token usage across steps in this turn; omitted when unavailable. */
  tokenUsage?: LlmTokenUsage;
  browserConsoleErrors?: BrowserConsoleError[];
  /** How the turn's tool-calling loop ended (`"completed"`, `"step-limit"`, or `"error"`). */
  termination?: EvalTermination;
  /**
   * Set when the turn did not finish. `steps` still holds whatever the agent
   * managed beforehand: a half-finished turn is exactly what the judge has to
   * work with when a budget expires inside a tool call.
   */
  error?: unknown;
};

/**
 * Pairs each tool call with its result. Matching on `toolCallId` rather than
 * on the tool's name is what keeps two calls to the same tool in one step from
 * being credited with each other's output.
 */
function collectToolCalls(steps: any[]): ToolCall[] {
  const calls: ToolCall[] = [];
  for (const step of steps) {
    for (const call of step.toolCalls ?? []) {
      const matching = (step.toolResults ?? []).find((result: any) =>
        call.toolCallId ? result.toolCallId === call.toolCallId : result.toolName === call.toolName,
      );
      calls.push({
        functionName: call.toolName,
        args: call.input || call.args || call.arguments || {},
        result: matching ? (matching.result ?? matching.output) : undefined,
      });
    }
  }
  return calls;
}

export async function runAgentTurn(request: AgentTurnRequest): Promise<AgentTurnResult> {
  const { messages, registry, model, maxSteps, abortSignal, onProgress } = request;

  const availableToolsPerStep: Tool[][] = [];
  const stepsHistory: TrajectoryStep[] = [];
  const stepUsages: RawTokenUsage[] = [];

  const consoleErrors = () =>
    registry instanceof BrowserToolRegistry ? registry.getBrowserConsoleErrors() : undefined;

  const asTrajectory = (steps: any[]): TrajectoryStep[] =>
    steps.map((step, index) =>
      toTrajectoryStep(step, {
        availableTools: availableToolsPerStep[index] || [],
        fallback: stepsHistory[index],
      }),
    );

  try {
    const executableTools: Record<string, any> = {};
    const rebuildTools = (tools: Tool[]): Tool[] => {
      for (const key of Object.keys(executableTools)) delete executableTools[key];
      const { aiTools, toolsWithProjections } = mapJsonSchemaToAiToolsWithDiagnostics(
        tools,
        // Only authored browser turns request a per-tool deadline. Keep the
        // simulation budget and its pending-attempt policy independent.
        (fnName, args) =>
          request.toolTimeoutMs === undefined
            ? registry.executeTool(fnName, args)
            : executeBrowserTool(registry, fnName, args, request.toolTimeoutMs),
      );
      Object.assign(executableTools, aiTools);
      return toolsWithProjections;
    };
    rebuildTools(registry.getCurrentTools());

    const providerOptions = getOpenAIResponsesProviderOptions(model);
    const stepLimit = createStepLimitCondition(maxSteps);

    const agent = new ToolLoopAgent({
      model,
      tools: executableTools,
      instructions: request.systemPrompt ?? SYSTEM_PROMPT,
      ...(providerOptions ? { providerOptions } : {}),
      // A simulation runs one of these per turn and several turns per case, so
      // cap each turn explicitly rather than falling back to the 20-step default.
      stopWhen: stepLimit.stopWhen,
      onStepFinish: (event: any) => {
        if (event.usage) {
          stepUsages.push(event.usage);
        }
        stepsHistory.push(toTrajectoryStep(event));
        const progressTokenUsage = extractTokenUsage(undefined, stepUsages);
        onProgress?.({
          text: stepsHistory
            .map((step) => step.text)
            .filter(Boolean)
            .join("\n"),
          steps: asTrajectory(stepsHistory),
          toolCalls: collectToolCalls(stepsHistory),
          llmSteps: stepsHistory.length,
          ...(progressTokenUsage ? { tokenUsage: progressTokenUsage } : {}),
        });
      },
      // WebMCP tools belong to the page, so the set changes as the agent
      // navigates. Settle and re-read them before every follow-up step.
      prepareStep: async (options) => {
        abortSignal?.throwIfAborted();
        if (options.stepNumber > 0) {
          await registry.waitForToolsToSettle?.(abortSignal ? { signal: abortSignal } : undefined);
          abortSignal?.throwIfAborted();
        }
        const tools = registry.getCurrentTools();
        const snapshotTools = rebuildTools(tools);
        availableToolsPerStep.push(snapshotTools);
        return undefined;
      },
    });

    const generated = await agent.generate({
      messages,
      ...(abortSignal ? { abortSignal } : {}),
    });

    const rawSteps = generated.steps?.length ? generated.steps : stepsHistory;
    const browserConsoleErrors = consoleErrors();
    const tokenUsage = extractTokenUsage(
      generated.usage,
      stepUsages.length > 0 ? stepUsages : (generated.steps ?? []).map((step) => step.usage),
    );

    return {
      text: generated.text || "",
      steps: asTrajectory(rawSteps),
      toolCalls: collectToolCalls(rawSteps),
      // Use the SDK's accumulated responseMessages (all steps). `response.messages`
      // is only the final step; using it drops earlier tool calls/results from the
      // next turn's history after a turn that ends in assistant text.
      responseMessages: generated.responseMessages ?? [],
      llmSteps: rawSteps.length,
      ...(tokenUsage ? { tokenUsage } : {}),
      termination: stepLimit.wasHit() ? "step-limit" : "completed",
      ...(browserConsoleErrors?.length ? { browserConsoleErrors } : {}),
    };
  } catch (error) {
    const browserConsoleErrors = consoleErrors();
    const tokenUsage = extractTokenUsage(undefined, stepUsages);

    return {
      text: stepsHistory
        .map((step) => step.text)
        .filter(Boolean)
        .join("\n"),
      steps: asTrajectory(stepsHistory),
      toolCalls: collectToolCalls(stepsHistory),
      responseMessages: [],
      llmSteps: stepsHistory.length,
      ...(tokenUsage ? { tokenUsage } : {}),
      termination: "error",
      ...(browserConsoleErrors?.length ? { browserConsoleErrors } : {}),
      error,
    };
  }
}
