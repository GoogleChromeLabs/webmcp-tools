/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { parseReadAssertion, tryDeterministicCheck } from "./grader.js";
import { loadSkillEvals } from "./loader.js";

export const MAX_SKILL_BYTES = 24_000;
export const RECOMMENDED_MAX_SKILL_LINES = 500;

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

const ALLOWED_PROPERTIES = new Set([
  "name",
  "description",
  "license",
  "allowed-tools",
  "metadata",
  "compatibility",
]);

/**
 * Validates a skill directory against agentskills.io specifications.
 */
export function validateSkill(skillDir: string): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const resolvedDir = path.resolve(skillDir);
  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    return { valid: false, errors: [`Directory does not exist: ${resolvedDir}`], warnings };
  }

  const skillMdPath = path.join(resolvedDir, "SKILL.md");
  if (!fs.existsSync(skillMdPath)) {
    return { valid: false, errors: [`SKILL.md not found in ${resolvedDir}`], warnings };
  }

  const content = fs.readFileSync(skillMdPath, "utf8");
  if (!content.startsWith("---")) {
    return {
      valid: false,
      errors: ["SKILL.md must start with YAML frontmatter delimiter (---)"],
      warnings,
    };
  }

  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { valid: false, errors: ["Invalid YAML frontmatter format in SKILL.md"], warnings };
  }

  const frontmatterText = match[1];
  const bodyText = match[2];

  let frontmatter: Record<string, unknown>;
  try {
    frontmatter = YAML.parse(frontmatterText);
    if (!frontmatter || typeof frontmatter !== "object") {
      return { valid: false, errors: ["Frontmatter must be a valid YAML dictionary"], warnings };
    }
  } catch (err) {
    return {
      valid: false,
      errors: [`YAML parsing error in frontmatter: ${(err as Error).message}`],
      warnings,
    };
  }

  // Check unexpected properties
  for (const key of Object.keys(frontmatter)) {
    if (!ALLOWED_PROPERTIES.has(key)) {
      errors.push(
        `Unexpected key '${key}' in frontmatter. Allowed keys are: ${Array.from(ALLOWED_PROPERTIES).sort().join(", ")}`,
      );
    }
  }

  // Check required fields
  if (!frontmatter.name) {
    errors.push("Missing required field 'name' in frontmatter");
  } else if (typeof frontmatter.name !== "string") {
    errors.push("'name' must be a string");
  } else {
    const name = frontmatter.name.trim();
    const dirName = path.basename(resolvedDir);

    if (name.length < 1 || name.length > 64) {
      errors.push(`'name' length must be between 1 and 64 characters (got ${name.length})`);
    }
    if (!/^[a-z0-9-]+$/.test(name)) {
      errors.push(
        `'name' must contain only lowercase alphanumeric characters and hyphens ('${name}')`,
      );
    }
    if (name.startsWith("-") || name.endsWith("-")) {
      errors.push(`'name' must not start or end with a hyphen ('${name}')`);
    }
    if (name.includes("--")) {
      errors.push(`'name' must not contain consecutive hyphens ('${name}')`);
    }
    if (name !== dirName) {
      errors.push(`'name' ('${name}') must match the parent directory name ('${dirName}')`);
    }
  }

  // Check description
  if (!frontmatter.description) {
    errors.push("Missing required field 'description' in frontmatter");
  } else if (typeof frontmatter.description !== "string") {
    errors.push("'description' must be a string");
  } else {
    const desc = frontmatter.description.trim();
    if (desc.length < 1 || desc.length > 1024) {
      errors.push(
        `'description' length must be between 1 and 1024 characters (got ${desc.length})`,
      );
    }
    if (desc.includes("<") || desc.includes(">")) {
      errors.push("'description' must not contain angle brackets (< or >)");
    }
  }

  // Check compatibility (optional)
  if (frontmatter.compatibility !== undefined) {
    if (typeof frontmatter.compatibility !== "string") {
      errors.push("'compatibility' must be a string");
    } else if (frontmatter.compatibility.length > 500) {
      errors.push(
        `'compatibility' length must be <= 500 characters (got ${frontmatter.compatibility.length})`,
      );
    }
  }

  // Check hard byte budget (agent runtimes truncate rule/skill files > 24,000 bytes)
  const byteLength = Buffer.byteLength(content, "utf8");
  if (byteLength > MAX_SKILL_BYTES) {
    errors.push(
      `SKILL.md is ${byteLength} bytes (hard cap: ${MAX_SKILL_BYTES} bytes). Move detailed reference content into references/*.md.`,
    );
  }

  // Check body line budget
  const lineCount = bodyText.split("\n").length;
  if (lineCount > RECOMMENDED_MAX_SKILL_LINES) {
    warnings.push(
      `SKILL.md body is ${lineCount} lines (recommended: < ${RECOMMENDED_MAX_SKILL_LINES} lines). Consider moving detailed technical documentation into references/*.md.`,
    );
  }

  // Enforce 1-level-deep references/ directory (no nested subdirectories)
  const refsDir = path.join(resolvedDir, "references");
  if (fs.existsSync(refsDir) && fs.statSync(refsDir).isDirectory()) {
    for (const entry of fs.readdirSync(refsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        errors.push(
          `references/${entry.name}/ is nested deeper than one level; keep reference files directly in references/*.md.`,
        );
      }
    }
  }

  // Enforce 1-level-deep relative reference links in SKILL.md (strip fenced code blocks)
  const bodyWithoutCode = bodyText.replace(/```[\s\S]*?```/g, "");
  for (const linkMatch of bodyWithoutCode.matchAll(/\]\(((?:\.\/)?references\/[^)\s#]+)/g)) {
    const relTarget = linkMatch[1].replace(/^\.\//, "");
    const segments = relTarget.split("/").filter(Boolean);
    if (segments.length > 2) {
      errors.push(
        `Reference link '${linkMatch[1]}' exceeds one-level depth from SKILL.md (expected references/<file>.md).`,
      );
    }
  }

  // Warn if eval suites contain zero deterministic or file-read assertions recognized by grader.ts
  const evalsDir = path.join(resolvedDir, "evals");
  if (fs.existsSync(evalsDir) && fs.statSync(evalsDir).isDirectory()) {
    try {
      const loaded = loadSkillEvals(resolvedDir);
      if (loaded.evals.length > 0) {
        const hasDeterministicOrRead = loaded.evals.some((ev) =>
          ev.assertions.some(
            (a) => parseReadAssertion(a) !== null || tryDeterministicCheck(a, "") !== null,
          ),
        );
        if (!hasDeterministicOrRead) {
          warnings.push(
            `Skill evals contain only semantic assertions; add deterministic ("The output includes ...", "The output does NOT include ...") or file-read ("The agent read references/<file>.md") assertions for objective grading.`,
          );
        }
      }
    } catch (err) {
      errors.push(`Eval suite validation error: ${(err as Error).message}`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

/**
 * Validates every skill directory (containing SKILL.md) under skillsDir.
 */
export function validateAllSkills(
  skillsDir: string,
): Array<{ name: string; dir: string; result: ValidationResult }> {
  const resolved = path.resolve(skillsDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    return [];
  }

  const results: Array<{ name: string; dir: string; result: ValidationResult }> = [];
  for (const entry of fs
    .readdirSync(resolved, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(resolved, entry.name);
    if (fs.existsSync(path.join(dir, "SKILL.md"))) {
      results.push({ name: entry.name, dir, result: validateSkill(dir) });
    }
  }
  return results;
}
