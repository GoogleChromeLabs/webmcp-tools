/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { calculateStats, computeDelta, buildBenchmarkReport } from "../aggregate-benchmark.js";
import { parseCliArgs } from "../cli.js";
import { gradeAssertions, tryDeterministicCheck } from "../grader.js";
import {
  bundleSkillEvals,
  checkSkillBundle,
  discoverSkills,
  loadSkillEvals,
  validateEvalItem,
  validateTriggerQueries,
} from "../loader.js";
import { packageSkill } from "../package-skill.js";
import { saveBenchmarkWorkspace } from "../reporter.js";
import { runSkillEvals } from "../runner.js";
import { runTriggerEval } from "../trigger-eval.js";
import type { ConfigStats, EvalCase, SingleRunResult } from "../types.js";
import { MAX_SKILL_BYTES, validateSkill } from "../validate-skill.js";
import {
  isAllowedOrigin,
  isValidEvalId,
  isValidIteration,
  isValidSkillName,
  resolveSafePath,
} from "../../eval-viewer/security.js";

describe("Eval Runner - Loader", () => {
  it("discovers skills in skills directory", () => {
    const skills = discoverSkills(path.resolve("skills"));
    expect(skills.length).toBeGreaterThan(0);
    expect(skills.some((s) => s.name === "build-webmcp-tools")).toBe(true);
  });

  it("loads modular suites for build-webmcp-tools", () => {
    const skill = loadSkillEvals(path.resolve("skills/build-webmcp-tools"));
    expect(skill.name).toBe("build-webmcp-tools");
    expect(skill.evals.length).toBe(82);
    expect(skill.suites).toContain("stage-0-router");
    expect(skill.suites).toContain("stage-6-frameworks");
    expect(skill.suites).toContain("core-principles");
    expect(skill.suites).toContain("auditing-readiness");
  });

  it("validates eval cases according to agentskills schema", () => {
    const validCase: EvalCase = {
      id: "test-case-1",
      prompt: "Do something",
      expected_output: "Expected output",
      assertions: ["The output includes something"],
    };

    expect(() => validateEvalItem(validCase, "test.json", process.cwd())).not.toThrow();

    const invalidCase = {
      id: "bad-case",
      prompt: "Do something",
      // missing expected_output
      assertions: [],
    };
    expect(() => validateEvalItem(invalidCase, "bad.json", process.cwd())).toThrow();
  });
});

