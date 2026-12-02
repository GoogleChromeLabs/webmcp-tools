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

const TOKEN_COUNTS = ["inputTokens", "outputTokens", "totalTokens"] as const;

/**
 * Sums token usage snapshots. An entry that is `null` or `undefined` was not
 * measured and is skipped. A count is in the sum only when every measured entry
 * has it: adding up a count that some entries lack would give a number that
 * looks complete and is not, such as a total smaller than its input and
 * output.
 */
export function sumTokenUsages(
  usages: Iterable<RawTokenUsage | null | undefined>,
): LlmTokenUsage | undefined {
  const sums = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const incomplete = new Set<(typeof TOKEN_COUNTS)[number]>();
  let measured = 0;

  for (const raw of usages) {
    if (raw === null || raw === undefined) continue;
    measured += 1;
    const usage = normalizeTokenUsage(raw) ?? {};
    for (const count of TOKEN_COUNTS) {
      const value = usage[count];
      if (value === undefined) {
        incomplete.add(count);
      } else {
        sums[count] += value;
      }
    }
  }

  if (measured === 0 || incomplete.size === TOKEN_COUNTS.length) return undefined;
  const sum: LlmTokenUsage = {};
  for (const count of TOKEN_COUNTS) {
    if (!incomplete.has(count)) sum[count] = sums[count];
  }
  return sum;
}

/**
 * The input and output counts of a usage the AI SDK reports. The SDK derives
 * `totalTokens` itself and counts a missing count as zero, so that total is
 * not read: the total is computed here, and only when both counts are known.
 */
function reportedCounts(usage: RawTokenUsage): RawTokenUsage {
  return { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
}

/**
 * The token usage of one model run of the AI SDK: the usages of its steps
 * added up, so that a step that did not report a count makes that count
 * unknown instead of adding zero to it. The usage the SDK reports for the whole
 * run counts such a step as zero, so it is used only when no step usage was
 * collected.
 */
export function extractTokenUsage(
  totalUsage?: RawTokenUsage | null,
  stepUsages?: Iterable<RawTokenUsage | null | undefined>,
): LlmTokenUsage | undefined {
  const collected: RawTokenUsage[] = [];
  for (const usage of stepUsages ?? []) {
    if (usage !== null && usage !== undefined) collected.push(reportedCounts(usage));
  }
  if (collected.length > 0) return sumTokenUsages(collected);
  return totalUsage ? normalizeTokenUsage(reportedCounts(totalUsage)) : undefined;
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
