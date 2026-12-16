/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Runs the agent for one turn of a simulated conversation: the simulated user
 * has just said something, and the agent answers — over as many tool-calling
 * steps as it needs — until it produces text.
 *
 * TODO(simulate): this mirrors `backends/vercel.ts#executeInBrowserEval` — the
 * same ToolLoopAgent wiring, the same per-step tool refresh, the same
 * reconciliation of tool calls against their results. It is separate because a
 * simulation needs a conversation that survives across turns, and that method
 * cannot express one: it takes an `Eval` with fixed `messages` and returns
 * nothing that can be fed back in for a second turn. Unifying them means
 * changing the `Backend` interface and every implementation of it, which is
 * not worth doing while the simulation type is still a proposal. Fold this
 * into the backend once it is accepted.
 */

import { LanguageModel, ModelMessage, stepCountIs, ToolLoopAgent } from "ai";
import { BrowserConsoleError, LlmTokenUsage, TrajectoryStep } from "../types/evals.js";
import { Tool, ToolCall } from "../types/tools.js";
import { BrowserToolRegistry } from "../evaluator/browser.js";
import { mapJsonSchemaToVercelTools } from "../evaluator/mappers.js";
import { getOpenAIResponsesProviderOptions } from "../evaluator/models.js";
import { SYSTEM_PROMPT } from "../evaluator/prompts.js";
import { ToolRegistry } from "../evaluator/toolRegistry.js";
import { extractTokenUsage, type RawTokenUsage } from "../utils/tokenUsage.js";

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
    steps.map((step, index) => {
      const fallback = stepsHistory[index];
      const finishReason =
        typeof step.finishReason === "string" && step.finishReason.length > 0
          ? step.finishReason
          : fallback?.finishReason;
      const usage = extractTokenUsage(step.usage) ?? fallback?.usage;
      return {
        text: step.text,
        reasoningText: step.reasoningText,
        toolCalls: step.toolCalls,
        toolResults: step.toolResults,
        availableTools: availableToolsPerStep[index] || [],
        ...(finishReason !== undefined ? { finishReason } : {}),
        ...(usage !== undefined ? { usage } : {}),
      };
    });

  try {
    const executableTools: Record<string, any> = {};
    const rebuildTools = (tools: Tool[]) => {
      for (const key of Object.keys(executableTools)) delete executableTools[key];
      Object.assign(
        executableTools,
        // Deliberately no abort signal here: ToolRegistry.executeTool has no
        // cancellation contract. Aborting the model prevents further agent work,
        // but cannot promise to stop a page tool that has already started.
        mapJsonSchemaToVercelTools(tools, (fnName, args) => registry.executeTool(fnName, args)),
      );
    };
    rebuildTools(registry.getCurrentTools());

    const providerOptions = getOpenAIResponsesProviderOptions(model);

    const agent = new ToolLoopAgent({
      model,
      tools: executableTools,
      instructions: request.systemPrompt ?? SYSTEM_PROMPT,
      ...(providerOptions ? { providerOptions } : {}),
      // The browser eval path leaves this to the SDK's default. A simulation
      // runs one of these per turn and several turns per case, so an agent
      // that will not stop costs real money as well as time.
      stopWhen: stepCountIs(maxSteps),
      onStepFinish: (event: any) => {
        if (event.usage) {
          stepUsages.push(event.usage);
        }
        const finishReason =
          typeof event.finishReason === "string" && event.finishReason.length > 0
            ? event.finishReason
            : undefined;
        const usage = extractTokenUsage(event.usage);
        stepsHistory.push({
          text: event.text,
          reasoningText: event.reasoningText,
          toolCalls: event.toolCalls,
          toolResults: event.toolResults,
          ...(finishReason !== undefined ? { finishReason } : {}),
          ...(usage !== undefined ? { usage } : {}),
        });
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
        rebuildTools(tools);
        availableToolsPerStep.push([...tools]);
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
      responseMessages: generated.response?.messages ?? [],
      llmSteps: rawSteps.length,
      ...(tokenUsage ? { tokenUsage } : {}),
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
      ...(browserConsoleErrors?.length ? { browserConsoleErrors } : {}),
      error,
    };
  }
}
