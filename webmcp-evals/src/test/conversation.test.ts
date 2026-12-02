/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { describe, it } from "node:test";
import { runConversation, ConversationDependencies } from "../simulate/conversation.js";
import { AgentTurnRequest, AgentTurnResult } from "../simulate/agentTurn.js";
import { UserTurnRequest, UserTurnResult } from "../simulate/userSimulator.js";

const registry: any = { getCurrentTools: () => [], executeTool: async () => ({}) };

function request(overrides: Record<string, unknown> = {}) {
  return {
    userScenario: "You need a jacket.",
    maxTurns: 4,
    maxDurationMs: 5_000,
    maxSteps: 6,
    registry,
    agentModel: {} as any,
    userModel: {} as any,
    ...overrides,
  };
}

/** Replays a scripted user, then repeats its last line forever. */
function scriptedUser(replies: UserTurnResult[]) {
  const seen: UserTurnRequest[] = [];
  const fn = async (userRequest: UserTurnRequest): Promise<UserTurnResult> => {
    seen.push(userRequest);
    return replies[Math.min(seen.length - 1, replies.length - 1)];
  };
  return { fn, seen };
}

function agentReplying(text: string, overrides: Partial<AgentTurnResult> = {}) {
  const seen: AgentTurnRequest[] = [];
  const fn = async (agentRequest: AgentTurnRequest): Promise<AgentTurnResult> => {
    seen.push(agentRequest);
    return {
      text,
      steps: [],
      toolCalls: [],
      responseMessages: [{ role: "assistant", content: text }],
      ...overrides,
    };
  };
  return { fn, seen };
}

function deps(user: any, agent: any): ConversationDependencies {
  return { simulateUserTurn: user, runAgentTurn: agent };
}

