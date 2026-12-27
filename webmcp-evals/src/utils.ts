/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { EvalMatchMode, ExpectedCallNode, FunctionCall } from "./types/evals.js";
import { ToolCall } from "./types/tools.js";
import { matchesArgument } from "./matcher.js";
import path from "node:path";
import fs from "node:fs/promises";

export function functionCallOutcome(
  expected: FunctionCall | null,
  actual: ToolCall | null,
): "pass" | "fail" {
  if (expected === null && actual === null) return "pass";
  if (!expected || !actual) return "fail";

  if (expected.functionName !== actual.functionName) return "fail";

  // An eval that omits `arguments` (or sets it to null) imposes no constraint
  // on the tool call's arguments. Treat any actual args — including the empty
  // object `{}` that most SDKs emit for no-arg tool calls — as a match.
  if (expected.arguments != null) {
    if (!matchesArgument(expected.arguments, actual.args)) return "fail";
  }

  // An eval that specifies `result` imposes a constraint on the tool execution result.
  if (expected.result !== undefined) {
    if (!matchesArgument(expected.result, actual.result)) return "fail";
  }

  return "pass";
}

export interface TrajectoryResult {
  expected: FunctionCall | null;
  actual: ToolCall | null;
  outcome: "pass" | "fail";
  failureReason?: string;
}

export interface TrajectoryOptions {
  /** Tool names that must never be invoked during the trajectory. */
  forbiddenTools?: string[];
  /** `"exact"` (default) fails extra calls; `"prefix"` checks only the leading expected calls. */
  matchMode?: EvalMatchMode;
  /** Maximum total tool calls allowed; permits extra non-forbidden calls up to this cap. */
  maxCalls?: number;
}

export interface MatchResult {
  matches: boolean;
  consumed: number;
  mappedResults: TrajectoryResult[];
}

export function isUnorderedGroup(
  node: ExpectedCallNode,
): node is { unordered: ExpectedCallNode[] } {
  return node !== null && typeof node === "object" && "unordered" in node;
}

export function isOrderedGroup(node: ExpectedCallNode): node is { ordered: ExpectedCallNode[] } {
  return node !== null && typeof node === "object" && "ordered" in node;
}

export function isFunctionCall(node: ExpectedCallNode): node is FunctionCall {
  // Positive type guard checking for the presence of the property instead of negatively inferring
  return node !== null && typeof node === "object" && "functionName" in node;
}

export function countExpectedCalls(nodes: ExpectedCallNode[]): number {
  return nodes.reduce((count, node) => {
    if (isUnorderedGroup(node)) return count + countExpectedCalls(node.unordered);
    if (isOrderedGroup(node)) return count + countExpectedCalls(node.ordered);
    // Optional nodes don't contribute to the required-step count — they may
    // or may not fire, so counting them would inflate the progress total
    // and misreport the denominator in per-case counters.
    if (isFunctionCall(node) && node.optional) return count;
    return count + 1;
  }, 0);
}

function hasNestedCalls(nodes: ExpectedCallNode[]): boolean {
  return nodes.some((node) => isUnorderedGroup(node) || isOrderedGroup(node));
}

export function matchUnorderedGroup(
  nodes: ExpectedCallNode[],
  executions: ToolCall[],
  startIndex: number,
): MatchResult {
  if (!hasNestedCalls(nodes)) {
    // Retry with fewer actuals so a skipped optional doesn't consume the next one.
    const requiredCount = countExpectedCalls(nodes);
    for (let poolSize = nodes.length; poolSize >= requiredCount; poolSize--) {
      const result = matchSimpleUnorderedGroup(nodes, executions, startIndex, poolSize);
      if (result.matches) return result;
    }
    return matchSimpleUnorderedGroup(nodes, executions, startIndex, nodes.length);
  }

  const poolSize = countExpectedCalls(nodes);
  return matchNestedUnorderedGroup(nodes, executions, startIndex, poolSize);
}

