/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile } from "fs/promises";
import { resolve } from "path";
import { buildPattern } from "../matcher.js";
import type { EvalContext } from "../types/evals.js";
import {
  AssertionMatcher,
  DomAssertion,
  DomAssertionExpectation,
  LoadedSimulation,
  Rubric,
  SimulationSetupCall,
} from "../types/simulations.js";
import { rubricLabel } from "./judge.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

const SUPPORTED_MATCHERS = new Set([
  "$any",
  "$contains",
  "$eq",
  "$gt",
  "$gte",
  "$lt",
  "$lte",
  "$not",
  "$oneOf",
  "$pattern",
  "$type",
]);

function isMatcherOrValue(value: unknown, allowStringBounds: boolean): boolean {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  return isMatcher(value, allowStringBounds);
}

function isMatcher(value: unknown, allowStringBounds = true): value is AssertionMatcher {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0 || !keys.every((key) => SUPPORTED_MATCHERS.has(key))) return false;

  return keys.every((key) => {
    const operand = value[key];
    if (key === "$any") return operand === true;
    if (key === "$pattern") {
      if (typeof operand !== "string") return false;
      try {
        buildPattern(operand);
        return true;
      } catch {
        return false;
      }
    }
    if (key === "$contains") return typeof operand === "string";
    if (key === "$eq") return operand !== undefined;
    if (key === "$not") return isMatcherOrValue(operand, allowStringBounds);
    if (key === "$oneOf") {
      return (
        Array.isArray(operand) &&
        operand.length > 0 &&
        operand.every((item) => isMatcherOrValue(item, allowStringBounds))
      );
    }
    if (["$gt", "$gte", "$lt", "$lte"].includes(key)) {
      return (
        (typeof operand === "number" && Number.isFinite(operand)) ||
        (allowStringBounds && typeof operand === "string")
      );
    }
    return (
      key === "$type" &&
      typeof operand === "string" &&
      ["string", "number", "boolean", "array", "object", "null"].includes(operand)
    );
  });
}

function parseContext(raw: unknown, label: string): EvalContext | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new Error(`${label}: "context" must be an object.`);
  }
  rejectUnusedKeys(raw, ["today", "page"], `${label} context`);
  const context: EvalContext = {};
  if (raw.today !== undefined) {
    if (!isNonEmptyString(raw.today)) {
      throw new Error(`${label}: "context.today" must be a non-empty string.`);
    }
    context.today = raw.today.trim();
  }
  if (raw.page !== undefined) {
    if (!isPlainObject(raw.page)) {
      throw new Error(`${label}: "context.page" must be an object.`);
    }
    rejectUnusedKeys(raw.page, ["url", "title"], `${label} context.page`);
    const page: NonNullable<EvalContext["page"]> = {};
    if (raw.page.url !== undefined) {
      if (!isNonEmptyString(raw.page.url)) {
        throw new Error(`${label}: "context.page.url" must be a non-empty string.`);
      }
      page.url = raw.page.url.trim();
    }
    if (raw.page.title !== undefined) {
      if (!isNonEmptyString(raw.page.title)) {
        throw new Error(`${label}: "context.page.title" must be a non-empty string.`);
      }
      page.title = raw.page.title.trim();
    }
    context.page = page;
  }
  return context;
}

/**
 * A key an author can plausibly write and be silently disappointed by: either
 * borrowed from the `FunctionCall` shape `setup` imitates, or a near-miss of a
 * real field. Ignoring these quietly is the failure mode worth spending an
 * error on — a `setup` call marked `optional` still runs, and a `maxDuration`
 * that should have been `maxDurationMs` leaves the case on the default budget.
 */
function rejectUnusedKeys(
  entry: Record<string, unknown>,
  known: string[],
  label: string,
  hints: Record<string, string> = {},
): void {
  const unused = Object.keys(entry).filter((key) => !known.includes(key));
  if (unused.length === 0) return;

  const detail = unused
    .map((key) => (hints[key] ? `"${key}" (${hints[key]})` : `"${key}"`))
    .join(", ");
  throw new Error(
    `${label} has keys it does not use: ${detail}. Recognised keys are ${known
      .map((key) => `"${key}"`)
      .join(", ")}.`,
  );
}

