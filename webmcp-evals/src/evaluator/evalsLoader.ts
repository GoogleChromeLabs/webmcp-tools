/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Eval, EvalTurn, ExpectedCallNode, Message } from "../types/evals.js";

export type EvalCommandKind = "browser" | "local" | "smoke";

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasDefined(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;
}

function describeCase(raw: unknown, index: number): string {
  if (isPlainObject(raw) && isNonEmptyString(raw.name)) {
    return `case ${JSON.stringify(raw.name)}`;
  }
  return `case at index ${index}`;
}

function assertExpectedCallNode(raw: unknown, label: string): ExpectedCallNode {
  if (!isPlainObject(raw)) {
    throw new Error(
      `${label}: each expectedCall entry must be an object with "functionName", "ordered", or "unordered".`,
    );
  }
  const hasFn = hasDefined(raw, "functionName");
  const hasOrdered = hasDefined(raw, "ordered");
  const hasUnordered = hasDefined(raw, "unordered");
  const kinds = Number(hasFn) + Number(hasOrdered) + Number(hasUnordered);
  if (kinds !== 1) {
    throw new Error(
      `${label}: each expectedCall entry must specify exactly one of "functionName", "ordered", or "unordered".`,
    );
  }
  if (hasFn) {
    if (!isNonEmptyString(raw.functionName)) {
      throw new Error(`${label}: expectedCall.functionName must be a non-empty string.`);
    }
    return raw as ExpectedCallNode;
  }
  const groupKey = hasOrdered ? "ordered" : "unordered";
  const group = raw[groupKey];
  if (!Array.isArray(group)) {
    throw new Error(`${label}: expectedCall.${groupKey} must be an array.`);
  }
  group.forEach((child, idx) => assertExpectedCallNode(child, `${label}.${groupKey}[${idx}]`));
  return raw as ExpectedCallNode;
}

function assertExpectedCallShape(value: unknown, label: string): ExpectedCallNode[] | null {
  if (value === null) return null;
  if (!Array.isArray(value)) {
    throw new Error(`${label}: expectedCall must be an array or null.`);
  }
  return value.map((node, idx) => assertExpectedCallNode(node, `${label} expectedCall[${idx}]`));
}

function assertTurn(raw: unknown, label: string): EvalTurn {
  if (!isPlainObject(raw)) {
    throw new Error(`${label}: each turn must be an object with message and expectedCall.`);
  }
  if (!isNonEmptyString(raw.message)) {
    throw new Error(`${label}: turn.message must be a non-empty string.`);
  }
  if (
    !Object.prototype.hasOwnProperty.call(raw, "expectedCall") ||
    raw.expectedCall === undefined
  ) {
    throw new Error(
      `${label}: turn.expectedCall is required (use null when no tool call is expected).`,
    );
  }
  return {
    message: raw.message.trim(),
    expectedCall: assertExpectedCallShape(raw.expectedCall, label),
  };
}

function parseCommonCaseFields(
  caseObj: Record<string, unknown>,
  label: string,
): Pick<
  Eval,
  "name" | "context" | "systemPrompt" | "forbiddenTools" | "matchMode" | "maxCalls" | "mocks"
