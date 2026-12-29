/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { tool as defineTool, jsonSchema, Tool as AiTool } from "ai";
import type { SchemaProjectionFinding } from "../types/evals.js";
import { Tool, ToolSchema, ToolAnnotations, SchemaProjectionDiagnostic } from "../types/tools.js";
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
 *
 * Compatibility behavior is intentional — do not remove globally without
 * proving provider support. Use {@link sanitizeSchemaWithDiagnostics} when
 * callers need to report what was stripped. The source input is not mutated.
 */
export function sanitizeSchema(obj: any): any {
  return sanitizeSchemaWithDiagnostics(obj).sanitized;
}

const SCHEMA_MAP_KEYWORDS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);
const LITERAL_DATA_KEYWORDS = new Set(["default", "const", "enum", "examples"]);

export function sanitizeSchemaWithDiagnostics(obj: any): {
  sanitized: any;
  diagnostic: SchemaProjectionDiagnostic;
} {
  const diagnostic: SchemaProjectionDiagnostic = {
    strippedOneOfPaths: [],
    strippedAnyOfPaths: [],
  };
  if (!obj || typeof obj !== "object") {
    return { sanitized: obj, diagnostic };
  }
  const clone = JSON.parse(JSON.stringify(obj));
  function sanitize(node: any, pathPrefix: string, isSchemaNode: boolean) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach((item, i) => sanitize(item, `${pathPrefix}[${i}]`, true));
      return;
    }
    if (isSchemaNode) {
      if (Object.hasOwn(node, "oneOf") && node.oneOf !== undefined) {
        diagnostic.strippedOneOfPaths.push(pathPrefix || "$");
        delete node.oneOf;
      }
      if (Object.hasOwn(node, "anyOf") && node.anyOf !== undefined) {
        diagnostic.strippedAnyOfPaths.push(pathPrefix || "$");
        delete node.anyOf;
      }
    }
    for (const key of Object.keys(node)) {
      const childPath = pathPrefix ? `${pathPrefix}.${key}` : key;
      if (isSchemaNode) {
        if (LITERAL_DATA_KEYWORDS.has(key)) continue;
        if (SCHEMA_MAP_KEYWORDS.has(key)) {
          sanitize(node[key], childPath, false);
          continue;
        }
      }
      // Inside a schema-map container (e.g. `properties`), each entry value is a schema node.
      sanitize(node[key], childPath, true);
    }
  }
  sanitize(clone, "", true);
  return { sanitized: clone, diagnostic };
}

/**
 * Load static schema.json tool entries into the normalized Tool shape,
 * preserving optional `outputSchema` (absent → null).
 */
export function mapToolSchemaEntriesToTools(entries: ToolSchema[]): Tool[] {
  return entries.map((t) => ({
    description: formatToolDescription(t.description, t.annotations),
    functionName: t.name,
    parameters: t.inputSchema || {},
    outputSchema: t.outputSchema ?? null,
    ...(t.annotations ? { annotations: t.annotations } : {}),
  }));
}

/**
 * Convert WebMCP tool definitions into the AI SDK tool shape and return
 * non-mutated `Tool` copies with `schemaProjection` attached wherever
 * `oneOf`/`anyOf` keywords were stripped.
 */