function parseSetup(raw: unknown, label: string): SimulationSetupCall[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error(`${label}: "setup" must be an array of tool calls.`);
  }

  return raw.map((entry, index) => {
    const callLabel = `${label} setup call #${index + 1}`;
    if (!isPlainObject(entry)) {
      throw new Error(`${callLabel} must be an object.`);
    }
    const { functionName, arguments: args } = entry;
    if (!isNonEmptyString(functionName)) {
      throw new Error(`${callLabel} must have a non-empty "functionName".`);
    }
    if (!isPlainObject(args)) {
      throw new Error(
        `${callLabel} must have an "arguments" object with concrete values. ` +
          "Setup runs without a model, so nothing fills in an omitted argument.",
      );
    }
    rejectUnusedKeys(entry, ["functionName", "arguments"], callLabel, {
      optional: "every setup call runs, unconditionally, before the agent joins",
      result: "setup establishes world state; it is never asserted on",
      mockOutput: "setup drives the real page, so nothing is mocked",
    });
    return { functionName: functionName.trim(), arguments: args };
  });
}

function parseExpectation(raw: unknown, label: string): DomAssertionExpectation {
  if (!isPlainObject(raw)) {
    throw new Error(`${label}: "expect" must be an object.`);
  }

  const expectationKeys = ["exists", "count", "text", "attribute"];
  const selected = Object.keys(raw).filter((key) => expectationKeys.includes(key));
  if (selected.length !== 1 || Object.keys(raw).length !== 1) {
    throw new Error(
      `${label}: "expect" must define exactly one of ${expectationKeys
        .map((key) => `"${key}"`)
        .join(", ")}.`,
    );
  }

  const key = selected[0];
  const value = raw[key];
  if (key === "exists") {
    if (typeof value !== "boolean") {
      throw new Error(`${label}: "exists" must be a boolean.`);
    }
    return { exists: value };
  }

  if (key === "count") {
    if (
      !(typeof value === "number" && Number.isInteger(value) && value >= 0) &&
      !isMatcher(value, false)
    ) {
      throw new Error(`${label}: "count" must be a non-negative integer or matcher object.`);
    }
    return { count: value };
  }

  if (key === "text") {
    if (typeof value !== "string" && !isMatcher(value)) {
      throw new Error(`${label}: "text" must be a string or matcher object.`);
    }
    return { text: value };
  }

  if (!isPlainObject(value)) {
    throw new Error(`${label}: "attribute" must be an object.`);
  }
  rejectUnusedKeys(value, ["name", "value"], `${label} attribute expectation`);
  if (!isNonEmptyString(value.name)) {
    throw new Error(`${label} attribute expectation must have a non-empty "name".`);
  }
  if (!Object.prototype.hasOwnProperty.call(value, "value")) {
    throw new Error(`${label} attribute expectation must define "value".`);
  }
  if (typeof value.value !== "string" && value.value !== null && !isMatcher(value.value)) {
    throw new Error(
      `${label} attribute expectation "value" must be a string, null, or matcher object.`,
    );
  }
  return {
    attribute: {
      name: value.name.trim(),
      value: value.value,
    },
  };
}

function parseAssertions(raw: unknown, label: string): DomAssertion[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`${label}: "assertions" must be a non-empty array.`);
  }

  return raw.map((entry, index) => {
    const assertionLabel = `${label} assertion #${index + 1}`;
    if (!isPlainObject(entry)) {
      throw new Error(`${assertionLabel} must be an object.`);
    }
    rejectUnusedKeys(entry, ["type", "selector", "expect"], assertionLabel);
    if (entry.type !== "dom") {
      throw new Error(`${assertionLabel}: "type" must be "dom".`);
    }
    if (!isNonEmptyString(entry.selector)) {
      throw new Error(`${assertionLabel} must have a non-empty "selector".`);
    }
    return {
      type: "dom",
      selector: entry.selector.trim(),
      expect: parseExpectation(entry.expect, assertionLabel),
    };
  });
}

/**
 * Validates a case's `rubrics`: the atomic requirements a judge grades one at
 * a time. Each entry is either a bare criterion string (the shorthand most
 * cases use) or an object that also carries a stable `id` for reporting.
 * Ids must be unique within the case because a verdict echoes them back, and
 * two rubrics sharing one would be indistinguishable.
 */