describe("Eval Runner - Aggregate Benchmark", () => {
  it("calculates mean, stddev, min, max correctly", () => {
    const stats = calculateStats([1.0, 0.5, 0.75]);
    expect(stats.mean).toBe(0.75);
    expect(stats.min).toBe(0.5);
    expect(stats.max).toBe(1.0);
    expect(stats.stddev).toBeGreaterThan(0);
  });

  it("handles empty and single-value lists", () => {
    expect(calculateStats([])).toEqual({ mean: 0, stddev: 0, min: 0, max: 0 });
    expect(calculateStats([0.8])).toEqual({ mean: 0.8, stddev: 0, min: 0.8, max: 0.8 });
  });

  it("computes delta between with_skill and without_skill", () => {
    const withSkill: ConfigStats = {
      pass_rate: { mean: 0.9, stddev: 0.1, min: 0.8, max: 1.0 },
      time_seconds: { mean: 2.5, stddev: 0.3, min: 2.0, max: 3.0 },
      tokens: { mean: 1200, stddev: 100, min: 1000, max: 1400 },
    };
    const withoutSkill: ConfigStats = {
      pass_rate: { mean: 0.4, stddev: 0.2, min: 0.2, max: 0.6 },
      time_seconds: { mean: 2.0, stddev: 0.2, min: 1.8, max: 2.2 },
      tokens: { mean: 800, stddev: 80, min: 700, max: 900 },
    };

    const delta = computeDelta(withSkill, withoutSkill);
    expect(delta.pass_rate).toBe(0.5);
    expect(delta.time_seconds).toBe(0.5);
    expect(delta.tokens).toBe(400);
  });

  it("populates metadata with runs_per_configuration and total_runs", () => {
    const runs: SingleRunResult[] = [
      {
        eval_id: "case-1",
        config: "with_skill",
        run_number: 1,
        output: "test 1",
        timing: { duration_ms: 1000, total_tokens: 100 },
        grading: {
          assertion_results: [],
          summary: { passed: 1, failed: 0, total: 1, pass_rate: 1.0 },
        },
      },
      {
        eval_id: "case-1",
        config: "without_skill",
        run_number: 1,
        output: "test 1 without",
        timing: { duration_ms: 800, total_tokens: 80 },
        grading: {
          assertion_results: [],
          summary: { passed: 0, failed: 1, total: 1, pass_rate: 0.0 },
        },
      },
    ];

    const report = buildBenchmarkReport("test-skill", 1, runs, {
      model: "gemini-2.5-flash",
      runsPerConfiguration: 1,
    });

    expect(report.metadata).toBeDefined();
    expect(report.metadata?.runs_per_configuration).toBe(1);
    expect(report.metadata?.total_runs).toBe(2);
    expect(report.metadata?.model).toBe("gemini-2.5-flash");
    expect(report.metadata?.evals_run).toEqual(["case-1"]);
  });

  it("averages multi-trial runs per eval_id accurately", () => {
    const runs: SingleRunResult[] = [
      {
        eval_id: "case-1",
        config: "with_skill",
        run_number: 1,
        output: "trial 1",
        timing: { duration_ms: 1000, total_tokens: 100 },
        grading: {
          assertion_results: [],
          summary: { passed: 2, failed: 0, total: 2, pass_rate: 1.0 },
        },
      },
      {
        eval_id: "case-1",
        config: "with_skill",
        run_number: 2,
        output: "trial 2",
        timing: { duration_ms: 2000, total_tokens: 200 },
        grading: {
          assertion_results: [],
          summary: { passed: 1, failed: 1, total: 2, pass_rate: 0.5 },
        },
      },
      {
        eval_id: "case-1",
        config: "without_skill",
        run_number: 1,
        output: "trial 1 without",
        timing: { duration_ms: 1000, total_tokens: 100 },
        grading: {
          assertion_results: [],
          summary: { passed: 0, failed: 2, total: 2, pass_rate: 0.0 },
        },
      },
      {
        eval_id: "case-1",
        config: "without_skill",
        run_number: 2,
        output: "trial 2 without",
        timing: { duration_ms: 1000, total_tokens: 100 },
        grading: {
          assertion_results: [],
          summary: { passed: 0, failed: 2, total: 2, pass_rate: 0.0 },
        },
      },
    ];

    const report = buildBenchmarkReport("test-skill", 1, runs, {
      runsPerConfiguration: 2,
    });

    expect(report.metadata?.runs_per_configuration).toBe(2);
    expect(report.metadata?.total_runs).toBe(4);
    const evalRes = report.eval_results[0];
    expect(evalRes.id).toBe("case-1");
    expect(evalRes.with_skill.pass_rate).toBe(0.75);
    expect(evalRes.with_skill.passed).toBe(false); // not all passed
    expect(evalRes.with_skill.time_seconds).toBe(1.5);
    expect(evalRes.with_skill.tokens).toBe(150);
    expect(evalRes.without_skill?.pass_rate).toBe(0.0);
    expect(evalRes.delta_pass_rate).toBe(0.75);
  });
});

