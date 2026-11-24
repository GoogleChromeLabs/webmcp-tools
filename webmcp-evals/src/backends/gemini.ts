/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Content, FunctionDeclaration, GenerateContentResponse, GoogleGenAI } from "@google/genai";
import { Eval, LlmTokenUsage, Message } from "../types/evals.js";
import { Tool, ToolCall } from "../types/tools.js";
import { Backend, BrowserEvalResult, LocalEvalResult } from "./index.js";
import { ToolRegistry } from "../evaluator/toolRegistry.js";
import { normalizeTokenUsage } from "../utils/tokenUsage.js";

/** Adds two counts that may each be missing. The sum is unknown only when both are. */
function addKnown(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
}

/**
 * Maps Gemini usage metadata to the counts the `vercel` backend reports for
 * Google models, so that runs with either backend can be compared: tool-use
 * prompt tokens count as input, and thinking tokens count as output.
 */
function tokenUsageOf(usage: GenerateContentResponse["usageMetadata"]): LlmTokenUsage | undefined {
  if (!usage) return undefined;
  return normalizeTokenUsage({
    inputTokens: addKnown(usage.promptTokenCount, usage.toolUsePromptTokenCount),
    outputTokens: addKnown(usage.candidatesTokenCount, usage.thoughtsTokenCount),
    totalTokens: usage.totalTokenCount,
  });
}

export class GeminiBackend implements Backend {
  private googleGenAI: GoogleGenAI;

  constructor(
    apiKey: string,
    private model: string,
    private systemPrompt: string,
  ) {
    this.googleGenAI = new GoogleGenAI({ apiKey });
  }

  async executeLocalEvals(test: Eval, registry: ToolRegistry): Promise<LocalEvalResult> {
    try {
      return await this.execute(test.messages, registry.getCurrentTools());
    } catch (error) {
      // The case's only request failed, so no step finished.
      return { toolCalls: [], llmSteps: 0, error };
    }
  }

  async executeInBrowserEval(_test: Eval, _registry: ToolRegistry): Promise<BrowserEvalResult> {
    throw new Error("Method not implemented.");
  }

  describe(): string {
    return `Gemini Backend using model: ${this.model}`;
  }

  async execute(messages: Message[], toolsList: Array<Tool>): Promise<LocalEvalResult> {
    // Map WebMCP tool outputSchema → FunctionDeclaration.responseJsonSchema
    // (tool-result schema). Not top-level generateContent responseJsonSchema.
    // Omit when null/absent. Stubbed request-capture tests prove serialization only.
    const functionDeclarations: Array<FunctionDeclaration> = toolsList.map((t) => {
      const declaration: FunctionDeclaration = {
        name: t.functionName,
        description: t.description,
        parametersJsonSchema: t.parameters,
      };
      if (t.outputSchema && typeof t.outputSchema === "object") {
        declaration.responseJsonSchema = t.outputSchema;
      }
      return declaration;
    });

    const contents: Array<Content> = messages.map((m) => {
      switch (m.type) {
        case "message":
          return {
            role: m.role,
            parts: [{ text: m.content }],
          };

        case "functioncall":
          return {
            role: "model",
            parts: [
              {
                functionCall: {
                  name: m.name,
                  args: m.arguments as Record<string, unknown>,
                },
              },
            ],
          };

        case "functionresponse":
          return {
            role: "user",
            parts: [
              {
                functionResponse: {
                  name: m.name,
                  response: m.response as Record<string, unknown>,
                },
              },
            ],
          };
      }
    });

    const request = {
      model: this.model,
      contents: contents,
      config: {
        systemInstruction: this.systemPrompt,
        tools: [{ functionDeclarations: functionDeclarations }],
      },
    };

    const response = await this.googleGenAI.models.generateContent(request);

    const toolCalls: Array<ToolCall> = (response.functionCalls || [])
      .filter((f) => f.name && f.args)
      .map((f) => {
        return {
          args: f.args as Record<string, unknown>,
          functionName: f.name!,
        };
      });

    const textParts = response.candidates?.[0]?.content?.parts
      ?.map((p) => p.text)
      .filter((t): t is string => Boolean(t))
      .join("");

    const tokenUsage = tokenUsageOf(response.usageMetadata);

    return {
      toolCalls,
      text: textParts || undefined,
      // One `generateContent` request per case, and the tools are not run.
      llmSteps: 1,
      ...(tokenUsage ? { tokenUsage } : {}),
    };
  }
}