function matchSimpleUnorderedGroup(
  nodes: ExpectedCallNode[],
  executions: ToolCall[],
  startIndex: number,
  poolSize: number,
): MatchResult {
  const expectedNodesCount = nodes.length;
  const executionPoolSize = Math.max(0, Math.min(poolSize, executions.length - startIndex));

  // Create bipartite graph of expected indices mapping to all potentially matching actual executions
  const adjacencyList: number[][] = [];
  for (let i = 0; i < expectedNodesCount; i++) {
    const expected = nodes[i];
    if (!isFunctionCall(expected)) {
      throw new Error("Expected FunctionCall in simple unordered group");
    }

    const matches: number[] = [];
    for (let j = 0; j < executionPoolSize; j++) {
      if (functionCallOutcome(expected, executions[startIndex + j]) === "pass") {
        matches.push(j);
      }
    }
    adjacencyList.push(matches);
  }

  const executionToExpectedMatchMap: Array<number> = Array(executionPoolSize).fill(-1);

  // Maximum Bipartite Matching algorithm (Hopcroft-Karp / DFS based)
  // Needed due to argument `constraints` matching unequally against similar executions
  function findAugmentingPath(expectedIndex: number, visited: boolean[]): boolean {
    for (const executionIndex of adjacencyList[expectedIndex]) {
      if (!visited[executionIndex]) {
        visited[executionIndex] = true;

        const previousExpectedMatch = executionToExpectedMatchMap[executionIndex];
        // If execution is unassigned OR we can reassign its current expected match to another execution
        if (previousExpectedMatch < 0 || findAugmentingPath(previousExpectedMatch, visited)) {
          executionToExpectedMatchMap[executionIndex] = expectedIndex;
          return true;
        }
      }
    }
    return false;
  }

  const visited: Array<boolean> = Array.from({ length: executionPoolSize });
  for (let i = 0; i < expectedNodesCount; i++) {
    visited.fill(false);
    findAugmentingPath(i, visited);
  }

  // Track which expected nodes were successfully matched
  const matchedExpectedIndices = new Set<number>();
  for (let i = 0; i < executionPoolSize; i++) {
    const expIndex = executionToExpectedMatchMap[i];
    if (expIndex !== -1) {
      matchedExpectedIndices.add(expIndex);
    }
  }

  // Count required (non-optional) nodes for the overall pass/fail decision.
  // An unmatched optional doesn't count as a shortfall.
  let requiredNodesCount = 0;
  let requiredMatchedCount = 0;
  for (let i = 0; i < expectedNodesCount; i++) {
    const isOptional = (nodes[i] as FunctionCall).optional === true;
    if (isOptional) continue;
    requiredNodesCount++;
    if (matchedExpectedIndices.has(i)) requiredMatchedCount++;
  }
  const allMatched =
    requiredMatchedCount === requiredNodesCount &&
    executionPoolSize === matchedExpectedIndices.size;

  // Unmatched *required* nodes become FAIL rows; unmatched *optional*
  // nodes are dropped silently.
  const unmatchedExpectedNodes = nodes.filter((node, index) => {
    if (matchedExpectedIndices.has(index)) return false;
    return (node as FunctionCall).optional !== true;
  }) as FunctionCall[];

  // Map result array
  const mappedResults: TrajectoryResult[] = [];
  for (let j = 0; j < executionPoolSize; j++) {
    const expectedIndex = executionToExpectedMatchMap[j];
    const actual = executions[startIndex + j];
    if (expectedIndex !== -1) {
      mappedResults.push({
        expected: nodes[expectedIndex] as FunctionCall,
        actual,
        outcome: "pass",
      });
    } else {
      // Execution has no matching expected call, assign from unmatched pool if available
      mappedResults.push({
        expected: unmatchedExpectedNodes.shift() || null,
        actual,
        outcome: "fail",
      });
    }
  }

  // Any leftover unmatched required expected nodes are added as failures
  // with no actual execution. Optional leftovers were filtered out above.
  for (const expected of unmatchedExpectedNodes) {
    mappedResults.push({ expected, actual: null, outcome: "fail" });
  }

  return {
    matches: allMatched,
    consumed: poolSize,
    mappedResults,
  };
}

