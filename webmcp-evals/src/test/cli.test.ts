/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../bin/webmcp-evals.js", import.meta.url));

function help(...args: string[]): string {
  return execFileSync(process.execPath, [CLI, ...args], { encoding: "utf-8" });
}

describe("CLI option scope and deprecated flags", () => {
  it("hides deprecated --backend from help on all commands", () => {
    assert.doesNotMatch(help("--help"), /--backend/);
    assert.doesNotMatch(help("local", "--help"), /--backend/);
    assert.doesNotMatch(help("browser", "--help"), /--backend/);
    assert.doesNotMatch(help("smoke", "--help"), /--backend/);
    assert.doesNotMatch(help("simulate", "--help"), /--backend/);
    assert.match(help("simulate", "--help"), /--open/);
  });

  it("accepts deprecated -b / --backend as a no-op with a warning on local and browser", () => {
    for (const [subcommand, args, backendValue, expectedHint] of [
      [
        "local",
        ["-t", "nonexistent-tools.json", "-e", "nonexistent-evals.json"],
        "vercel",
        /AI SDK/,
      ],
      [
        "local",
        ["-t", "nonexistent-tools.json", "-e", "nonexistent-evals.json"],
        "gemini",
        /google:gemini/,
      ],
      [
        "local",
        ["-t", "nonexistent-tools.json", "-e", "nonexistent-evals.json"],
        "ollama",
        /ollama:<model>/,
      ],
      [
        "browser",
        ["-u", "https://example.test", "-e", "nonexistent-evals.json"],
        "gemini",
        /google:gemini/,
      ],
    ] as const) {
      const result = spawnSync(
        process.execPath,
        [CLI, subcommand, "--backend", backendValue, ...args],
        { encoding: "utf-8" },
      );

      assert.doesNotMatch(result.stderr, /unknown option/);
      assert.match(result.stderr, /--backend is deprecated and ignored/);
      assert.match(result.stderr, expectedHint);
    }

    const shortFlag = spawnSync(
      process.execPath,
      [
        CLI,
        "local",
        "-b",
        "ollama",
        "-t",
        "nonexistent-tools.json",
        "-e",
        "nonexistent-evals.json",
      ],
      { encoding: "utf-8" },
    );
    assert.doesNotMatch(shortFlag.stderr, /unknown option/);
    assert.match(shortFlag.stderr, /--backend is deprecated and ignored/);
    assert.match(shortFlag.stderr, /ollama:<model>/);
  });

  it("rejects --backend instead of accepting it for simulate", () => {
    const result = spawnSync(
      process.execPath,
      [CLI, "--backend", "gemini", "simulate", "-u", "https://example.test", "-s", "x.json"],
      { encoding: "utf-8" },
    );

    assert.notStrictEqual(result.status, 0);
    assert.match(result.stderr, /unknown option '--backend'/);
  });

  it("offers extension flags on browser and simulate commands only", () => {
    assert.doesNotMatch(help("--help"), /--extension/);
    assert.doesNotMatch(help("local", "--help"), /--extension/);
    assert.doesNotMatch(help("smoke", "--help"), /--extension/);

    for (const subcommand of ["browser", "simulate"]) {
      const subHelp = help(subcommand, "--help");
      assert.match(subHelp, /--extension <id-or-name-or-path>/);
      assert.match(subHelp, /--browser-url <url>/);
      assert.match(subHelp, /--user-data-dir <path>/);
      assert.match(subHelp, /--confirm-policy <policy>/);
    }
  });

  it("offers --codemode on browser and simulate commands only", () => {
    assert.doesNotMatch(help("--help"), /--codemode/);
    assert.doesNotMatch(help("local", "--help"), /--codemode/);
    assert.doesNotMatch(help("smoke", "--help"), /--codemode/);

    for (const subcommand of ["browser", "simulate"]) {
      assert.match(help(subcommand, "--help"), /--codemode/);
    }
  });

  it("rejects invalid --confirm-policy values", () => {
    const result = spawnSync(
      process.execPath,
      [
        CLI,
        "browser",
        "-u",
        "https://example.test",
        "-e",
        "x.json",
        "--extension",
        "WebMCP Agent",
        "--confirm-policy",
        "yolo",
      ],
      { encoding: "utf-8" },
    );

    assert.notStrictEqual(result.status, 0);
    assert.match(result.stderr, /Expected one of: "allow-once", "always-allow", "deny", "none"/);
  });

  it("offers --openai-api globally and rejects invalid values", () => {
    assert.match(help("--help"), /--openai-api <transport>/);

    for (const invalid of ["realtime", ""]) {
      const result = spawnSync(
        process.execPath,
        [CLI, "--openai-api", invalid, "local", "-t", "t.json", "-e", "e.json"],
        { encoding: "utf-8" },
      );

      assert.notStrictEqual(result.status, 0);
      assert.match(result.stderr, /Expected one of: "chat-completions", "responses"/);
    }
  });
});
