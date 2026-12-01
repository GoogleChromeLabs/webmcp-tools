/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LlmTokenUsage } from "../types/evals.js";

export type RawTokenUsage = {
  inputTokens?: unknown;
  outputTokens?: unknown;
  totalTokens?: unknown;
};

function finiteTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Normalizes a provider or SDK token usage object, omitting missing counts. */
export function normalizeTokenUsage(raw?: RawTokenUsage | null): LlmTokenUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const inputTokens = finiteTokenCount(raw.inputTokens);
  const outputTokens = finiteTokenCount(raw.outputTokens);
  const rawTotal = finiteTokenCount(raw.totalTokens);
  const totalTokens =
    rawTotal !== undefined
      ? rawTotal
      : inputTokens !== undefined && outputTokens !== undefined
        ? inputTokens + outputTokens
        : undefined;
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

/** Sums multiple token usage snapshots, preserving absent fields instead of coercing to 0. */
export function sumTokenUsages(
  usages: Iterable<RawTokenUsage | null | undefined>,
): LlmTokenUsage | undefined {
  let inputTokens = 0;
  let hasInput = false;
  let outputTokens = 0;
  let hasOutput = false;
  let totalTokens = 0;
  let hasTotal = false;

  for (const raw of usages) {
    const u = normalizeTokenUsage(raw);
    if (!u) continue;
    if (u.inputTokens !== undefined) {
      inputTokens += u.inputTokens;
      hasInput = true;
    }
    if (u.outputTokens !== undefined) {
      outputTokens += u.outputTokens;
      hasOutput = true;
    }
    if (u.totalTokens !== undefined) {
      totalTokens += u.totalTokens;
      hasTotal = true;
    }
  }

  if (!hasInput && !hasOutput && !hasTotal) return undefined;
  return {
    ...(hasInput ? { inputTokens } : {}),
    ...(hasOutput ? { outputTokens } : {}),
    ...(hasTotal
      ? { totalTokens }
      : hasInput && hasOutput
        ? { totalTokens: inputTokens + outputTokens }
        : {}),
  };
}

/** Prefers SDK `totalUsage`, falling back to summing per-step usages when unavailable. */
export function extractTokenUsage(
  totalUsage?: RawTokenUsage | null,
  stepUsages?: Iterable<RawTokenUsage | null | undefined>,
): LlmTokenUsage | undefined {
  return normalizeTokenUsage(totalUsage) ?? (stepUsages ? sumTokenUsages(stepUsages) : undefined);
}

/** Formats token usage for reports and console summaries, omitting missing counts. */
export function formatTokenUsage(usage?: LlmTokenUsage): string | undefined {
  if (!usage) return undefined;
  const parts: string[] = [];
  if (typeof usage.inputTokens === "number") parts.push(`in ${usage.inputTokens}`);
  if (typeof usage.outputTokens === "number") parts.push(`out ${usage.outputTokens}`);
  if (typeof usage.totalTokens === "number") {
    return parts.length > 0
      ? `${usage.totalTokens} (${parts.join(" / ")})`
      : `${usage.totalTokens}`;
  }
  return parts.length > 0 ? parts.join(" / ") : undefined;
}
