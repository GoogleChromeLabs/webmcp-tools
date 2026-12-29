/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export type ToolAnnotations = {
  /** The spec's hints (webmachinelearning/webmcp#407). */
  effectHint?: "unknown" | "none" | "modifies" | "consequential";
  outputTrustHint?: "unknown" | "trusted" | "untrusted";
  audienceHint?: "unknown" | "user" | "developer";
  /** The booleans that #407 replaced, still read. */
  readOnlyHint?: boolean;
  consequentialHint?: boolean;
  untrustedContentHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type ToolCall = {
  args: object;
  functionName: string;
  result?: unknown;
};

export type Tool = {
  description: string;
  functionName: string;
  parameters: object;
  /**
   * Optional WebMCP tool return schema from schema.json / browser tools.
   * `null` means omitted. Preserve through loaders; do not invent.
   * Native browser exposure depends on Puppeteer feature detection
   * (puppeteer#15579 landed in 26.1.0; this package may still pin an older client).
   */
  outputSchema?: object | null;
  /**
   * Diagnostics for provider projection (e.g. oneOf/anyOf stripped for AI SDK).
   * Source input is already cloned by sanitizeSchema — this records what changed.
   */
  schemaProjection?: SchemaProjectionDiagnostic;
  annotations?: ToolAnnotations;
};

export type SchemaProjectionDiagnostic = {
  strippedOneOfPaths: string[];
  strippedAnyOfPaths: string[];
};

export type ToolsSchema = {
  tools: ToolSchema[];
};

export type ToolSchema = {
  name: string;
  description: string;
  inputSchema?: object | null;
  outputSchema?: object | null;
  annotations?: ToolAnnotations;
};
