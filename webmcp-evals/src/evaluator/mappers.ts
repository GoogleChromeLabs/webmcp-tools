/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { tool as defineTool, jsonSchema, Tool as VercelTool } from "ai";
import { Tool, ToolAnnotations } from "../types/tools.js";
import { formatToolDescription } from "./prompts.js";
import type { WebMCPTool } from "puppeteer-core";

export function mapMessages(messages: any[]): any[] {
  return messages.map((m) => {
    if (m.type === "functioncall") {
      return {
        role: "assistant",
        content: [
          { type: "tool-call", toolName: m.name, toolCallId: "call-" + m.name, input: m.arguments },
        ],
      };
    } else if (m.type === "functionresponse") {
      return {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolName: m.name,
            toolCallId: "call-" + m.name,
            output: { type: "json", value: m.response?.result ?? m.response },
          },
        ],
      };
    } else {
      return { role: (m.role === "model" ? "assistant" : m.role) as any, content: m.content || "" };
    }
  });
}

/**
 * Sanitizes WebMCP JSON schema by removing oneOf and anyOf keywords.
 *
 * Prevents "only allowed for STRING type" errors when passing the
 * jsonSchema()-converted schema to the AI SDK.
 */
export function sanitizeSchema(obj: any): any {
  if (!obj || typeof obj !== "object") return obj;
  const clone = JSON.parse(JSON.stringify(obj));
  function sanitize(node: any) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(sanitize);
      return;
    }
    if (node.oneOf) delete node.oneOf;
    if (node.anyOf) delete node.anyOf;
    for (const key of Object.keys(node)) {
      sanitize(node[key]);
    }
  }
  sanitize(clone);
  return clone;
}

/**
 * Convert WebMCP tool definitions into the Vercel AI SDK tool shape.
 *
 * When `execute` is provided, each generated tool gains an `execute`
 * function that delegates to it, keyed by tool name. This turns tools
 * from pure schemas into callables and, combined with a
 * `stopWhen: stepCountIs(N > 1)` on `generateText`, lets the model loop
 * across multiple tool-calling turns — which is what `executeLocalEvals`
 * uses to drive multi-step trajectories via `MockResolver`.
 *
 * When `execute` is omitted, tools are returned as pure schemas and the
 * SDK terminates after the first assistant turn — the legacy behavior.
 */
export function mapJsonSchemaToVercelTools(
  inputTools: Tool[],
  execute?: (functionName: string, args: Record<string, unknown>) => unknown | Promise<unknown>,
): Record<string, any> {
  const tools: Record<string, any> = {};
  inputTools.forEach((toolDef: any) => {
    const hasParams = toolDef.parameters && Object.keys(toolDef.parameters).length > 0;
    const rawParams = hasParams ? toolDef.parameters : { type: "object", properties: {} };
    const parameters = sanitizeSchema(rawParams);

    tools[toolDef.functionName] = defineTool({
      description: toolDef.description,
      inputSchema: jsonSchema(parameters),
      // Explicitly non-strict: WebMCP schemas are intentionally loose (open
      // properties, optional fields, sanitized oneOf/anyOf) and strict
      // structured-output validation rejects them.
      strict: false,
      execute: execute ? async (args: any) => execute(toolDef.functionName, args) : undefined,
    } as VercelTool);
  });

  return tools;
}

/**
 * Normalizes raw tool configurations dynamically fetched from the browser loop.
 */
export function mapRawBrowserToolsToConfig(rawTools: WebMCPTool[]): Tool[] {
  return rawTools.map((t) => {
    const annotations = t.annotations as ToolAnnotations | undefined;
    return {
      description: formatToolDescription(t.description, annotations),
      functionName: t.name,
      parameters: t.inputSchema || {},
      ...(annotations ? { annotations } : {}),
    };
  });
}