> {
  const out: Pick<
    Eval,
    "name" | "context" | "systemPrompt" | "forbiddenTools" | "matchMode" | "maxCalls" | "mocks"
  > = {};

  if (hasDefined(caseObj, "name")) {
    if (!isNonEmptyString(caseObj.name)) {
      throw new Error(`${label}: "name" must be a non-empty string when provided.`);
    }
    out.name = caseObj.name;
  }
  if (hasDefined(caseObj, "context")) {
    if (!isPlainObject(caseObj.context)) {
      throw new Error(`${label}: "context" must be an object.`);
    }
    out.context = caseObj.context as Eval["context"];
  }
  if (hasDefined(caseObj, "systemPrompt")) {
    if (!isNonEmptyString(caseObj.systemPrompt)) {
      throw new Error(`${label}: "systemPrompt" must be a non-empty string.`);
    }
    out.systemPrompt = caseObj.systemPrompt;
  }
  if (hasDefined(caseObj, "forbiddenTools")) {
    if (
      !Array.isArray(caseObj.forbiddenTools) ||
      !caseObj.forbiddenTools.every((item) => isNonEmptyString(item))
    ) {
      throw new Error(`${label}: "forbiddenTools" must be an array of non-empty strings.`);
    }
    out.forbiddenTools = caseObj.forbiddenTools;
  }
  if (hasDefined(caseObj, "matchMode")) {
    if (caseObj.matchMode !== "exact" && caseObj.matchMode !== "prefix") {
      throw new Error(`${label}: "matchMode" must be "exact" or "prefix".`);
    }
    out.matchMode = caseObj.matchMode;
  }
  if (hasDefined(caseObj, "maxCalls")) {
    if (
      typeof caseObj.maxCalls !== "number" ||
      !Number.isInteger(caseObj.maxCalls) ||
      caseObj.maxCalls < 0
    ) {
      throw new Error(`${label}: "maxCalls" must be a non-negative integer.`);
    }
    out.maxCalls = caseObj.maxCalls;
  }
  if (hasDefined(caseObj, "mocks")) {
    if (!isPlainObject(caseObj.mocks)) {
      throw new Error(`${label}: "mocks" must be a plain object mapping tool names to outputs.`);
    }
    out.mocks = caseObj.mocks;
  }
  return out;
}

/**
 * Validates one raw eval case for the given command. Browser accepts either the
 * legacy `messages`/`expectedCall` form or a nonempty `turns` array. Other
 * commands reject `turns` with an actionable error so they never run an empty
 * legacy case by accident.
 */
export function validateEvalCase(raw: unknown, index: number, command: EvalCommandKind): Eval {
  const label = describeCase(raw, index);
  if (!isPlainObject(raw)) {
    throw new Error(`${label}: eval case must be an object.`);
  }
  const caseObj = raw;
  const hasTurns = hasDefined(caseObj, "turns");
  const hasMessages = hasDefined(caseObj, "messages");
  const hasExpectedCall = hasDefined(caseObj, "expectedCall");
  const common = parseCommonCaseFields(caseObj, label);

  if (hasTurns) {
    if (command !== "browser") {
      throw new Error(
        `${label}: "turns" is only supported by the browser command. ` +
          `Remove turns or run \`webmcp-evals browser\` instead of \`${command}\`.`,
      );
    }
    if (hasMessages || hasExpectedCall) {
      throw new Error(
        `${label}: use either "turns" or legacy "messages"/"expectedCall", not both.`,
      );
    }
    if (!Array.isArray(caseObj.turns) || caseObj.turns.length === 0) {
      throw new Error(`${label}: "turns" must be a nonempty array of { message, expectedCall }.`);
    }
    const turns = caseObj.turns.map((turn, turnIndex) =>
      assertTurn(turn, `${label} turn ${turnIndex + 1}`),
    );
    return {
      ...common,
      turns,
      messages: [],
      expectedCall: null,
    };
  }

  if (!hasMessages || !hasExpectedCall) {
    throw new Error(
      `${label}: legacy cases require both "messages" and "expectedCall" ` +
        `(or use nonempty "turns" with the browser command).`,
    );
  }
  if (!Array.isArray(caseObj.messages)) {
    throw new Error(`${label}: "messages" must be an array.`);
  }
  return {
    ...common,
    messages: caseObj.messages as Message[],
    expectedCall: assertExpectedCallShape(caseObj.expectedCall, label),
  };
}

/** Validates every case in a parsed evals.json array for the given command. */
export function validateEvals(raw: unknown, command: EvalCommandKind): Eval[] {
  if (!Array.isArray(raw)) {
    throw new Error("evals file must contain a JSON array of cases.");
  }
  return raw.map((caseObj, index) => validateEvalCase(caseObj, index, command));
}

/** True when the case is authored with the multi-turn browser form. */
export function isTurnsEval(test: Eval): boolean {
  return Array.isArray(test.turns) && test.turns.length > 0;
}