function matchNestedUnorderedGroup(
  nodes: ExpectedCallNode[],
  executions: ToolCall[],
  startIndex: number,
  expectedTotalConsumed: number,
): MatchResult {
  const n = nodes.length;
  // Guard against performance bottlenecks from combinatorial explosion
  if (n > 15) {
    throw new Error(`Unordered group too large (${n} nodes). Max length is 15.`);
  }

  const bestState = {
    matches: false,
    maxPasses: -1,
    consumed: 0,
    mappedResults: [] as TrajectoryResult[],
  };

  const visited = Array.from({ length: n }).fill(false);
  const matchCache = new Map<string, MatchResult>();

  function getMatch(nodeIndex: number, execIndex: number): MatchResult {
    const key = `${nodeIndex}:${execIndex}`;
    let res = matchCache.get(key);
    if (!res) {
      res = matchExpectedNode(nodes[nodeIndex], executions, execIndex);
      matchCache.set(key, res);
    }
    return res;
  }

  function backtrack(
    nodesProcessed: number,
    currentConsumed: number,
    currentMatches: boolean,
    currentPasses: number,
    currentMappedResults: TrajectoryResult[],
  ): void {
    // Base case: all groups/nodes matched
    if (nodesProcessed === n) {
      if (currentPasses > bestState.maxPasses) {
        bestState.maxPasses = currentPasses;
        bestState.matches = currentMatches;
        bestState.consumed = currentConsumed;
        bestState.mappedResults = [...currentMappedResults];
      }
      return;
    }

    const currentIndex = startIndex + currentConsumed;

    for (let i = 0; i < n; i++) {
      if (visited[i]) continue;

      visited[i] = true;
      const nodeRes = getMatch(i, currentIndex);

      const nodePasses = nodeRes.mappedResults.filter((r) => r.outcome === "pass").length;
      currentMappedResults.push(...nodeRes.mappedResults);

      backtrack(
        nodesProcessed + 1,
        currentConsumed + nodeRes.consumed,
        currentMatches && nodeRes.matches,
        currentPasses + nodePasses,
        currentMappedResults,
      );

      // Undo modifications for backtracking
      currentMappedResults.length -= nodeRes.mappedResults.length;
      visited[i] = false;
    }
  }

  backtrack(0, 0, true, 0, []);

  // Prefer the actual consumed count from the best backtracking result.
  // With optional nodes potentially returning consumed: 0, the caller's
  // pre-computed `expectedTotalConsumed` (required-only) may not reflect
  // the pool we truly walked through.
  return {
    matches: bestState.matches,
    consumed: bestState.maxPasses >= 0 ? bestState.consumed : expectedTotalConsumed,
    mappedResults: bestState.mappedResults,
  };
}

export function matchExpectedNode(
  node: ExpectedCallNode,
  executions: ToolCall[],
  startIndex: number,
): MatchResult {
  if (isUnorderedGroup(node)) {
    return matchUnorderedGroup(node.unordered, executions, startIndex);
  } else if (isOrderedGroup(node)) {
    return matchSequence(node.ordered, executions, startIndex);
  } else if (isFunctionCall(node)) {
    if (startIndex >= executions.length) {
      // No more actuals: optionals silently drop out of the trajectory;
      // required nodes fail with an actual:null row.
      if (node.optional) {
        return { matches: true, consumed: 0, mappedResults: [] };
      }
      return {
        matches: false,
        consumed: 1,
        mappedResults: [{ expected: node, actual: null, outcome: "fail" }],
      };
    }
    const actual = executions[startIndex];
    const outcome = functionCallOutcome(node, actual);
    // An optional node that would otherwise fail simply doesn't consume
    // the current actual — the next expected node gets a chance at it.
    // If it would pass, we consume normally (greedy match).
    if (node.optional && outcome === "fail") {
      return { matches: true, consumed: 0, mappedResults: [] };
    }
    return {
      matches: outcome === "pass",
      consumed: 1,
      mappedResults: [{ expected: node, actual, outcome }],
    };
  }

  // Fallback for an unknown or unmapped node type (e.g. if the signature changes)
  return { matches: false, consumed: 0, mappedResults: [] };
}

