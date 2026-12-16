/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export type ToolAnnotations = {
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
  annotations?: ToolAnnotations;
};

export type ToolsSchema = {
  tools: [ToolSchema];
};

export type ToolSchema = {
  name: string;
  description: string;
  inputSchema: object | null;
  outputSchema: object | null;
  annotations?: ToolAnnotations;
};