export function mapJsonSchemaToAiToolsWithDiagnostics(
  inputTools: Tool[],
  execute?: (functionName: string, args: Record<string, unknown>) => unknown | Promise<unknown>,
): {
  aiTools: Record<string, any>;
  toolsWithProjections: Tool[];
  projections: SchemaProjectionSummary[];
} {
  const aiTools: Record<string, any> = {};
  const toolsWithProjections: Tool[] = [];
  for (const toolDef of inputTools) {
    const hasParams = toolDef.parameters && Object.keys(toolDef.parameters).length > 0;
    const rawParams = hasParams ? toolDef.parameters : { type: "object", properties: {} };
    const { sanitized: parameters, diagnostic } = sanitizeSchemaWithDiagnostics(rawParams);
    const hasStripped =
      diagnostic.strippedOneOfPaths.length > 0 || diagnostic.strippedAnyOfPaths.length > 0;

    const { schemaProjection: _ignored, ...rest } = toolDef;
    toolsWithProjections.push(
      hasStripped ? { ...rest, schemaProjection: diagnostic } : { ...rest },
    );

    aiTools[toolDef.functionName] = defineTool({
      description: toolDef.description,
      inputSchema: jsonSchema(parameters),
      // Explicitly non-strict: WebMCP schemas are intentionally loose (open
      // properties, optional fields, sanitized oneOf/anyOf) and strict
      // structured-output validation rejects them.
      strict: false,
      execute: execute ? async (args: any) => execute(toolDef.functionName, args) : undefined,
    } as AiTool);
  }

  const projections = collectSchemaProjectionsFromResults({
    schemaProjections: collectSchemaProjectionSummaries(toolsWithProjections),
  });
  return { aiTools, toolsWithProjections, projections };
}

/**
 * Convert WebMCP tool definitions into the AI SDK tool shape without mutating
 * the input `Tool` objects.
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
export function mapJsonSchemaToAiTools(
  inputTools: Tool[],
  execute?: (functionName: string, args: Record<string, unknown>) => unknown | Promise<unknown>,
): Record<string, any> {
  return mapJsonSchemaToAiToolsWithDiagnostics(inputTools, execute).aiTools;
}

/**
 * Compute sorted, deduplicated schema-projection findings for a static list of
 * `Tool` definitions without mutating them.
 */
export function collectSchemaProjectionsForTools(tools: Tool[]): SchemaProjectionSummary[] {
  const findings: SchemaProjectionSummary[] = [];
  for (const toolDef of tools) {
    const hasParams = toolDef.parameters && Object.keys(toolDef.parameters).length > 0;
    const rawParams = hasParams ? toolDef.parameters : { type: "object", properties: {} };
    const { diagnostic } = sanitizeSchemaWithDiagnostics(rawParams);
    if (diagnostic.strippedOneOfPaths.length > 0 || diagnostic.strippedAnyOfPaths.length > 0) {
      findings.push({
        functionName: toolDef.functionName,
        strippedOneOfPaths: diagnostic.strippedOneOfPaths,
        strippedAnyOfPaths: diagnostic.strippedAnyOfPaths,
      });
    }
  }
  return collectSchemaProjectionsFromResults({ schemaProjections: findings });
}

export type SchemaProjectionSummary = SchemaProjectionFinding;

/**
 * Collect tools that lost oneOf/anyOf paths during provider projection.
 * Used by console and HTML reporters — attachment alone is not a visible contract.
 */
export function collectSchemaProjectionSummaries(tools: Tool[]): SchemaProjectionSummary[] {
  const out: SchemaProjectionSummary[] = [];
  for (const tool of tools) {
    const proj = tool.schemaProjection;
    if (!proj) continue;
    if (proj.strippedOneOfPaths.length === 0 && proj.strippedAnyOfPaths.length === 0) {
      continue;
    }
    out.push({
      functionName: tool.functionName,
      strippedOneOfPaths: [...proj.strippedOneOfPaths],
      strippedAnyOfPaths: [...proj.strippedAnyOfPaths],
    });
  }
  return out;
}

/** Human-readable detail fragment for a single projection summary (empty when none). */
export function formatSchemaProjectionDetails(summary: SchemaProjectionSummary): string {
  const parts: string[] = [];
  if (summary.strippedOneOfPaths.length > 0) {
    parts.push(`oneOf@${summary.strippedOneOfPaths.join(",")}`);
  }
  if (summary.strippedAnyOfPaths.length > 0) {
    parts.push(`anyOf@${summary.strippedAnyOfPaths.join(",")}`);
  }
  return parts.length > 0 ? `stripped ${parts.join("; ")}` : "";
}