export function matchSequence(
  nodes: ExpectedCallNode[],
  executions: ToolCall[],
  startIndex: number,
): MatchResult {
  let currentIndex = startIndex;
  let allMatched = true;
  let mappedResults: TrajectoryResult[] = [];

  // Walking through standard sequential tree configurations
  for (const node of nodes) {
    const res = matchExpectedNode(node, executions, currentIndex);
    if (!res.matches) allMatched = false;
    currentIndex += res.consumed;

    mappedResults.push(...res.mappedResults);
  }

  return {
    matches: allMatched,
    consumed: currentIndex - startIndex,
    mappedResults,
  };
}

function forbiddenFailure(actual: ToolCall): TrajectoryResult {
  return {
    expected: null,
    actual,
    outcome: "fail",
    failureReason: `Called forbidden tool "${actual.functionName}"`,
  };
}

function maxCallsFailureReason(actualCount: number, maxCalls: number): string {
  return `Exceeded maxCalls (${actualCount} > ${maxCalls})`;
}

/**
 * Matches a flat sequence of expected calls as an ordered subsequence of
 * `executions` (skipping non-forbidden intermediate calls). Uses memoized
 * backtracking so optional nodes never greedily starve later required nodes.
 */
function matchOrderedSubsequence(
  expected: FunctionCall[],
  executions: ToolCall[],
  forbidden: ReadonlySet<string>,
): { matchedIndices: Set<number>; mappedResults: TrajectoryResult[] } | null {
  const failedMemo = new Set<string>();

  function search(
    expIdx: number,
    execIdx: number,
  ): Array<{ index: number; result: TrajectoryResult }> | null {
    if (expIdx === expected.length) return [];
    const memoKey = `${expIdx}:${execIdx}`;
    if (failedMemo.has(memoKey)) return null;

    const node = expected[expIdx];
    for (let i = execIdx; i < executions.length; i++) {
      if (forbidden.has(executions[i].functionName)) continue;
      if (functionCallOutcome(node, executions[i]) === "pass") {
        const rest = search(expIdx + 1, i + 1);
        if (rest !== null) {
          return [
            { index: i, result: { expected: node, actual: executions[i], outcome: "pass" } },
            ...rest,
          ];
        }
      }
    }

    if (node.optional) {
      const skipped = search(expIdx + 1, execIdx);
      if (skipped !== null) return skipped;
    }

    failedMemo.add(memoKey);
    return null;
  }

  const found = search(0, 0);
  if (!found) return null;
  return {
    matchedIndices: new Set(found.map((entry) => entry.index)),
    mappedResults: found.map((entry) => entry.result),
  };
}

/**
 * Matches a top-level `{ unordered: FunctionCall[] }` group across all
 * non-forbidden executions using maximum bipartite matching (when `maxCalls`
 * permits extra exploratory calls between or around expected calls).
 */