describe("Eval Runner - Grader", () => {
  it("evaluates deterministic negative assertions", async () => {
    const goodOutput = 'import { useWebMCP } from "use-webmcp-tool";';
    const badOutput = 'import { modelContext } from "navigator.modelContext";';

    const assertions = ["The output does NOT include navigator.modelContext"];

    const goodResult = await gradeAssertions(goodOutput, "expected", assertions);
    expect(goodResult.summary.passed).toBe(1);
    expect(goodResult.assertion_results[0].passed).toBe(true);
    expect(goodResult.assertion_results[0].evidence).toContain("does not appear");

    const badResult = await gradeAssertions(badOutput, "expected", assertions);
    expect(badResult.summary.failed).toBe(1);
    expect(badResult.assertion_results[0].passed).toBe(false);
  });

  it("evaluates deterministic positive inclusion assertions", async () => {
    const output = "const config = { readOnlyHint: true };";
    const assertions = ["The output includes readOnlyHint: true"];

    const result = await gradeAssertions(output, "expected", assertions);
    expect(result.summary.passed).toBe(1);
    expect(result.assertion_results[0].passed).toBe(true);
  });

  it("distinguishes deterministic tokens from semantic descriptive assertions", () => {
    const output = '<form toolname="search" toolautosubmit>';

    // Quoted token
    const quoted = tryDeterministicCheck("The output includes 'toolname'", output);
    expect(quoted).not.toBeNull();
    expect(quoted?.passed).toBe(true);

    // Key-value pair
    const kv = tryDeterministicCheck(
      "The output includes readOnlyHint: true",
      "readOnlyHint: true",
    );
    expect(kv).not.toBeNull();
    expect(kv?.passed).toBe(true);

    // Multi-word descriptive sentence must fall through (return null) for semantic evaluation
    const descriptive1 = tryDeterministicCheck(
      "The output includes the toolname attribute on the form",
      output,
    );
    expect(descriptive1).toBeNull();

    const descriptive2 = tryDeterministicCheck(
      "The output includes AbortController or signal lifecycle management",
      output,
    );
    expect(descriptive2).toBeNull();
  });
});

