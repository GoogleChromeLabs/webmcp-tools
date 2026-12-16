/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkSkillBundle, validateTriggerQueries } from "../loader.js";
import { MAX_SKILL_BYTES, validateAllSkills } from "../validate-skill.js";

const MAX_RULE_FILE_BYTES = 24_000;
const skillsRoot = path.resolve("skills");

function discoverSkillDirs(): string[] {
  if (!fs.existsSync(skillsRoot)) return [];
  return fs
    .readdirSync(skillsRoot, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && fs.existsSync(path.join(skillsRoot, entry.name, "SKILL.md")),
    )
    .map((entry) => path.join(skillsRoot, entry.name))
    .sort();
}

describe("Skill Repository Invariants", () => {
  it("validates every skill directory under skills/ with zero errors", () => {
    const results = validateAllSkills(skillsRoot);
    expect(results.length).toBeGreaterThan(0);

    for (const { name, result } of results) {
      expect(result.errors, `Validation errors in skill '${name}'`).toEqual([]);
      expect(result.valid).toBe(true);
    }
  });

  for (const skillDir of discoverSkillDirs()) {
    const skillName = path.basename(skillDir);

    it(`keeps ${skillName}/evals/evals.json in sync with evals/suites/*.json`, () => {
      const check = checkSkillBundle(skillDir);
      expect(check.inSync, `Out-of-sync bundle (${check.reason}) for ${skillName}`).toBe(true);
    });

    it(`validates ${skillName}/evals/trigger-queries.json schema when present`, () => {
      const triggerPath = path.join(skillDir, "evals", "trigger-queries.json");
      if (!fs.existsSync(triggerPath)) return;

      const parsed: unknown = JSON.parse(fs.readFileSync(triggerPath, "utf8"));
      expect(() => validateTriggerQueries(parsed, triggerPath)).not.toThrow();
    });

    it(`keeps ${skillName}/SKILL.md within the ${MAX_SKILL_BYTES}-byte cap`, () => {
      const skillMd = path.join(skillDir, "SKILL.md");
      const bytes = Buffer.byteLength(fs.readFileSync(skillMd, "utf8"), "utf8");
      expect(bytes).toBeLessThanOrEqual(MAX_SKILL_BYTES);
    });
  }

  it("keeps rule files (AGENTS.md) within the 24,000-byte cap and free of YAML frontmatter", () => {
    const candidates = [path.resolve("AGENTS.md"), path.resolve("..", "AGENTS.md")].filter((p) =>
      fs.existsSync(p),
    );

    for (const rulePath of candidates) {
      const content = fs.readFileSync(rulePath, "utf8");
      const bytes = Buffer.byteLength(content, "utf8");
      expect(bytes, `${rulePath} exceeds ${MAX_RULE_FILE_BYTES} bytes`).toBeLessThanOrEqual(
        MAX_RULE_FILE_BYTES,
      );
      expect(/^---\r?\n/.test(content), `${rulePath} must not start with YAML frontmatter`).toBe(
        false,
      );
    }
  });
});