function matchUnorderedSubsequence(
  nodes: FunctionCall[],
  executions: ToolCall[],
  forbidden: ReadonlySet<string>,
): { matchedIndices: Set<number>; mappedResults: TrajectoryResult[] } | null {
  const eligible = executions
    .map((call, idx) => ({ call, idx }))
    .filter(({ call }) => !forbidden.has(call.functionName));

  const adjacency: number[][] = nodes.map((node) => {
    const edges: number[] = [];
    for (let j = 0; j < eligible.length; j++) {
      if (functionCallOutcome(node, eligible[j].call) === "pass") edges.push(j);
    }
    return edges;
  });

  const execMatch: number[] = Array.from({ length: eligible.length }, () => -1);
  function augment(expIdx: number, visited: boolean[]): boolean {
    for (const j of adjacency[expIdx]) {
      if (visited[j]) continue;
      visited[j] = true;
      if (execMatch[j] < 0 || augment(execMatch[j], visited)) {
        execMatch[j] = expIdx;
        return true;
      }
    }
    return false;
  }

  // Match required nodes before optional nodes so an optional node can never
  // claim an execution that a required node needs (Kuhn's augmenting paths
  // preserve already-matched left-side vertices).
  const visited: boolean[] = Array.from({ length: eligible.length }, () => false);
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].optional) continue;
    visited.fill(false);
    augment(i, visited);
  }
  for (let i = 0; i < nodes.length; i++) {
    if (!nodes[i].optional) continue;
    visited.fill(false);
    augment(i, visited);
  }

  const matchedExp = new Set<number>();
  const matchedIndices = new Set<number>();
  const mappedResults: TrajectoryResult[] = [];
  for (let j = 0; j < eligible.length; j++) {
    const expIdx = execMatch[j];
    if (expIdx !== -1) {
      matchedExp.add(expIdx);
      matchedIndices.add(eligible[j].idx);
      mappedResults.push({
        expected: nodes[expIdx],
        actual: eligible[j].call,
        outcome: "pass",
      });
    }
  }

  for (let i = 0; i < nodes.length; i++) {
    if (!nodes[i].optional && !matchedExp.has(i)) return null;
  }

  return { matchedIndices, mappedResults };
}

