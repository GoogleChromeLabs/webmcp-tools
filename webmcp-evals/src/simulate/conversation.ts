/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { LanguageModel, ModelMessage } from "ai";
import { LlmTokenUsage, TrajectoryStep } from "../types/evals.js";
import { ToolCall } from "../types/tools.js";
import { SimulationEndReason } from "../types/simulations.js";
import { ToolRegistry } from "../evaluator/toolRegistry.js";
import { sumTokenUsages } from "../utils/tokenUsage.js";
import { AgentTurnProgress, AgentTurnRequest, AgentTurnResult, runAgentTurn } from "./agentTurn.js";
import {
  simulateUserTurn,
  UserTurnRequest,
  UserTurnResult,
  UserVisibleMessage,
} from "./userSimulator.js";
import { TimeoutError, withTimeout } from "./toolSequence.js";

/** One exchange: what the user said, and everything the agent did in reply. */
export type ConversationTurn = {
  /** 1-based. */
  index: number;
  userMessage: string;
  agentText: string;
  steps: TrajectoryStep[];
  toolCalls: ToolCall[];
  /** Number of agent LLM generation steps in this turn; omitted when not observable. */
  llmSteps?: number;
  /** Aggregated agent LLM token usage for this turn; omitted when unavailable. */
  tokenUsage?: LlmTokenUsage;
};

type ConversationRequestBase = {
  maxTurns: number;
  maxDurationMs: number;
  /** Cap on the agent's tool-calling steps within a single turn. */
  maxSteps: number;
  registry: ToolRegistry;
  /** Drives the built-in agent. Not needed when `runAgentTurn` is injected. */
  agentModel?: LanguageModel;
};

export type ConversationRequest = ConversationRequestBase &
  (
    | {
        userScenario: string;
        userModel: LanguageModel;
        userMessage?: never;
      }
    | {
        userMessage: string;
        userScenario?: never;
        userModel?: never;
      }
  );

export type ConversationResult = {
  turns: ConversationTurn[];
  /** The user's parting line, when the user is what ended the conversation. */
  closingMessage?: string;
  turnsUsed: number;
  durationMs: number;
  /** Total agent LLM generation steps across turns that reported them; omitted when unavailable. */
  agentLlmSteps?: number;
  /** Summed agent LLM token usage across turns; omitted when unavailable. */
  agentTokenUsage?: LlmTokenUsage;
  endedBy: SimulationEndReason;
  /** Set only when `endedBy` is `error`. */
  error?: unknown;
};

/** One agent turn as the conversation asks for it. The built-in agent adds `agentModel`. */
export type AgentTurnInput = Omit<AgentTurnRequest, "model">;

/**
 * Injection points, in the shape `executeSmokeEvals` already uses. Tests replace
 * both, so a conversation runs without a model or a browser. `simulate --extension`
 * replaces `runAgentTurn`, so a Chrome extension takes the agent's turns (and
 * `agentModel` is not needed).
 */
export type ConversationDependencies = {
  runAgentTurn?: (request: AgentTurnInput) => Promise<AgentTurnResult>;
  simulateUserTurn?: (
    request: UserTurnRequest,
    model: LanguageModel,
    abortSignal: AbortSignal,
  ) => Promise<UserTurnResult>;
};

/**
 * What the simulated user is shown: the words exchanged, and nothing about how
 * the agent produced them.
 */
function userVisibleTranscript(turns: ConversationTurn[]): UserVisibleMessage[] {
  return turns.flatMap((turn) => [
    { speaker: "user" as const, text: turn.userMessage },
    { speaker: "assistant" as const, text: turn.agentText },
  ]);
}

/**
 * Runs either one direct user message or a simulated user and agent against
 * each other until the user is satisfied, a budget runs out, or something
 * breaks.
 *
 * The verdict is not decided here. Which of those endings occurred is recorded
 * in `endedBy` and handed to the judge as context: a conversation that ran out
 * of turns after the agent already finished the job is a pass, and one the user
 * closed politely after the agent achieved nothing is a failure.
 */