function parseRubrics(raw: unknown, label: string): Rubric[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`${label}: "rubrics" must be a non-empty array.`);
  }

  const seenIds = new Set<string>();
  const rubrics = raw.map((entry, index) => {
    const entryLabel = `${label} rubric #${index + 1}`;
    if (isNonEmptyString(entry)) {
      return { criterion: entry.trim() };
    }
    if (!isPlainObject(entry)) {
      throw new Error(
        `${entryLabel} must be a non-empty criterion string or an object with a "criterion".`,
      );
    }
    rejectUnusedKeys(entry, ["id", "criterion"], entryLabel);
    if (!isNonEmptyString(entry.criterion)) {
      throw new Error(`${entryLabel} must have a non-empty "criterion".`);
    }
    const rubric: Rubric = { criterion: entry.criterion.trim() };
    if (entry.id !== undefined) {
      if (!isNonEmptyString(entry.id)) {
        throw new Error(`${entryLabel} "id" must be a non-empty string when present.`);
      }
      const id = entry.id.trim();
      if (seenIds.has(id)) {
        throw new Error(`${label}: rubric id "${id}" is used more than once.`);
      }
      seenIds.add(id);
      rubric.id = id;
    }
    return rubric;
  });

  // Check resolved labels too: an authored id like "#2" collides with an
  // unlabelled rubric at position 2, which would make the judge reply
  // ambiguous at runtime.
  const firstIndexByLabel = new Map<string, number>();
  for (const [index, rubric] of rubrics.entries()) {
    const resolved = rubricLabel(rubric, index);
    const existingIndex = firstIndexByLabel.get(resolved);
    if (existingIndex !== undefined) {
      const positionalIndex = rubrics[existingIndex].id === undefined ? existingIndex : index;
      throw new Error(
        `${label}: rubric id "${resolved}" collides with the positional label of rubric #${positionalIndex + 1}.`,
      );
    }
    firstIndexByLabel.set(resolved, index);
  }

  return rubrics;
}

/**
 * Validates a whole simulation file before anything is executed, the way
 * `compileSmokeTests` does: a bad case at the end of the file must not be
 * discovered after an earlier case has already driven a browser.
 */