export function evaluateExecutionTrajectory(
  expectedCalls: ExpectedCallNode[] | null,
  executions: ToolCall[],
  options?: TrajectoryOptions,
): TrajectoryResult[] {
  const forbidden = new Set(options?.forbiddenTools ?? []);
  const matchMode = options?.matchMode ?? "exact";
  const maxCalls = options?.maxCalls;

  if (expectedCalls === null) {
    if (executions.length === 0) {
      return [{ expected: null, actual: null, outcome: "pass" }];
    }
    return executions.map((actual) =>
      forbidden.has(actual.functionName)
        ? forbiddenFailure(actual)
        : { expected: null, actual, outcome: "fail" as const },
    );
  }

  if (expectedCalls.length === 0) {
    if (executions.length === 0) return [];
    if (matchMode === "prefix" || maxCalls !== undefined) {
      const results: TrajectoryResult[] = [];
      for (let i = 0; i < executions.length; i++) {
        const actual = executions[i];
        if (forbidden.has(actual.functionName)) {
          results.push(forbiddenFailure(actual));
        } else if (maxCalls !== undefined && i >= maxCalls) {
          results.push({
            expected: null,
            actual,
            outcome: "fail",
            failureReason: maxCallsFailureReason(executions.length, maxCalls),
          });
        }
      }
      return results;
    }
    return executions.map((actual) =>
      forbidden.has(actual.functionName)
        ? forbiddenFailure(actual)
        : { expected: null, actual, outcome: "fail" as const },
    );
  }

  // If maxCalls allows extra exploratory calls beyond the expected steps, try
  // subsequence matching when the exact prefix didn't align cleanly.
  const requiredCount = countExpectedCalls(expectedCalls);
  let baseResults: TrajectoryResult[];
  let matchedExecIndices: Set<number>;

  const exactMatch = matchSequence(expectedCalls, executions, 0);
  let subseqMatch: { matchedIndices: Set<number>; mappedResults: TrajectoryResult[] } | null = null;
  if (
    matchMode === "exact" &&
    maxCalls !== undefined &&
    maxCalls > requiredCount &&
    !exactMatch.matches
  ) {
    if (expectedCalls.every(isFunctionCall)) {
      subseqMatch = matchOrderedSubsequence(expectedCalls, executions, forbidden);
    } else if (
      expectedCalls.length === 1 &&
      isUnorderedGroup(expectedCalls[0]) &&
      expectedCalls[0].unordered.every(isFunctionCall)
    ) {
      subseqMatch = matchUnorderedSubsequence(expectedCalls[0].unordered, executions, forbidden);
    }
  }

  if (subseqMatch) {
    baseResults = subseqMatch.mappedResults;
    matchedExecIndices = subseqMatch.matchedIndices;
  } else {
    baseResults = exactMatch.mappedResults;
    matchedExecIndices = new Set<number>();
    const consumedCount = Math.min(exactMatch.consumed, executions.length);
    for (let i = 0; i < consumedCount; i++) matchedExecIndices.add(i);
  }

  // Map each execution object back to its index so maxCalls overflow never duplicates rows.
  const execIndexByRef = new Map<ToolCall, number>();
  executions.forEach((call, idx) => execIndexByRef.set(call, idx));

  // Enforce forbiddenTools and maxCalls overflow on every row produced by sequence matching.
  const results: TrajectoryResult[] = baseResults.map((row) => {
    if (!row.actual) return row;
    if (forbidden.has(row.actual.functionName)) {
      return {
        ...row,
        outcome: "fail" as const,
        failureReason: `Called forbidden tool "${row.actual.functionName}"`,
      };
    }
    const execIdx = execIndexByRef.get(row.actual);
    if (maxCalls !== undefined && execIdx !== undefined && execIdx >= maxCalls) {
      return {
        ...row,
        outcome: "fail" as const,
        failureReason: maxCallsFailureReason(executions.length, maxCalls),
      };
    }
    return row;
  });

  // Handle unmatched / trailing executions without duplicating any matched row.
  for (let i = 0; i < executions.length; i++) {
    if (matchedExecIndices.has(i)) continue;
    const actual = executions[i];
    if (forbidden.has(actual.functionName)) {
      results.push(forbiddenFailure(actual));
      continue;
    }
    if (matchMode === "prefix") {
      if (maxCalls !== undefined && i >= maxCalls) {
        results.push({
          expected: null,
          actual,
          outcome: "fail",
          failureReason: maxCallsFailureReason(executions.length, maxCalls),
        });
      }
      continue;
    }
    if (maxCalls !== undefined) {
      if (i >= maxCalls) {
        results.push({
          expected: null,
          actual,
          outcome: "fail",
          failureReason: maxCallsFailureReason(executions.length, maxCalls),
        });
      }
      continue;
    }
    // Default exact mode without maxCalls: every trailing call fails.
    results.push({ expected: null, actual, outcome: "fail" });
  }

  return results;
}

export function sortObjectKeys<T>(obj: T, visited = new WeakMap<object, unknown>()): T {
  // Return primitives and null immediately
  if (obj === null || typeof obj !== "object") {
    return obj;
  }

  // Prevent infinite loops on circular references
  if (visited.has(obj)) {
    return visited.get(obj) as T;
  }

  if (Array.isArray(obj)) {
    const res: unknown[] = [];
    visited.set(obj, res);
    for (const item of obj) {
      res.push(sortObjectKeys(item, visited));
    }
    return res as unknown as T;
  }

  // Prevent destruction of non-plain JS objects (Date, RegExp, Buffer, Error, etc.).
  if (Object.getPrototypeOf(obj) !== Object.prototype && Object.getPrototypeOf(obj) !== null) {
    return obj;
  }

  // Sort keys alphabetically
  const res: Record<string, unknown> = {};
  visited.set(obj, res);
  const sortedKeys = Object.keys(obj).sort();
  for (const key of sortedKeys) {
    res[key] = sortObjectKeys((obj as Record<string, unknown>)[key], visited);
  }
  return res as T;
}

export async function cleanOldReports(): Promise<void> {
  const dir = process.cwd();
  try {
    const files = await fs.readdir(dir);
    for (const file of files) {
      if (file.startsWith("report-") && file.endsWith(".html")) {
        await fs.unlink(path.join(dir, file));
      }
    }
  } catch {
    // Ignore errors during cleanup
  }
}