export async function runConversation(
  request: ConversationRequest,
  dependencies: ConversationDependencies = {},
): Promise<ConversationResult> {
  const agentTurn =
    dependencies.runAgentTurn ||
    (async (turn: AgentTurnInput): Promise<AgentTurnResult> => {
      if (!request.agentModel) {
        throw new Error("The conversation needs agentModel or an injected runAgentTurn.");
      }
      return runAgentTurn({ ...turn, model: request.agentModel });
    });
  const userTurn = dependencies.simulateUserTurn || simulateUserTurn;

  const startedAt = Date.now();
  const deadlineAt = startedAt + request.maxDurationMs;
  // The budget is a deadline, not a per-call allowance: whatever a turn spends
  // comes out of what the next one has left.
  const remainingMs = () => deadlineAt - Date.now();

  const turns: ConversationTurn[] = [];
  const history: ModelMessage[] = [];
  let closingMessage: string | undefined;
  let endedBy: SimulationEndReason = "maxTurns";
  let error: unknown;

  try {
    for (let index = 1; index <= request.maxTurns; index++) {
      if (remainingMs() <= 0) {
        endedBy = "timeout";
        break;
      }

      let userReply: UserTurnResult;
      if (request.userMessage !== undefined) {
        userReply = { message: request.userMessage, done: false };
      } else {
        const userController = new AbortController();
        try {
          userReply = await withTimeout(
            userTurn(
              { userScenario: request.userScenario, transcript: userVisibleTranscript(turns) },
              request.userModel,
              userController.signal,
            ),
            remainingMs(),
            "the simulated user",
          );
        } catch (thrown) {
          // A timed-out model call may still be running after Promise.race has
          // settled. Cancel it before the conversation moves on or returns.
          userController.abort();
          throw thrown;
        }
      }

      if (userReply.done) {
        closingMessage = userReply.message;
        endedBy = "user";
        break;
      }
      if (!userReply.message.trim()) {
        // Silence is not an ending the user chose, it is a simulator that
        // failed. Reporting it as a normal close would hide the fault behind a
        // plausible-looking verdict.
        throw new Error("The simulated user produced an empty message.");
      }

      if (remainingMs() <= 0) {
        endedBy = "timeout";
        break;
      }

      const controller = new AbortController();
      let agentResult: AgentTurnResult;
      let agentProgress: AgentTurnProgress | undefined;
      try {
        agentResult = await withTimeout(
          agentTurn({
            messages: [...history, { role: "user", content: userReply.message }],
            registry: request.registry,
            maxSteps: request.maxSteps,
            abortSignal: controller.signal,
            onProgress: (progress) => {
              agentProgress = progress;
            },
          }),
          Math.max(remainingMs(), 1),
          "the agent's turn",
        );
      } catch (thrown) {
        // Stop the model request so it cannot start more work. This signal
        // does not reach ToolRegistry.executeTool: a page operation already in
        // flight may still finish and mutate the DOM after we return. Callers
        // observe whatever DOM state exists when they take their snapshot.
        controller.abort();
        if (agentProgress) {
          turns.push({
            index,
            userMessage: userReply.message,
            agentText: agentProgress.text,
            steps: agentProgress.steps,
            toolCalls: agentProgress.toolCalls,
            ...(typeof agentProgress.llmSteps === "number"
              ? { llmSteps: agentProgress.llmSteps }
              : {}),
            ...(agentProgress.tokenUsage ? { tokenUsage: agentProgress.tokenUsage } : {}),
          });
        }
        throw thrown;
      }

      turns.push({
        index,
        userMessage: userReply.message,
        agentText: agentResult.text,
        steps: agentResult.steps,
        toolCalls: agentResult.toolCalls,
        ...(typeof agentResult.llmSteps === "number" ? { llmSteps: agentResult.llmSteps } : {}),
        ...(agentResult.tokenUsage ? { tokenUsage: agentResult.tokenUsage } : {}),
      });

      if (agentResult.error) {
        // An abort we asked for is the budget expiring, not the agent failing.
        if (
          controller.signal.aborted ||
          agentResult.error instanceof TimeoutError ||
          remainingMs() <= 0
        ) {
          endedBy = "timeout";
        } else {
          endedBy = "error";
          error = agentResult.error;
        }
        break;
      }

      if (request.userMessage !== undefined) {
        endedBy = "singleTurn";
        break;
      }

      history.push({ role: "user", content: userReply.message });
      history.push(...agentResult.responseMessages);
    }
  } catch (thrown) {
    if (thrown instanceof TimeoutError || remainingMs() <= 0) {
      endedBy = "timeout";
    } else {
      endedBy = "error";
      error = thrown;
    }
  }

  let agentLlmStepsSum = 0;
  let hasAgentLlmSteps = false;
  for (const turn of turns) {
    if (typeof turn.llmSteps === "number" && Number.isFinite(turn.llmSteps) && turn.llmSteps >= 0) {
      agentLlmStepsSum += turn.llmSteps;
      hasAgentLlmSteps = true;
    }
  }
  const agentTokenUsage = sumTokenUsages(turns.map((turn) => turn.tokenUsage));

  return {
    turns,
    ...(closingMessage ? { closingMessage } : {}),
    turnsUsed: turns.length,
    durationMs: Date.now() - startedAt,
    ...(hasAgentLlmSteps ? { agentLlmSteps: agentLlmStepsSum } : {}),
    ...(agentTokenUsage ? { agentTokenUsage } : {}),
    endedBy,
    ...(error !== undefined ? { error } : {}),
  };
}
