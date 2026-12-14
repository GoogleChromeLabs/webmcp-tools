/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resolveSafePath } from "../eval-viewer/security.js";
import { parseReadAssertion } from "./grader.js";
import type { TriggerQuery } from "./trigger-eval.js";
import type { EvalCase, EvalSuite, Skill } from "./types.js";

/**
 * Validates a single evaluation test case according to the agentskills.io schema.
 */
export function validateEvalItem(
  evalItem: unknown,
  sourceFile: string,
  skillDir: string,
): asserts evalItem is EvalCase {
  if (!evalItem || typeof evalItem !== "object") {
    throw new Error(`[${sourceFile}] Eval item must be an object`);
  }

  const item = evalItem as Partial<EvalCase>;

  if (!item.id || typeof item.id !== "string") {
    throw new Error(`[${sourceFile}] Missing or invalid 'id' in eval: ${JSON.stringify(evalItem)}`);
  }
  if (!item.prompt || typeof item.prompt !== "string") {
    throw new Error(`[${sourceFile}] Eval '${item.id}' missing required string 'prompt'`);
  }
  if (!item.expected_output || typeof item.expected_output !== "string") {
    throw new Error(`[${sourceFile}] Eval '${item.id}' missing required string 'expected_output'`);
  }
  if (!Array.isArray(item.assertions) || item.assertions.length === 0) {
    throw new Error(
      `[${sourceFile}] Eval '${item.id}' must have a non-empty array of 'assertions'`,
    );
  }

  for (const assertion of item.assertions) {
    if (typeof assertion !== "string" || !assertion.trim()) {
      throw new Error(`[${sourceFile}] Eval '${item.id}' has invalid empty assertion`);
    }
    const readAssertion = parseReadAssertion(assertion);
    if (readAssertion) {
      const targetPath = resolveSafePath(path.resolve(skillDir), readAssertion.target);
      if (!targetPath || !fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
        throw new Error(
          `[${sourceFile}] Eval '${item.id}' has read assertion targeting non-existent file: ${readAssertion.target}`,
        );
      }
    }
  }

  if (Array.isArray(item.files)) {
    for (const relFile of item.files) {
      const fullPath = resolveSafePath(path.resolve(skillDir), relFile);
      if (!fullPath || !fs.existsSync(fullPath)) {
        throw new Error(
          `[${sourceFile}] Eval '${item.id}' references non-existent file: ${relFile}`,
        );
      }
    }
  }
}

/**
 * Validates trigger-queries.json contents: non-empty array of { query, should_trigger }
 * containing both positive (should_trigger: true) and negative (should_trigger: false) queries.
 */
export function validateTriggerQueries(
  queries: unknown,
  sourceFile: string,
): asserts queries is TriggerQuery[] {
  if (!Array.isArray(queries) || queries.length === 0) {
    throw new Error(`[${sourceFile}] Trigger queries must be a non-empty JSON array`);
  }

  let hasPositive = false;
  let hasNegative = false;

  for (let i = 0; i < queries.length; i++) {
    const entry = queries[i] as Partial<TriggerQuery> | null;
    if (!entry || typeof entry !== "object") {
      throw new Error(`[${sourceFile}] Trigger query at index ${i} must be an object`);
    }
    if (typeof entry.query !== "string" || !entry.query.trim()) {
      throw new Error(`[${sourceFile}] Trigger query at index ${i} must have a non-empty 'query'`);
    }
    if (typeof entry.should_trigger !== "boolean") {
      throw new Error(
        `[${sourceFile}] Trigger query at index ${i} must have a boolean 'should_trigger'`,
      );
    }
    if (entry.should_trigger) hasPositive = true;
    else hasNegative = true;
  }

  if (!hasPositive || !hasNegative) {
    throw new Error(
      `[${sourceFile}] Trigger queries must include both should_trigger: true and should_trigger: false entries`,
    );
  }
}

/**
 * Discovers skills in the given skills directory.
 */
export function discoverSkills(skillsDir: string): Skill[] {
  if (!fs.existsSync(skillsDir)) {
    return [];
  }

  const entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  const skills: Skill[] = [];

  for (const entry of entries) {
    if (entry.isDirectory()) {
      const skillDir = path.join(skillsDir, entry.name);
      const skillPath = path.join(skillDir, "SKILL.md");
      if (fs.existsSync(skillPath)) {
        skills.push(loadSkillEvals(skillDir));
      }
    }
  }

  return skills;
}

/**
 * Loads modular evaluation suites for a specific skill directory.
 */