describe("Skill Authoring - Validation & Packaging", () => {
  it("validates build-webmcp-tools skill directory", () => {
    const res = validateSkill(path.resolve("skills/build-webmcp-tools"));
    expect(res.valid).toBe(true);
    expect(res.errors).toHaveLength(0);
  });

  it("validates any internal skills under .agents/skills when present", () => {
    const internalDir = path.resolve(".agents/skills");
    if (!fs.existsSync(internalDir)) return;
    for (const entry of fs.readdirSync(internalDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(internalDir, entry.name);
      if (!fs.existsSync(path.join(dir, "SKILL.md"))) continue;
      const res = validateSkill(dir);
      expect(res.valid).toBe(true);
      expect(res.errors).toHaveLength(0);
    }
  });

  it("enforces the 24,000-byte SKILL.md cap and 1-level-deep references", () => {
    const tmpRoot = path.resolve("node_modules/.cache/test-validate-rules");
    const skillDir = path.join(tmpRoot, "oversized-skill");
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.mkdirSync(path.join(skillDir, "references", "nested"), { recursive: true });
    fs.writeFileSync(path.join(skillDir, "references", "nested", "deep.md"), "# Deep\n", "utf8");

    const hugeBody = "x".repeat(MAX_SKILL_BYTES + 100);
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---\nname: oversized-skill\ndescription: Validates constraints.\n---\nSee [deep](./references/nested/deep.md)\n${hugeBody}\n`,
      "utf8",
    );

    try {
      const res = validateSkill(skillDir);
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.includes(`${MAX_SKILL_BYTES} bytes`))).toBe(true);
      expect(res.errors.some((e) => e.includes("references/nested/"))).toBe(true);
      expect(res.errors.some((e) => e.includes("exceeds one-level depth"))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("rejects single-sided --mode with-only in CLI and runner", async () => {
    expect(() => parseCliArgs(["--mode", "with-only"])).toThrow(/Single-sided runs are prohibited/);
    expect(parseCliArgs(["--mode", "comparison"]).mode).toBe("comparison");

    const mockSkill = {
      name: "test-mock-skill",
      dir: "/fake/dir",
      skillPath: "/fake/dir/SKILL.md",
      systemInstruction: "Test instruction",
      evals: [],
      suites: [],
    };
    await expect(
      runSkillEvals(mockSkill, { mode: "with-only" as unknown as "comparison", mock: true }),
    ).rejects.toThrow(/Single-sided runs are prohibited/);
  });

  it("rejects read assertions targeting non-existent files and invalid trigger queries", () => {
    const brokenReadCase: EvalCase = {
      id: "broken-read",
      prompt: "Prompt",
      expected_output: "Expected",
      assertions: ["The agent read references/does-not-exist.md"],
    };
    expect(() =>
      validateEvalItem(brokenReadCase, "test.json", path.resolve("skills/build-webmcp-tools")),
    ).toThrow(/non-existent file/);

    expect(() => validateTriggerQueries([], "trigger-queries.json")).toThrow();
    expect(() =>
      validateTriggerQueries([{ query: "Only positive", should_trigger: true }], "tq.json"),
    ).toThrow(/both should_trigger: true and should_trigger: false/);
  });

  it("checks bundle sync non-destructively (in-sync, stale, invalid JSON, missing) and parses --check-bundle", () => {
    expect(parseCliArgs(["--check-bundle"]).checkBundle).toBe(true);

    const tmpRoot = path.resolve("node_modules/.cache/test-check-bundle");
    const skillDir = path.join(tmpRoot, "sample-skill");
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.mkdirSync(path.join(skillDir, "evals", "suites"), { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: sample-skill\ndescription: Sample skill.\n---\n# Sample\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(skillDir, "evals", "suites", "basic.json"),
      JSON.stringify(
        {
          skill_name: "sample-skill",
          suite: "basic",
          evals: [
            {
              id: "case-1",
              prompt: "Help me.",
              expected_output: "Guidance.",
              assertions: ["The agent explains clearly."],
            },
          ],
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    try {
      const evalsJsonPath = path.join(skillDir, "evals", "evals.json");

      // Missing evals.json -> not in sync, and checkSkillBundle must not create the file
      const missing = checkSkillBundle(skillDir);
      expect(missing.inSync).toBe(false);
      expect(missing.reason).toBe("missing");
      expect(fs.existsSync(evalsJsonPath)).toBe(false);

      // Bundle -> now in sync
      bundleSkillEvals(skillDir);
      expect(checkSkillBundle(skillDir).inSync).toBe(true);

      // Validator warns when evals contain zero deterministic/read assertions
      const valRes = validateSkill(skillDir);
      expect(valRes.valid).toBe(true);
      expect(valRes.warnings.some((w) => w.includes("only semantic assertions"))).toBe(true);

      // Stale evals.json -> not in sync, and file must remain untouched
      const staleText = '{"skill_name":"sample-skill","evals":[]}\n';
      fs.writeFileSync(evalsJsonPath, staleText, "utf8");
      const stale = checkSkillBundle(skillDir);
      expect(stale.inSync).toBe(false);
      expect(stale.reason).toBe("stale");
      expect(fs.readFileSync(evalsJsonPath, "utf8")).toBe(staleText);

      // Invalid JSON -> reported as invalid_json and untouched
      fs.writeFileSync(evalsJsonPath, "{broken", "utf8");
      const invalid = checkSkillBundle(skillDir);
      expect(invalid.inSync).toBe(false);
      expect(invalid.reason).toBe("invalid_json");
      expect(fs.readFileSync(evalsJsonPath, "utf8")).toBe("{broken");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("flags non-discriminating and non-positive delta cases in benchmark diagnostics", () => {
    const runs: SingleRunResult[] = [
      {
        eval_id: "always-passes",
        config: "with_skill",
        run_number: 1,
        output: "ok",
        timing: { duration_ms: 100, total_tokens: 50 },
        grading: {
          assertion_results: [],
          summary: { passed: 1, failed: 0, total: 1, pass_rate: 1.0 },
        },
      },
      {
        eval_id: "always-passes",
        config: "without_skill",
        run_number: 1,
        output: "ok",
        timing: { duration_ms: 100, total_tokens: 50 },
        grading: {
          assertion_results: [],
          summary: { passed: 1, failed: 0, total: 1, pass_rate: 1.0 },
        },
      },
    ];
    const report = buildBenchmarkReport("test-skill", 1, runs);
    expect(report.diagnostics).toBeDefined();
    expect(report.diagnostics?.[0]).toContain("Non-discriminating eval 'always-passes'");
  });

  it("packages skill into .skill zip archive excluding evals", () => {
    const testOutDir = path.resolve("node_modules/.cache/test-pack");
    const res = packageSkill("skills/build-webmcp-tools", testOutDir);
    expect(res.success).toBe(true);
    expect(res.archivePath).toBeDefined();
    expect(fs.existsSync(res.archivePath!)).toBe(true);

    // Clean up test archive
    if (res.archivePath && fs.existsSync(res.archivePath)) {
      fs.unlinkSync(res.archivePath);
    }
  });
});

describe("Skill Authoring - Trigger Evaluation", () => {
  it("evaluates trigger queries and computes precision, recall, and F1", async () => {
    const queries = [
      { query: "Build WebMCP tools for my React application", should_trigger: true },
      { query: "How do I cook homemade spaghetti carbonara?", should_trigger: false },
    ];

    const report = await runTriggerEval("build-webmcp-tools", "WebMCP tools design", queries, {
      mock: true,
    });

    expect(report.metrics.total).toBe(2);
    expect(report.metrics.passed).toBe(2);
    expect(report.metrics.accuracy).toBe(1.0);
    expect(report.metrics.precision).toBe(1.0);
    expect(report.metrics.recall).toBe(1.0);
    expect(report.metrics.f1).toBe(1.0);
  });
});

describe("Eval Runner - Multi-Trial Execution", () => {
  it("executes multiple trials per configuration when runs option is specified", async () => {
    const mockSkill = {
      name: "test-mock-skill",
      dir: "/fake/dir",
      skillPath: "/fake/dir/SKILL.md",
      systemInstruction: "Test instruction",
      evals: [
        {
          id: "test-multi-1",
          prompt: "Test prompt",
          expected_output: "Expected output",
          assertions: ["The output includes MOCK OUTPUT"],
        },
      ],
      suites: ["mock-suite"],
    };

    const results = await runSkillEvals(mockSkill, {
      mock: true,
      runs: 2,
      mode: "comparison",
    });

    // 1 eval * 2 configurations * 2 runs = 4 results
    expect(results).toHaveLength(4);

    const withRuns = results.filter((r) => r.config === "with_skill");
    const withoutRuns = results.filter((r) => r.config === "without_skill");

    expect(withRuns).toHaveLength(2);
    expect(withoutRuns).toHaveLength(2);

    expect(withRuns[0].run_number).toBe(1);
    expect(withRuns[1].run_number).toBe(2);
    expect(withoutRuns[0].run_number).toBe(1);
    expect(withoutRuns[1].run_number).toBe(2);
  });

  it("saves multi-trial directory structure and benchmark metadata", () => {
    const testWorkspace = path.resolve("node_modules/.cache/test-workspace");

    const runs: SingleRunResult[] = [
      {
        eval_id: "sample-eval",
        config: "with_skill",
        run_number: 1,
        output: "response 1",
        timing: { duration_ms: 100, total_tokens: 50 },
        grading: {
          assertion_results: [],
          summary: { passed: 1, failed: 0, total: 1, pass_rate: 1.0 },
        },
      },
      {
        eval_id: "sample-eval",
        config: "with_skill",
        run_number: 2,
        output: "response 2",
        timing: { duration_ms: 120, total_tokens: 60 },
        grading: {
          assertion_results: [],
          summary: { passed: 1, failed: 0, total: 1, pass_rate: 1.0 },
        },
      },
      {
        eval_id: "sample-eval",
        config: "without_skill",
        run_number: 1,
        output: "response without 1",
        timing: { duration_ms: 80, total_tokens: 40 },
        grading: {
          assertion_results: [],
          summary: { passed: 0, failed: 1, total: 1, pass_rate: 0.0 },
        },
      },
      {
        eval_id: "sample-eval",
        config: "without_skill",
        run_number: 2,
        output: "response without 2",
        timing: { duration_ms: 90, total_tokens: 45 },
        grading: {
          assertion_results: [],
          summary: { passed: 0, failed: 1, total: 1, pass_rate: 0.0 },
        },
      },
    ];

    const { iterationDir, benchmarkPath, report } = saveBenchmarkWorkspace("mock-skill", runs, {
      workspaceDir: testWorkspace,
      iteration: 99,
      runsPerConfiguration: 2,
    });

    expect(report.metadata?.runs_per_configuration).toBe(2);
    expect(report.metadata?.total_runs).toBe(4);
    expect(fs.existsSync(benchmarkPath)).toBe(true);

    // Verify multi-run subdirectories exist
    expect(
      fs.existsSync(
        path.join(
          iterationDir,
          "eval-sample-eval",
          "with_skill",
          "run-1",
          "outputs",
          "response.md",
        ),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          iterationDir,
          "eval-sample-eval",
          "with_skill",
          "run-2",
          "outputs",
          "response.md",
        ),
      ),
    ).toBe(true);
    // Verify fallback canonical path exists for backwards compatibility
    expect(
      fs.existsSync(
        path.join(iterationDir, "eval-sample-eval", "with_skill", "outputs", "response.md"),
      ),
    ).toBe(true);

    // Clean up test workspace
    fs.rmSync(iterationDir, { recursive: true, force: true });
  });

  it("safely falls back to 1 run when invalid runs (NaN or negative) is passed to runSkillEvals", async () => {
    const mockSkill = {
      name: "test-mock-skill",
      dir: "/fake/dir",
      skillPath: "/fake/dir/SKILL.md",
      systemInstruction: "Test instruction",
      evals: [
        {
          id: "test-guard-1",
          prompt: "Test prompt",
          expected_output: "Expected output",
          assertions: ["The output includes MOCK OUTPUT"],
        },
      ],
      suites: ["mock-suite"],
    };

    const nanResults = await runSkillEvals(mockSkill, {
      mock: true,
      runs: NaN,
      mode: "comparison",
    });
    expect(nanResults).toHaveLength(2); // 1 with + 1 without

    const negResults = await runSkillEvals(mockSkill, {
      mock: true,
      runs: -5,
      mode: "comparison",
    });
    expect(negResults).toHaveLength(2);
  });

  it("safely guards runsPerConfiguration against negative numbers in buildBenchmarkReport and saveBenchmarkWorkspace", () => {
    const runs: SingleRunResult[] = [
      {
        eval_id: "case-1",
        config: "with_skill",
        run_number: 1,
        output: "test 1",
        timing: { duration_ms: 1000, total_tokens: 100 },
        grading: {
          assertion_results: [],
          summary: { passed: 1, failed: 0, total: 1, pass_rate: 1.0 },
        },
      },
    ];

    const report = buildBenchmarkReport("test-skill", 1, runs, {
      runsPerConfiguration: -2,
    });
    expect(report.metadata?.runs_per_configuration).toBe(1);

    const testWorkspace = path.resolve("node_modules/.cache/test-workspace-guard");
    const { iterationDir, report: savedReport } = saveBenchmarkWorkspace("test-skill", runs, {
      workspaceDir: testWorkspace,
      runsPerConfiguration: -2,
    });
    expect(savedReport.metadata?.runs_per_configuration).toBe(1);
    fs.rmSync(iterationDir, { recursive: true, force: true });
  });
});

describe("Eval Viewer - Security & Path Traversal Guards", () => {
  it("validates skill names to prevent path traversal", () => {
    expect(isValidSkillName("build-webmcp-tools")).toBe(true);
    expect(isValidSkillName("my_skill_1")).toBe(true);
    expect(isValidSkillName("../../evil")).toBe(false);
    expect(isValidSkillName("skill/subfolder")).toBe(false);
    expect(isValidSkillName("skill\\subfolder")).toBe(false);
    expect(isValidSkillName("")).toBe(false);
    expect(isValidSkillName(null)).toBe(false);
  });

  it("validates iteration numbers strictly", () => {
    expect(isValidIteration(1)).toBe(true);
    expect(isValidIteration("5")).toBe(true);
    expect(isValidIteration(0)).toBe(false);
    expect(isValidIteration(-1)).toBe(false);
    expect(isValidIteration(1.5)).toBe(false);
    expect(isValidIteration("abc")).toBe(false);
    expect(isValidIteration(NaN)).toBe(false);
  });

  it("validates eval_id to prevent directory traversal", () => {
    expect(isValidEvalId("stage-6-test")).toBe(true);
    expect(isValidEvalId("case.1_foo")).toBe(true);
    expect(isValidEvalId("../../../etc/passwd")).toBe(false);
    expect(isValidEvalId("case/test")).toBe(false);
  });

  it("safely resolves paths within root directory and blocks traversal attempts", () => {
    const root = path.resolve("evals-workspace");
    const safePath = resolveSafePath(root, "skill-a", "iteration-1", "feedback.json");
    expect(safePath).toBe(path.join(root, "skill-a", "iteration-1", "feedback.json"));

    // Traversal attempts
    expect(resolveSafePath(root, "..", "outside.json")).toBeNull();
    expect(resolveSafePath(root, "skill-a", "..", "..", "outside.json")).toBeNull();
    expect(resolveSafePath(root, "../../../etc/passwd")).toBeNull();
  });

  it("blocks symbolic links that point outside root directory", () => {
    const root = path.resolve("evals-workspace");
    const testDir = path.join(root, "symlink-test");
    fs.mkdirSync(testDir, { recursive: true });

    const outsideTarget = path.resolve(process.cwd(), "..", "outside-eval-test.json");
    fs.writeFileSync(outsideTarget, "{}", "utf8");

    const symlinkPath = path.join(testDir, "symlink.json");
    if (fs.existsSync(symlinkPath)) fs.unlinkSync(symlinkPath);
    try {
      try {
        fs.symlinkSync(outsideTarget, symlinkPath);
      } catch (err: any) {
        if (err.code === "EPERM" || err.code === "EACCES" || err.code === "ENOSYS") {
          // Symlinks require elevated privileges or Developer Mode on Windows; skip if not permitted
          return;
        }
        throw err;
      }
      expect(resolveSafePath(root, "symlink-test", "symlink.json")).toBeNull();
    } finally {
      if (fs.existsSync(symlinkPath)) fs.unlinkSync(symlinkPath);
      if (fs.existsSync(outsideTarget)) fs.unlinkSync(outsideTarget);
      if (fs.existsSync(testDir)) fs.rmdirSync(testDir);
    }
  });

  it("validates request origins to block cross-site requests", () => {
    const localReq = {
      headers: {
        host: "localhost:3333",
        origin: "http://localhost:3333",
      },
    } as any;
    expect(isAllowedOrigin(localReq)).toBe(true);

    const ipReq = {
      headers: {
        host: "127.0.0.1:3333",
        origin: "http://127.0.0.1:3333",
      },
    } as any;
    expect(isAllowedOrigin(ipReq)).toBe(true);

    const crossSiteReq = {
      headers: {
        host: "localhost:3333",
        origin: "https://evil.com",
        "sec-fetch-site": "cross-site",
      },
    } as any;
    expect(isAllowedOrigin(crossSiteReq)).toBe(false);

    const evilOriginReq = {
      headers: {
        host: "localhost:3333",
        origin: "https://malicious-website.com",
      },
    } as any;
    expect(isAllowedOrigin(evilOriginReq)).toBe(false);

    const evilHostReq = {
      headers: {
        host: "evil-rebinding.com",
      },
    } as any;
    expect(isAllowedOrigin(evilHostReq)).toBe(false);
  });
});

describe("Eval Runner - Provider Retry & Error Handling", () => {
  it("fails immediately on non-transient 4xx errors without retrying", async () => {
    const { generateContent, NonRetryableError } = await import("../provider.js");

    let callCount = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      callCount++;
      return new Response("Invalid model name", { status: 404, statusText: "Not Found" });
    };

    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "test-key";

    try {
      await expect(generateContent("test prompt")).rejects.toThrow(NonRetryableError);
      expect(callCount).toBe(1); // Must NOT retry
    } finally {
      globalThis.fetch = originalFetch;
      process.env.GEMINI_API_KEY = prevKey;
    }
  });
});