describe("runConversation", () => {
  it("ends when the user says it is finished, and keeps its parting line", async () => {
    const user = scriptedUser([
      { message: "I need a jacket.", done: false },
      { message: "Perfect, thanks.", done: true },
    ]);
    const agent = agentReplying("Added a leather jacket to your cart.");

    const result = await runConversation(request(), deps(user.fn, agent.fn));

    assert.strictEqual(result.endedBy, "user");
    assert.strictEqual(result.turnsUsed, 1);
    assert.strictEqual(result.agentTurnsStarted, 1);
    assert.strictEqual(result.closingMessage, "Perfect, thanks.");
    assert.strictEqual(result.turns[0].agentText, "Added a leather jacket to your cart.");
  });

  it("ends on the turn budget without calling the conversation a failure", async () => {
    const user = scriptedUser([{ message: "And another one?", done: false }]);
    const agent = agentReplying("Done.");

    const result = await runConversation(request({ maxTurns: 3 }), deps(user.fn, agent.fn));

    assert.strictEqual(result.endedBy, "maxTurns");
    assert.strictEqual(result.turnsUsed, 3);
    assert.strictEqual(result.error, undefined);
  });

  it("runs one direct user message without invoking the simulated user", async () => {
    const agent = agentReplying("Added the jacket.");
    const simulatedUser = async (): Promise<UserTurnResult> => {
      throw new Error("the simulated user must not run");
    };

    const result = await runConversation(
      request({
        userScenario: undefined,
        userMessage: "Add the black jacket to my cart.",
        userModel: undefined,
        maxTurns: 1,
      }),
      deps(simulatedUser, agent.fn),
    );

    assert.strictEqual(result.endedBy, "singleTurn");
    assert.strictEqual(result.turnsUsed, 1);
    assert.strictEqual(result.turns[0].userMessage, "Add the black jacket to my cart.");
    assert.deepStrictEqual(agent.seen[0].messages, [
      { role: "user", content: "Add the black jacket to my cart." },
    ]);
  });

  it("ends on the clock when the agent will not return", async () => {
    const user = scriptedUser([{ message: "I need a jacket.", done: false }]);
    const stuckAgent = async (): Promise<AgentTurnResult> => await new Promise(() => {});

    const startedAt = Date.now();
    const result = await runConversation(request({ maxDurationMs: 60 }), deps(user.fn, stuckAgent));

    assert.strictEqual(result.endedBy, "timeout");
    assert.ok(Date.now() - startedAt < 2_000, "the budget must not be waited out");
    assert.strictEqual(result.error, undefined, "a timeout is not an error");
    // The turn left no trace, so only this count says that the agent was asked.
    assert.strictEqual(result.turnsUsed, 0);
    assert.strictEqual(result.agentTurnsStarted, 1);
  });

  it("keeps the turns completed before the clock ran out", async () => {
    let calls = 0;
    const user = scriptedUser([{ message: "Keep going.", done: false }]);
    const agent = async (): Promise<AgentTurnResult> => {
      calls++;
      if (calls > 1) return await new Promise(() => {});
      return {
        text: "First reply.",
        steps: [],
        toolCalls: [],
        responseMessages: [{ role: "assistant", content: "First reply." }],
      };
    };

    const result = await runConversation(request({ maxDurationMs: 120 }), deps(user.fn, agent));

    assert.strictEqual(result.endedBy, "timeout");
    assert.strictEqual(result.turnsUsed, 1);
    assert.strictEqual(result.turns[0].agentText, "First reply.");
  });

  it("keeps completed steps from the active turn when its next step times out", async () => {
    const user = scriptedUser([{ message: "Add the jacket.", done: false }]);
    let signal: AbortSignal | undefined;
    const stuckAgent = async (agentRequest: AgentTurnRequest): Promise<AgentTurnResult> => {
      signal = agentRequest.abortSignal;
      agentRequest.onProgress?.({
        text: "",
        steps: [
          {
            text: "",
            toolCalls: [
              { toolName: "addToCart", toolCallId: "call-1", input: { productId: "p3" } },
            ],
            toolResults: [{ toolName: "addToCart", toolCallId: "call-1", result: "p3 added" }],
            availableTools: [],
          },
        ],
        toolCalls: [{ functionName: "addToCart", args: { productId: "p3" }, result: "p3 added" }],
      });
      return await new Promise(() => {});
    };

    const result = await runConversation(request({ maxDurationMs: 60 }), deps(user.fn, stuckAgent));

    assert.strictEqual(result.endedBy, "timeout");
    assert.strictEqual(result.turnsUsed, 1);
    assert.strictEqual(result.turns[0].userMessage, "Add the jacket.");
    assert.strictEqual(result.turns[0].steps.length, 1);
    assert.deepStrictEqual(result.turns[0].toolCalls, [
      { functionName: "addToCart", args: { productId: "p3" }, result: "p3 added" },
    ]);
    assert.strictEqual(signal!.aborted, true);
  });

  it("aborts the turn it walked away from", async () => {
    const user = scriptedUser([{ message: "I need a jacket.", done: false }]);
    let signal: AbortSignal | undefined;
    const stuckAgent = async (agentRequest: AgentTurnRequest): Promise<AgentTurnResult> => {
      signal = agentRequest.abortSignal;
      return await new Promise(() => {});
    };

    await runConversation(request({ maxDurationMs: 60 }), deps(user.fn, stuckAgent));

    assert.ok(signal, "the agent should have been given a signal");
    assert.strictEqual(signal!.aborted, true);
  });

  it("aborts the simulated user request it walked away from", async () => {
    let signal: AbortSignal | undefined;
    const stuckUser = async (
      _userRequest: UserTurnRequest,
      _model: unknown,
      abortSignal?: AbortSignal,
    ): Promise<UserTurnResult> => {
      signal = abortSignal;
      return await new Promise(() => {});
    };
    const agent = agentReplying("never reached");

    const result = await runConversation(request({ maxDurationMs: 60 }), deps(stuckUser, agent.fn));

    assert.strictEqual(result.endedBy, "timeout");
    assert.ok(signal, "the simulated user should have been given a signal");
    assert.strictEqual(signal!.aborted, true);
  });

  it("reports an agent failure as an error, with the steps it managed first", async () => {
    const user = scriptedUser([{ message: "I need a jacket.", done: false }]);
    const agent = agentReplying("", {
      error: new Error("page crashed"),
      steps: [{ text: "Looking for jackets" }],
    });

    const result = await runConversation(request(), deps(user.fn, agent.fn));

    assert.strictEqual(result.endedBy, "error");
    assert.strictEqual((result.error as Error).message, "page crashed");
    assert.strictEqual(result.turnsUsed, 1);
    assert.deepStrictEqual(result.turns[0].steps, [{ text: "Looking for jackets" }]);
  });

  it("reports a broken simulated user rather than a tidy ending", async () => {
    const user = scriptedUser([{ message: "   ", done: false }]);
    const agent = agentReplying("never reached");

    const result = await runConversation(request(), deps(user.fn, agent.fn));

    assert.strictEqual(result.endedBy, "error");
    assert.match((result.error as Error).message, /empty message/i);
    assert.strictEqual(agent.seen.length, 0);
    assert.strictEqual(result.agentTurnsStarted, 0);
  });

  it("carries the agent's own tool traffic into the next turn", async () => {
    const user = scriptedUser([
      { message: "I need a jacket.", done: false },
      { message: "Buy it.", done: false },
      { message: "Thanks.", done: true },
    ]);
    const agent = agentReplying("Found one.");

    await runConversation(request(), deps(user.fn, agent.fn));

    assert.strictEqual(agent.seen.length, 2);
    assert.deepStrictEqual(agent.seen[1].messages, [
      { role: "user", content: "I need a jacket." },
      { role: "assistant", content: "Found one." },
      { role: "user", content: "Buy it." },
    ]);
  });

  it("shows the user the words exchanged and none of the machinery", async () => {
    const user = scriptedUser([
      { message: "I need a jacket.", done: false },
      { message: "Thanks.", done: true },
    ]);
    const agent = agentReplying("Found one.", {
      toolCalls: [{ functionName: "searchProducts", args: { query: "jacket" }, result: "3 hits" }],
      steps: [{ text: "searching", toolCalls: [{ toolName: "searchProducts" }] }],
    });

    await runConversation(request(), deps(user.fn, agent.fn));

    const shownToUser = JSON.stringify(user.seen[1].transcript);
    assert.deepStrictEqual(user.seen[1].transcript, [
      { speaker: "user", text: "I need a jacket." },
      { speaker: "assistant", text: "Found one." },
    ]);
    assert.ok(!shownToUser.includes("searchProducts"), "tool traffic leaked to the user");
  });

  it("reports how long the conversation took", async () => {
    const user = scriptedUser([{ message: "Thanks.", done: true }]);
    const agent = agentReplying("Hello.");

    const result = await runConversation(request(), deps(user.fn, agent.fn));

    assert.strictEqual(result.turnsUsed, 0);
    assert.ok(result.durationMs >= 0);
    assert.strictEqual(result.endedBy, "user");
  });

  it("records each turn's LLM steps and token usage, also for a turn the budget cut off", async () => {
    const user = scriptedUser([
      { message: "Find a jacket.", done: false },
      { message: "Add it to cart.", done: false },
      { message: "Thanks.", done: true },
    ]);
    let turnNumber = 0;
    const agent = async (): Promise<AgentTurnResult> => {
      turnNumber++;
      return turnNumber === 1
        ? {
            text: "Found one.",
            steps: [{ text: "Found one." }],
            toolCalls: [],
            responseMessages: [{ role: "assistant", content: "Found one." }],
            llmSteps: 2,
            tokenUsage: { inputTokens: 100, outputTokens: 30, totalTokens: 130 },
          }
        : {
            text: "Added.",
            steps: [{ text: "Added." }],
            toolCalls: [],
            responseMessages: [{ role: "assistant", content: "Added." }],
            llmSteps: 1,
            tokenUsage: { inputTokens: 140, outputTokens: 20, totalTokens: 160 },
          };
    };

    const result = await runConversation(request(), deps(user.fn, agent));
    assert.deepStrictEqual(
      result.turns.map((turn) => [turn.llmSteps, turn.tokenUsage]),
      [
        [2, { inputTokens: 100, outputTokens: 30, totalTokens: 130 }],
        [1, { inputTokens: 140, outputTokens: 20, totalTokens: 160 }],
      ],
    );
    assert.strictEqual(result.agentTurnsStarted, 2);

    const timeoutUser = scriptedUser([{ message: "Do something slow.", done: false }]);
    const slowAgent = async (turnRequest: AgentTurnRequest): Promise<AgentTurnResult> => {
      turnRequest.onProgress?.({
        text: "Step 1 done",
        steps: [{ text: "Step 1 done" }],
        toolCalls: [],
        llmSteps: 1,
        tokenUsage: { inputTokens: 70, outputTokens: 12, totalTokens: 82 },
      });
      return await new Promise(() => {});
    };

    const timedOut = await runConversation(
      request({ maxDurationMs: 60 }),
      deps(timeoutUser.fn, slowAgent),
    );
    assert.strictEqual(timedOut.endedBy, "timeout");
    assert.strictEqual(timedOut.turns.length, 1);
    assert.strictEqual(timedOut.turns[0].llmSteps, 1);
    assert.deepStrictEqual(timedOut.turns[0].tokenUsage, {
      inputTokens: 70,
      outputTokens: 12,
      totalTokens: 82,
    });
  });

  it("leaves LLM steps and token usage out of turns that do not report them (e.g. extension runs)", async () => {
    const user = scriptedUser([
      { message: "Remove the hat.", done: false },
      { message: "Done.", done: true },
    ]);
    const extensionLikeAgent = agentReplying("Removed.", {
      steps: [{ toolCalls: [{ toolName: "removeFromCart" }] }, { text: "Removed." }],
    });

    const result = await runConversation(request(), deps(user.fn, extensionLikeAgent.fn));
    assert.ok(!("llmSteps" in result.turns[0]));
    assert.ok(!("tokenUsage" in result.turns[0]));
  });
});