export function parseSimulations(raw: unknown, fileLabel: string): LoadedSimulation[] {
  if (!Array.isArray(raw)) {
    throw new Error(`${fileLabel}: expected an array of simulations.`);
  }
  if (raw.length === 0) {
    throw new Error(`${fileLabel}: contains no simulations.`);
  }

  const simulations = raw.map((entry, index) => {
    const position = `${fileLabel}: simulation #${index + 1}`;
    if (!isPlainObject(entry)) {
      throw new Error(`${position} must be an object.`);
    }

    const {
      name: rawName,
      userScenario,
      userMessage,
      successCriteria,
      rubrics: rawRubrics,
      assertions,
      maxTurns,
      maxDurationMs,
      setup,
      context: rawContext,
      systemPrompt: rawSystemPrompt,
    } = entry;

    if (rawName !== undefined && !isNonEmptyString(rawName)) {
      throw new Error(`${position}: "name" must be a non-empty string when present.`);
    }
    // Reports key on the name, and `userScenario` is a paragraph rather than a
    // label, so an unnamed case gets a positional name instead of borrowing
    // its scenario text the way `Eval` borrows its first message.
    const name = isNonEmptyString(rawName) ? rawName.trim() : `Simulation ${index + 1}`;
    const label = `${position} ("${name}")`;

    if (userScenario !== undefined && !isNonEmptyString(userScenario)) {
      throw new Error(`${label}: "userScenario" must be a non-empty string when present.`);
    }
    if (userMessage !== undefined && !isNonEmptyString(userMessage)) {
      throw new Error(`${label}: "userMessage" must be a non-empty string when present.`);
    }
    if ((userScenario === undefined) === (userMessage === undefined)) {
      throw new Error(`${label}: define exactly one of "userScenario" or "userMessage".`);
    }
    if (successCriteria !== undefined && rawRubrics !== undefined) {
      throw new Error(
        `${label}: define either "rubrics" or "successCriteria", not both. ` +
          'The legacy "successCriteria" is a single-rubric form; fold it into "rubrics" instead.',
      );
    }
    if (Array.isArray(successCriteria)) {
      throw new Error(
        `${label}: "successCriteria" must be a single prose string, not a list. ` +
          'Use "rubrics" for a list of independently judged items.',
      );
    }
    if (successCriteria !== undefined && !isNonEmptyString(successCriteria)) {
      throw new Error(`${label}: "successCriteria" must be a non-empty string when present.`);
    }
    if (maxTurns !== undefined && !isPositiveInteger(maxTurns)) {
      throw new Error(`${label}: "maxTurns" must be a positive integer when present.`);
    }
    if (userMessage !== undefined && maxTurns !== undefined) {
      throw new Error(`${label}: "maxTurns" cannot be used with "userMessage".`);
    }
    const turnBudget = userMessage !== undefined ? 1 : maxTurns === undefined ? 1 : maxTurns;
    let durationBudget: number | undefined;
    if (maxDurationMs !== undefined) {
      if (!isPositiveInteger(maxDurationMs)) {
        throw new Error(`${label}: "maxDurationMs" must be a positive integer when present.`);
      }
      durationBudget = maxDurationMs;
    }

    if (rawSystemPrompt !== undefined && !isNonEmptyString(rawSystemPrompt)) {
      throw new Error(`${label}: "systemPrompt" must be a non-empty string when present.`);
    }

    rejectUnusedKeys(
      entry,
      [
        "name",
        "setup",
        "context",
        "systemPrompt",
        "userScenario",
        "userMessage",
        "assertions",
        "rubrics",
        "maxTurns",
        "maxDurationMs",
        "successCriteria",
      ],
      label,
      {
        messages: "use one userScenario or userMessage instead of an authored conversation",
        expectedCall: "a simulation is judged on its outcome, not on a trajectory",
      },
    );

    const setupCalls = parseSetup(setup, label);
    const parsedContext = parseContext(rawContext, label);
    const parsedAssertions = parseAssertions(assertions, label);
    const parsedRubrics = parseRubrics(rawRubrics, label);
    if (!parsedAssertions && parsedRubrics === undefined && successCriteria === undefined) {
      throw new Error(
        `${label} must define at least one of "assertions", "rubrics", or "successCriteria".`,
      );
    }

    // Normalise to a single shape: the legacy prose `successCriteria` becomes a
    // one-entry rubric, a case with only DOM assertions carries an empty list,
    // and callers never have to ask which judging mode the author used.
    const rubrics: Rubric[] =
      successCriteria !== undefined && isNonEmptyString(successCriteria)
        ? [{ criterion: successCriteria.trim() }]
        : (parsedRubrics ?? []);

    const common = {
      name,
      rubrics,
      ...(parsedAssertions ? { assertions: parsedAssertions } : {}),
      ...(durationBudget !== undefined ? { maxDurationMs: durationBudget } : {}),
      ...(setupCalls ? { setup: setupCalls } : {}),
      ...(parsedContext ? { context: parsedContext } : {}),
      ...(isNonEmptyString(rawSystemPrompt) ? { systemPrompt: rawSystemPrompt.trim() } : {}),
    };

    if (isNonEmptyString(userScenario)) {
      return { ...common, userScenario: userScenario.trim(), maxTurns: turnBudget };
    }
    return { ...common, userMessage: (userMessage as string).trim(), maxTurns: 1 as const };
  });

  const firstPositionByName = new Map<string, number>();
  for (const [index, simulation] of simulations.entries()) {
    const firstPosition = firstPositionByName.get(simulation.name);
    if (firstPosition !== undefined) {
      throw new Error(
        `${fileLabel}: simulations #${firstPosition} and #${index + 1} use the duplicate name "${simulation.name}".`,
      );
    }
    firstPositionByName.set(simulation.name, index + 1);
  }

  return simulations;
}

export async function loadSimulations(path: string): Promise<LoadedSimulation[]> {
  const absolutePath = resolve(process.cwd(), path);

  let contents: string;
  try {
    contents = await readFile(absolutePath, "utf-8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not read simulation file ${path}: ${message}`);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(contents);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not parse ${path} as JSON: ${message}`);
  }

  return parseSimulations(raw, path);
}