/** Human-readable lines for schema projection diagnostics (empty when none). */
export function formatSchemaProjectionReport(summaries: SchemaProjectionSummary[]): string[] {
  return summaries
    .map((s) => {
      const details = formatSchemaProjectionDetails(s);
      return details ? `${s.functionName}: ${details}` : "";
    })
    .filter(Boolean);
}

/**
 * Gather projection summaries from:
 * 1. Top-level `schemaProjections` on TestResults / SimulationResults,
 * 2. Every `availableTools` entry in `results[].trajectory` (browser path), and
 * 3. Every `availableTools` entry in `results[].conversation.turns[].steps` (simulate path).
 *
 * Paths for the same tool name are merged (unique union) so dynamic tool updates
 * across browser steps do not drop newly stripped paths. Results are sorted by
 * `functionName`.
 */
export function collectSchemaProjectionsFromResults(results: {
  results?: Array<{
    trajectory?: Array<{ availableTools?: Tool[] }>;
    conversation?: { turns?: Array<{ steps?: Array<{ availableTools?: Tool[] }> }> };
  }>;
  schemaProjections?: SchemaProjectionSummary[];
}): SchemaProjectionSummary[] {
  const byName = new Map<string, { oneOf: Set<string>; anyOf: Set<string> }>();
  const record = (summary: SchemaProjectionSummary) => {
    if (summary.strippedOneOfPaths.length === 0 && summary.strippedAnyOfPaths.length === 0) {
      return;
    }
    let entry = byName.get(summary.functionName);
    if (!entry) {
      entry = { oneOf: new Set(), anyOf: new Set() };
      byName.set(summary.functionName, entry);
    }
    for (const p of summary.strippedOneOfPaths) entry.oneOf.add(p);
    for (const p of summary.strippedAnyOfPaths) entry.anyOf.add(p);
  };

  for (const summary of results.schemaProjections ?? []) {
    record(summary);
  }
  for (const result of results.results ?? []) {
    for (const step of result.trajectory ?? []) {
      for (const summary of collectSchemaProjectionSummaries(step.availableTools ?? [])) {
        record(summary);
      }
    }
    for (const turn of result.conversation?.turns ?? []) {
      for (const step of turn.steps ?? []) {
        for (const summary of collectSchemaProjectionSummaries(step.availableTools ?? [])) {
          record(summary);
        }
      }
    }
  }
  return [...byName.entries()]
    .map(([functionName, { oneOf, anyOf }]) => ({
      functionName,
      strippedOneOfPaths: [...oneOf],
      strippedAnyOfPaths: [...anyOf],
    }))
    .sort((a, b) => a.functionName.localeCompare(b.functionName));
}

/** Puppeteer exposes CDP names. Static tools and the prompt formatter use WebMCP hints. */
function normalizeBrowserAnnotations(
  raw: WebMCPTool["annotations"] & (ToolAnnotations | undefined),
): ToolAnnotations | undefined {
  if (!raw) return undefined;
  const { readOnly, consequential, untrustedContent, ...annotations } = raw;
  if (readOnly !== undefined) annotations.readOnlyHint ??= readOnly;
  if (consequential !== undefined) annotations.consequentialHint ??= consequential;
  if (untrustedContent !== undefined) annotations.untrustedContentHint ??= untrustedContent;
  return annotations;
}

/**
 * Normalizes raw tool configurations dynamically fetched from the browser loop.
 *
 * Preserves `outputSchema` when Puppeteer exposes it (26.1.0+, puppeteer#15579).
 * Older clients may lack the field — treat missing as `null`.
 */
export function mapRawBrowserToolsToConfig(rawTools: WebMCPTool[]): Tool[] {
  return rawTools.map((t) => {
    const annotations = normalizeBrowserAnnotations(t.annotations);
    const withOutput = t as WebMCPTool & { outputSchema?: object | null };
    return {
      description: formatToolDescription(t.description, annotations),
      functionName: t.name,
      parameters: t.inputSchema || {},
      outputSchema: withOutput.outputSchema ?? null,
      ...(annotations ? { annotations } : {}),
    };
  });
}