export function loadSkillEvals(skillDir: string): Skill {
  const skillName = path.basename(skillDir);
  const skillPath = path.join(skillDir, "SKILL.md");
  if (!fs.existsSync(skillPath)) {
    throw new Error(`Skill file not found at ${skillPath}`);
  }

  const systemInstruction = fs.readFileSync(skillPath, "utf8");
  const evalsDir = path.join(skillDir, "evals");
  const suitesDir = path.join(evalsDir, "suites");
  const evalsJsonPath = path.join(evalsDir, "evals.json");

  const evals: EvalCase[] = [];
  const suitesLoaded: string[] = [];

  if (fs.existsSync(suitesDir)) {
    const suiteFiles = fs
      .readdirSync(suitesDir)
      .filter((file) => file.endsWith(".json"))
      .sort();

    for (const file of suiteFiles) {
      const filePath = path.join(suitesDir, file);
      const content: EvalSuite = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (content.skill_name !== skillName) {
        throw new Error(
          `[${file}] Suite 'skill_name' ('${content.skill_name}') does not match parent skill directory ('${skillName}')`,
        );
      }
      const suiteName = content.suite || path.basename(file, ".json");
      suitesLoaded.push(suiteName);

      if (Array.isArray(content.evals)) {
        for (const item of content.evals) {
          validateEvalItem(item, file, skillDir);
          evals.push({
            ...item,
            suite: suiteName,
          });
        }
      }
    }
  } else if (fs.existsSync(evalsJsonPath)) {
    const content: EvalSuite = JSON.parse(fs.readFileSync(evalsJsonPath, "utf8"));
    suitesLoaded.push("default");
    if (Array.isArray(content.evals)) {
      for (const item of content.evals) {
        validateEvalItem(item, "evals.json", skillDir);
        evals.push({
          ...item,
          suite: "default",
        });
      }
    }
  }

  // Check for duplicate eval IDs
  const seenIds = new Set<string>();
  for (const item of evals) {
    if (seenIds.has(item.id)) {
      throw new Error(`Duplicate eval ID '${item.id}' detected in skill '${skillName}'`);
    }
    seenIds.add(item.id);
  }

  return {
    name: skillName,
    dir: skillDir,
    skillPath,
    systemInstruction,
    evals,
    suites: suitesLoaded,
  };
}

export interface BundleCheckResult {
  skillName: string;
  inSync: boolean;
  reason?: "missing" | "invalid_json" | "stale";
  evalsJsonPath: string;
}

/**
 * Builds the consolidated evals.json payload from a skill's modular suites without writing files.
 */
export function buildBundledEvals(skillDir: string): {
  skill_name: string;
  evals: Omit<EvalCase, "suite">[];
} {
  const loaded = loadSkillEvals(skillDir);
  return {
    skill_name: loaded.name,
    evals: loaded.evals.map(({ suite: _suite, ...rest }) => rest),
  };
}

/**
 * Formats bundled evals JSON to match oxfmt output (collapsing short single-item string arrays).
 */
export function formatBundledEvalsJson(payload: {
  skill_name: string;
  evals: Omit<EvalCase, "suite">[];
}): string {
  const raw = JSON.stringify(payload, null, 2) + "\n";
  return raw.replace(
    /^(\s*"files": )\[\n\s+("[^"\n]+")\n\s+\]/gm,
    (full, prefix: string, item: string) => {
      const singleLine = `${prefix}[${item}]`;
      return singleLine.length <= 100 ? singleLine : full;
    },
  );
}

/**
 * Checks whether evals/evals.json matches modular evals/suites/*.json without modifying any files.
 */
export function checkSkillBundle(skillDir: string): BundleCheckResult {
  const skillName = path.basename(skillDir);
  const evalsJsonPath = path.join(skillDir, "evals", "evals.json");
  const suitesDir = path.join(skillDir, "evals", "suites");

  if (!fs.existsSync(suitesDir)) {
    return { skillName, inSync: true, evalsJsonPath };
  }

  const expected = buildBundledEvals(skillDir);
  if (!fs.existsSync(evalsJsonPath)) {
    return { skillName, inSync: false, reason: "missing", evalsJsonPath };
  }

  let actual: unknown;
  try {
    actual = JSON.parse(fs.readFileSync(evalsJsonPath, "utf8"));
  } catch {
    return { skillName, inSync: false, reason: "invalid_json", evalsJsonPath };
  }

  if (!isDeepStrictEqual(actual, expected)) {
    return { skillName, inSync: false, reason: "stale", evalsJsonPath };
  }

  return { skillName, inSync: true, evalsJsonPath };
}

/**
 * Bundles modular suites into a consolidated evals/evals.json per agentskills.io standard.
 */
export function bundleSkillEvals(skillDir: string): string {
  const outputObject = buildBundledEvals(skillDir);
  const evalsDir = path.join(skillDir, "evals");
  if (!fs.existsSync(evalsDir)) {
    fs.mkdirSync(evalsDir, { recursive: true });
  }

  const outputPath = path.join(evalsDir, "evals.json");
  fs.writeFileSync(outputPath, formatBundledEvalsJson(outputObject), "utf8");
  return outputPath;
}
