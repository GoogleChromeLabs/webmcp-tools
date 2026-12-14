/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unit tests for the report analyzer.
 * These tests run only locally and offline without requiring a live LLM connection or API keys.
 * They verify the eval source report data validation, title formatting, and payload optimization.
 * They do NOT check the LLM's reasoning outputs.
 */

import * as assert from "node:assert";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import * as ai from "ai";
import {
  formatShortTitle,
  readEvalReportJson,
  analyzeEvalReport,
  loadWebMcpContext,
  ANALYZER_MODEL_DEFAULT,
} from "../analyzer/index.js";

describe("Analyzer Core Functions", () => {
  describe("formatShortTitle", () => {
    it("should truncate long timestamps inside the title string", () => {
      const input = "report-1785141576397-run";
      const expected = "report-17...576397-run";
      assert.strictEqual(formatShortTitle(input), expected);
    });
  });

  describe("readEvalReportJson validation", () => {
    // Temporary test folder used to generate temporary test fixtures.
    // Files are written dynamically and cleaned up later
    const tempDir = path.resolve(process.cwd(), ".evals-test-temp");

    it("should throw error on unsupported file extension", async () => {
      await assert.rejects(
        () => readEvalReportJson("test-report.txt"),
        /Unsupported report file extension: "\.txt"/,
      );
    });

    it("should throw error if JSON report file is missing", async () => {
      await assert.rejects(
        () => readEvalReportJson(".evals-test-temp/non-existent.json"),
        /Failed to read JSON report/,
      );
    });

    it("should throw error on malformed JSON file", async () => {
      const malformedPath = path.join(tempDir, "malformed.json");
      await fs.mkdir(tempDir, { recursive: true });
      await fs.writeFile(malformedPath, "{ invalid json", "utf-8");

      try {
        await assert.rejects(
          () => readEvalReportJson(malformedPath),
          /Failed to parse JSON report/,
        );
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    });

    it("should throw error if report structure is missing config or results", async () => {
      const invalidPath = path.join(tempDir, "invalid-structure.json");
      await fs.mkdir(tempDir, { recursive: true });
      await fs.writeFile(invalidPath, JSON.stringify({ config: {} }), "utf-8"); // missing results

      try {
        await assert.rejects(() => readEvalReportJson(invalidPath), /Invalid report structure/);
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    });

    it("should successfully fall back to JSON file when HTML path is passed", async () => {
      const jsonPath = path.join(tempDir, "report-12345.json");
      const htmlPath = path.join(tempDir, "report-12345.html");
      await fs.mkdir(tempDir, { recursive: true });

      const reportData = {
        config: { url: "http://test" },
        results: { results: [] },
      };

      await fs.writeFile(jsonPath, JSON.stringify(reportData), "utf-8");
      // Write a dummy HTML file just to make sure it exists or passes setup
      await fs.writeFile(htmlPath, "<html></html>", "utf-8");

      try {
        const parsed = await readEvalReportJson(htmlPath);
        assert.deepStrictEqual(parsed, reportData);
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe("analyzeEvalReport availableTools deduplication", () => {
    // Temporary test folder used to generate temporary test fixtures.
    // Files are written dynamically and cleaned up later
    const tempDir = path.resolve(process.cwd(), ".evals-test-temp");

    it("should deduplicate availableTools and place them once at results level", async (t) => {
      await fs.mkdir(tempDir, { recursive: true });
      const jsonPath = path.join(tempDir, "report-dedup.json");

      const dummyTool1 = { functionName: "tool1", description: "First Tool" };
      const dummyTool2 = { functionName: "tool2", description: "Second Tool" };

      const reportData = {
        config: { url: "http://test" },
        results: {
          results: [
            {
              trajectory: [
                {
                  text: "step 1",
                  availableTools: [dummyTool1, dummyTool2],
                },
                {
                  text: "step 2",
                  availableTools: [dummyTool1], // duplicate
                },
              ],
            },
          ],
        },
      };

      await fs.writeFile(jsonPath, JSON.stringify(reportData), "utf-8");

      let capturedPromptPayload: any = null;
      const mockModel = {
        modelId: "mock-model",
        specificationVersion: "v2" as const,
        provider: "mock-provider",
        doGenerate: async (options: any) => {
          capturedPromptPayload = options;
          return {
            text: "Mocked analysis output text.",
            content: [{ type: "text" as const, text: "Mocked analysis output text." }],
            finishReason: "stop" as const,
            usage: { promptTokens: 10, completionTokens: 10 },
            rawCall: { rawPrompt: null, rawSettings: {} },
            responseMessages: [],
          };
        },
      };

      try {
        const result = await analyzeEvalReport(jsonPath, { model: ANALYZER_MODEL_DEFAULT } as any, {
          _testModel: mockModel,
          // Injects a dummy/mock model object during unit tests to avoid making real LLM API calls
        });

        assert.strictEqual(result, "Mocked analysis output text.");
        assert.ok(capturedPromptPayload, "model.doGenerate was not called");
        assert.ok(capturedPromptPayload.prompt, "prompt inputs were missing");

        const systemMsg = capturedPromptPayload.prompt.find((msg: any) => msg.role === "system");
        assert.ok(systemMsg, "System message not found in model input");
        assert.match(systemMsg.content, /--- Guide for webmcp ---/);
        assert.match(systemMsg.content, /--- Guide for agentic-forms ---/);
        assert.match(systemMsg.content, /--- Guide for agentic-javascript-tools ---/);

        const userMsg = capturedPromptPayload.prompt.find((msg: any) => msg.role === "user");
        assert.ok(userMsg, "User message not found in model input");
        const promptText = userMsg.content[0].text;

        // Extract the JSON report stringified in the prompt
        const jsonMatch = promptText.match(/```json\n([\s\S]+?)\n```/);
        assert.ok(jsonMatch, "Prompt should contain the JSON payload block");

        const parsedPayload = JSON.parse(jsonMatch[1]);

        // Verify availableTools was deleted from individual steps
        const step1 = parsedPayload.results.results[0].trajectory[0];
        const step2 = parsedPayload.results.results[0].trajectory[1];
        assert.strictEqual(step1.availableTools, undefined);
        assert.strictEqual(step2.availableTools, undefined);

        // Verify unique list is at results level
        assert.deepStrictEqual(parsedPayload.results.availableTools, [dummyTool1, dummyTool2]);
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    });

    it("should deduplicate simulation step availableTools, strip thoughtSignature, and preserve rubricResults", async () => {
      await fs.mkdir(tempDir, { recursive: true });
      const jsonPath = path.join(tempDir, "report-sim-dedup.json");

      const dummyTool1 = { functionName: "set_pizza_style", description: "Set pizza style" };
      const dummyTool2 = { functionName: "share_pizza", description: "Share pizza" };

      const reportData = {
        config: { url: "http://test", simulationsFile: "simulations.json" },
        results: {
          results: [
            {
              simulation: {
                name: "Pizza sim",
                rubrics: [{ id: "bbq-style", criterion: "Pizza style set to BBQ." }],
              },
              runIndex: 1,
              outcome: "fail",
              verdict: {
                passed: false,
                rubricResults: [
                  {
                    id: "bbq-style",
                    criterion: "Pizza style set to BBQ.",
                    passed: false,
                    reasoning: "Style remained Classic.",
                    evidence: ["set_pizza_style was not called"],
                  },
                ],
                turnsUsed: 1,
                durationMs: 200,
                endedBy: "user",
              },
              conversation: {
                turns: [
                  {
                    index: 1,
                    userMessage: "Make it BBQ",
                    agentText: "Done",
                    steps: [
                      {
                        text: "",
                        availableTools: [dummyTool1, dummyTool2],
                        toolCalls: [
                          {
                            toolName: "share_pizza",
                            providerMetadata: {
                              google: { thoughtSignature: "A".repeat(200) },
                            },
                          },
                        ],
                        toolResults: [
                          {
                            toolName: "share_pizza",
                            output: "Share URL: https://example.test",
                            providerMetadata: {
                              google: { thoughtSignature: "B".repeat(200), keepMe: true },
                            },
                          },
                        ],
                      },
                      {
                        text: "Done",
                        availableTools: [dummyTool1],
                        toolCalls: [],
                        toolResults: [],
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      };

      await fs.writeFile(jsonPath, JSON.stringify(reportData), "utf-8");

      let capturedPromptPayload: any = null;
      const mockModel = {
        modelId: "mock-model",
        specificationVersion: "v2" as const,
        provider: "mock-provider",
        doGenerate: async (options: any) => {
          capturedPromptPayload = options;
          return {
            text: "Mocked simulation analysis.",
            content: [{ type: "text" as const, text: "Mocked simulation analysis." }],
            finishReason: "stop" as const,
            usage: { promptTokens: 10, completionTokens: 10 },
            rawCall: { rawPrompt: null, rawSettings: {} },
            responseMessages: [],
          };
        },
      };

      try {
        const result = await analyzeEvalReport(jsonPath, { model: ANALYZER_MODEL_DEFAULT } as any, {
          _testModel: mockModel,
        });

        assert.strictEqual(result, "Mocked simulation analysis.");
        const systemMsg = capturedPromptPayload.prompt.find((msg: any) => msg.role === "system");
        assert.match(systemMsg.content, /verdict\.rubricResults/);

        const userMsg = capturedPromptPayload.prompt.find((msg: any) => msg.role === "user");
        const jsonMatch = userMsg.content[0].text.match(/```json\n([\s\S]+?)\n```/);
        assert.ok(jsonMatch);
        const parsedPayload = JSON.parse(jsonMatch[1]);

        const steps = parsedPayload.results.results[0].conversation.turns[0].steps;
        assert.strictEqual(steps[0].availableTools, undefined);
        assert.strictEqual(steps[1].availableTools, undefined);
        assert.strictEqual(steps[0].toolCalls[0].providerMetadata, undefined);
        assert.deepStrictEqual(steps[0].toolResults[0].providerMetadata, {
          google: { keepMe: true },
        });
        assert.deepStrictEqual(parsedPayload.results.availableTools, [dummyTool1, dummyTool2]);
        assert.strictEqual(
          parsedPayload.results.results[0].verdict.rubricResults[0].id,
          "bbq-style",
        );
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe("loadWebMcpContext", () => {
    it("should load all packaged WebMCP guides without .mwgrc opt-in or stdout truncation", async () => {
      const context = await loadWebMcpContext();

      assert.match(context, /--- Guide for webmcp ---/);
      assert.match(context, /--- Guide for agentic-forms ---/);
      assert.match(context, /--- Guide for agentic-javascript-tools ---/);
      assert.ok(
        Buffer.byteLength(context, "utf-8") > 9500,
        "Expected full inline guide content rather than a truncated CLI redirect",
      );
      assert.doesNotMatch(context, /Origin Trial features require explicit project opt-in/);
      assert.doesNotMatch(context, /mwg-guide-.*\.md/);
    });

    it("should resolve guides by category from gen/guides.json", async () => {
      const skillDir = await fs.mkdtemp(path.join(os.tmpdir(), "webmcp-evals-mwg-"));
      try {
        await fs.mkdir(path.join(skillDir, "gen"), { recursive: true });
        await fs.mkdir(path.join(skillDir, "guides", "custom-cat"), { recursive: true });
        await fs.writeFile(
          path.join(skillDir, "gen", "guides.json"),
          JSON.stringify([
            { id: "webmcp", category: "custom-cat" },
            { id: "agentic-forms", category: "custom-cat" },
            { id: "agentic-javascript-tools", category: "custom-cat" },
          ]),
          "utf-8",
        );
        await fs.writeFile(
          path.join(skillDir, "guides", "custom-cat", "webmcp.md"),
          "# WebMCP overview",
          "utf-8",
        );
        await fs.writeFile(
          path.join(skillDir, "guides", "custom-cat", "agentic-forms.md"),
          "# Declarative forms",
          "utf-8",
        );
        await fs.writeFile(
          path.join(skillDir, "guides", "custom-cat", "agentic-javascript-tools.md"),
          "# Imperative tools",
          "utf-8",
        );

        const context = await loadWebMcpContext({ skillDir });
        assert.match(context, /--- Guide for webmcp ---\n# WebMCP overview/);
        assert.match(context, /--- Guide for agentic-forms ---\n# Declarative forms/);
        assert.match(context, /--- Guide for agentic-javascript-tools ---\n# Imperative tools/);
      } finally {
        await fs.rm(skillDir, { recursive: true, force: true });
      }
    });

    it("should throw a descriptive error when a required guide is missing from guides.json", async () => {
      const skillDir = await fs.mkdtemp(path.join(os.tmpdir(), "webmcp-evals-mwg-"));
      try {
        await fs.mkdir(path.join(skillDir, "gen"), { recursive: true });
        await fs.writeFile(
          path.join(skillDir, "gen", "guides.json"),
          JSON.stringify([{ id: "webmcp", category: "webmcp" }]),
          "utf-8",
        );

        await assert.rejects(
          () => loadWebMcpContext({ skillDir }),
          /Failed to retrieve modern-web-guidance WebMCP context: Guide "agentic-forms" was not found/,
        );
      } finally {
        await fs.rm(skillDir, { recursive: true, force: true });
      }
    });

    it("should reject guide categories that escape the guides directory", async () => {
      const skillDir = await fs.mkdtemp(path.join(os.tmpdir(), "webmcp-evals-mwg-"));
      try {
        await fs.mkdir(path.join(skillDir, "gen"), { recursive: true });
        await fs.writeFile(
          path.join(skillDir, "gen", "guides.json"),
          JSON.stringify([
            { id: "webmcp", category: "../../outside" },
            { id: "agentic-forms", category: "webmcp" },
            { id: "agentic-javascript-tools", category: "webmcp" },
          ]),
          "utf-8",
        );

        await assert.rejects(
          () => loadWebMcpContext({ skillDir }),
          /Failed to retrieve modern-web-guidance WebMCP context: Invalid category/,
        );
      } finally {
        await fs.rm(skillDir, { recursive: true, force: true });
      }
    });

    it("should throw a descriptive error when a guide markdown file is missing", async () => {
      const skillDir = await fs.mkdtemp(path.join(os.tmpdir(), "webmcp-evals-mwg-"));
      try {
        await fs.mkdir(path.join(skillDir, "gen"), { recursive: true });
        await fs.writeFile(
          path.join(skillDir, "gen", "guides.json"),
          JSON.stringify([
            { id: "webmcp", category: "webmcp" },
            { id: "agentic-forms", category: "webmcp" },
            { id: "agentic-javascript-tools", category: "webmcp" },
          ]),
          "utf-8",
        );

        await assert.rejects(
          () => loadWebMcpContext({ skillDir }),
          /Failed to retrieve modern-web-guidance WebMCP context:.*ENOENT/,
        );
      } finally {
        await fs.rm(skillDir, { recursive: true, force: true });
      }
    });
  });
});
