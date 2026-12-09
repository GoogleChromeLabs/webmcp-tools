/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Ollama, Message as OllamaMessage, Tool as OllamaTool } from "ollama";
import { Eval, Message } from "../types/evals.js";
import { Tool, ToolCall } from "../types/tools.js";
import { Backend, BrowserEvalResult, LocalEvalResult } from "./index.js";
import { ToolRegistry } from "../evaluator/toolRegistry.js";
import { buildSystemPrompt } from "../evaluator/prompts.js";
import { normalizeTokenUsage } from "../utils/tokenUsage.js";

export class OllamaBackend implements Backend {
  private ollama: Ollama;

  constructor(
    host: string,
    private model: string,
    private systemPrompt?: string,
    private today?: string,
  ) {
    this.ollama = new Ollama({ host });
  }

  async executeLocalEvals(test: Eval, registry: ToolRegistry): Promise<LocalEvalResult> {
    try {
      const prompt = buildSystemPrompt({
        systemPrompt: test.systemPrompt ?? this.systemPrompt,
        today: this.today,
        context: test.context,
      });
      return await this.execute(test.messages, registry.getCurrentTools(), prompt);
    } catch (error) {
      // The case's only request failed, so no step finished.
      return { toolCalls: [], llmSteps: 0, error };
    }
  }

  async executeInBrowserEval(_test: Eval, _registry: ToolRegistry): Promise<BrowserEvalResult> {
    throw new Error("Method not implemented.");
  }

  describe(): string {
    return `Ollama Backend using model: ${this.model}`;
  }

  async execute(
    messages: Message[],
    toolsList: Array<Tool>,
    systemPrompt: string = buildSystemPrompt({
      systemPrompt: this.systemPrompt,
      today: this.today,
    }),
  ): Promise<LocalEvalResult> {
    let ollamaTools: Array<OllamaTool> = toolsList.map((t) => {
      return {
        function: {
          description: t.description,
          name: t.functionName,
          parameters: t.parameters,
          type: "object",
        },
        type: "function",
      };
    });

    let userMessages: Array<OllamaMessage> = messages.map((m) => {
      switch (m.type) {
        case "message":
          return {
            content: m.content,
            role: m.role,
          };

        case "functioncall":
          return {
            role: "model",
            // Technically, `content` is not required by the Ollama REST API, but required
            // by the library type system.
            content: "",
            tool_calls: [
              {
                function: {
                  name: m.name,
                  arguments: m.arguments,
                },
              },
            ],
          };

        case "functionresponse":
          return {
            role: "tool",
            tool_name: m.name,
            content: String(m.response),
          };
      }
    });

    let systemMessage: OllamaMessage = {
      content: systemPrompt,
      role: "system",
    };

    let requestMessages = [systemMessage, ...userMessages];
    const response = await this.ollama.chat({
      model: this.model,
      tools: ollamaTools,
      messages: requestMessages,
      stream: false,
    });

    const toolCalls: Array<ToolCall> = (response.message.tool_calls || []).map((t) => {
      return {
        args: t.function.arguments as Record<string, unknown>,
        functionName: t.function.name,
      };
    });

    const tokenUsage = normalizeTokenUsage({
      inputTokens: response.prompt_eval_count,
      outputTokens: response.eval_count,
    });

    return {
      toolCalls,
      text: response.message.content || undefined,
      // One `chat` request per case, and the tools are not run.
      llmSteps: 1,
      ...(tokenUsage ? { tokenUsage } : {}),
    };
  }
}
