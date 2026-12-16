/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TrajectoryStep } from "../types/evals.js";
import type { Tool } from "../types/tools.js";
import { extractTokenUsage, type RawTokenUsage } from "./tokenUsage.js";

/**
 * Normalizes a raw AI SDK step or `onStepFinish` event into a `TrajectoryStep`,
 * preserving per-step `finishReason` and `usage` when available (without
 * zero-filling missing token counts).
 */
export function toTrajectoryStep(
  step: {
    text?: string;
    reasoningText?: string;
    toolCalls?: any[];
    toolResults?: any[];
    finishReason?: unknown;
    usage?: RawTokenUsage | null;
  },
  extra?: { availableTools?: Tool[]; fallback?: TrajectoryStep },
): TrajectoryStep {
  const finishReason =
    typeof step.finishReason === "string" && step.finishReason.length > 0
      ? step.finishReason
      : extra?.fallback?.finishReason;
  const usage = extractTokenUsage(step.usage) ?? extra?.fallback?.usage;
  return {
    text: step.text,
    reasoningText: step.reasoningText,
    toolCalls: step.toolCalls,
    toolResults: step.toolResults,
    ...(extra?.availableTools !== undefined ? { availableTools: extra.availableTools } : {}),
    ...(finishReason !== undefined ? { finishReason } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}
