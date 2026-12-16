/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { ExpectedCallNode, FunctionCall } from "../types/evals.js";
import { isFunctionCall, isOrderedGroup, isUnorderedGroup } from "../utils.js";

/**
 * Resolves stub tool-result payloads for a single test case's local
 * multi-step run.
 *
 * The resolver walks a flattened view of the test's `expectedCall`
 * trajectory and, when the model invokes a tool matching an upcoming
 * expected step, returns that step's `mockOutput` (falling back to the
 * case-level `fallbackMocks[functionName]`, or `{}`). Off-trajectory or
 * repeated calls also consult `fallbackMocks[functionName]` before
 * defaulting to `{}` — the trajectory matcher
 * (`evaluateExecutionTrajectory`) is what scores whether the call was
 * expected; the resolver only needs to give the model plausible-looking
 * responses so it can decide what to do next.
 *
 * The matching is intentionally permissive:
 *
 *   1. Nodes are flattened in trajectory order across nested
 *      `ordered:` / `unordered:` groups. Group semantics (any-order
 *      inside an `unordered:`, strict order inside an `ordered:`) are
 *      NOT re-enforced here — the matcher already handles that.
 *   2. Matching is by `functionName` only. Argument constraints are for
 *      the matcher; the resolver doesn't reject a call for having
 *      "wrong" args (there's no such thing at this layer).
 *   3. Each flattened node is consumed at most once. Once consumed, it
 *      cannot resolve a later call — subsequent same-named calls fall
 *      through to `fallbackMocks[functionName]` (if configured) or `{}`.
 */
export class MockResolver {
  private readonly flat: FunctionCall[];
  private readonly consumed: boolean[];
  private readonly fallbackMocks?: Record<string, unknown>;

  constructor(expected: ExpectedCallNode[] | null, fallbackMocks?: Record<string, unknown>) {
    this.flat = expected ? flattenTrajectory(expected) : [];
    this.consumed = Array.from({ length: this.flat.length }, () => false);
    this.fallbackMocks = fallbackMocks;
  }

  resolve(functionName: string, _args: unknown): unknown {
    for (let i = 0; i < this.flat.length; i++) {
      if (this.consumed[i]) continue;
      if (this.flat[i].functionName !== functionName) continue;

      this.consumed[i] = true;
      // Only `undefined` (field omitted from evals.json) falls back.
      // An explicit `null` is a valid mockOutput and is passed through.
      const { mockOutput } = this.flat[i];
      if (mockOutput !== undefined) {
        return structuredClone(mockOutput);
      }
      return this.resolveFallback(functionName);
    }
    return this.resolveFallback(functionName);
  }

  private resolveFallback(functionName: string): unknown {
    if (
      this.fallbackMocks &&
      Object.prototype.hasOwnProperty.call(this.fallbackMocks, functionName) &&
      this.fallbackMocks[functionName] !== undefined
    ) {
      return structuredClone(this.fallbackMocks[functionName]);
    }
    return {};
  }
}

/**
 * Recursively flattens an `ExpectedCallNode[]` trajectory into a flat
 * ordered list of `FunctionCall` leaves. Order is preserved for
 * `ordered:` groups; `unordered:` groups keep their authored order too,
 * since the resolver's permissive matching (see class docs) doesn't
 * depend on strict semantics.
 */
function flattenTrajectory(nodes: ExpectedCallNode[]): FunctionCall[] {
  const out: FunctionCall[] = [];
  for (const node of nodes) {
    if (isFunctionCall(node)) {
      out.push(node);
    } else if (isOrderedGroup(node)) {
      out.push(...flattenTrajectory(node.ordered));
    } else if (isUnorderedGroup(node)) {
      out.push(...flattenTrajectory(node.unordered));
    }
  }
  return out;
}
