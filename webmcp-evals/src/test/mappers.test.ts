/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { describe, it } from "node:test";
import {
  collectSchemaProjectionSummaries,
  collectSchemaProjectionsForTools,
  collectSchemaProjectionsFromResults,
  formatSchemaProjectionDetails,
  formatSchemaProjectionReport,
  mapJsonSchemaToAiTools,
  mapJsonSchemaToAiToolsWithDiagnostics,
  mapMessages,
  mapRawBrowserToolsToConfig,
  mapToolSchemaEntriesToTools,
  sanitizeSchema,
  sanitizeSchemaWithDiagnostics,
} from "../evaluator/mappers.js";
import { Tool } from "../types/tools.js";
import { WebMCPTool } from "puppeteer-core";

describe("mappers", () => {
  describe("sanitizeSchema", () => {
    it("should strip oneOf and anyOf from schemas", () => {
      const input = {
        type: "object",
        properties: {
          guests: {
            type: "string",
            oneOf: [{ const: "1", title: "1 Person" }],
            enum: ["1", "2"],
          },
          nested: {
            anyOf: [{ type: "string" }],
          },
        },
      };

      const output = sanitizeSchema(input);

      assert.deepStrictEqual(output, {
        type: "object",
        properties: {
          guests: {
            type: "string",
            enum: ["1", "2"],
          },
          nested: {},
        },
      });
    });

    it("should preserve default values including falsy and nested defaults", () => {
      const input = {
        type: "object",
        properties: {
          limit: { type: "integer", default: 20 },
          includeArchived: { type: "boolean", default: false },
          offset: { type: "integer", default: 0 },
          prefix: { type: "string", default: "" },
          filters: {
            type: "object",
            properties: {
              currency: { type: "string", default: "USD" },
              tags: { type: "array", items: { type: "string" }, default: ["featured"] },
            },
          },
        },
      };

      assert.deepStrictEqual(sanitizeSchema(input), input);
    });

    it("should safely handle null or raw schemas", () => {
      assert.deepStrictEqual(sanitizeSchema(null), null);
      assert.deepStrictEqual(sanitizeSchema("string"), "string");
      assert.deepStrictEqual(sanitizeSchema({}), {});
    });

    it("reports stripped oneOf/anyOf paths without mutating the source", () => {
      const input = {
        type: "object",
        properties: {
          guests: { type: "string", oneOf: [{ const: "1" }] },
          nested: { anyOf: [{ type: "string" }] },
        },
      };
      const before = JSON.stringify(input);
      const { sanitized, diagnostic } = sanitizeSchemaWithDiagnostics(input);
      assert.strictEqual(JSON.stringify(input), before);
      assert.ok(diagnostic.strippedOneOfPaths.some((p) => p.includes("guests")));
      assert.ok(diagnostic.strippedAnyOfPaths.some((p) => p.includes("nested")));
      assert.deepStrictEqual(sanitized.properties.nested, {});
    });

    it("handles root-level, array-nested, and combined oneOf/anyOf keywords", () => {
      const input = {
        type: "object",
        oneOf: [{ required: ["a"] }],
        anyOf: [{ required: ["b"] }],
        prefixItems: [{ oneOf: [{ type: "string" }] }],
      };
      const { sanitized, diagnostic } = sanitizeSchemaWithDiagnostics(input);
      assert.deepStrictEqual(diagnostic.strippedOneOfPaths, ["$", "prefixItems[0]"]);
      assert.deepStrictEqual(diagnostic.strippedAnyOfPaths, ["$"]);
      assert.strictEqual("oneOf" in sanitized, false);
      assert.strictEqual("anyOf" in sanitized, false);
      assert.deepStrictEqual(sanitized.prefixItems, [{}]);
    });

    it("preserves tool parameters literally named oneOf/anyOf and literal default/const/enum/examples data", () => {
      const input = {
        type: "object",
        properties: {
          oneOf: { type: "string", description: "Pick one tag" },
          anyOf: { type: "boolean", description: "Allow any" },
          filter: {
            type: "object",
            default: { oneOf: ["a", "b"] },
            const: { anyOf: [1, 2] },
            enum: [{ oneOf: ["x"] }],
            examples: [{ anyOf: ["y"] }],
          },
        },
        required: ["oneOf"],
      };
      const { sanitized, diagnostic } = sanitizeSchemaWithDiagnostics(input);
      assert.deepStrictEqual(sanitized, input);
      assert.deepStrictEqual(diagnostic, { strippedOneOfPaths: [], strippedAnyOfPaths: [] });
    });
  });

  describe("mapToolSchemaEntriesToTools", () => {
    it("preserves outputSchema objects, nulls, and omitted outputSchema/inputSchema", () => {
      const mapped = mapToolSchemaEntriesToTools([
        {
          name: "search_flights",
          description: "Search",
          inputSchema: { type: "object" },
          outputSchema: {
            type: "object",
            properties: { flight_id: { type: "string" } },
          },
        },
        {
          name: "initiate_booking",
          description: "Book",
          inputSchema: { type: "object" },
          outputSchema: null,
        },
        {
          name: "ping",
          description: "Ping",
          inputSchema: null,
        },
      ]);
      assert.deepStrictEqual(mapped[0].outputSchema, {
        type: "object",
        properties: { flight_id: { type: "string" } },
      });
      assert.strictEqual(mapped[1].outputSchema, null);
      assert.strictEqual(mapped[2].outputSchema, null);
      assert.deepStrictEqual(mapped[2].parameters, {});
    });

    it("preserves annotations and formats tool descriptions", () => {
      const mapped = mapToolSchemaEntriesToTools([
        {
          name: "delete_item",
          description: "Delete an item",
          inputSchema: { type: "object" },
          outputSchema: null,
          annotations: { readOnlyHint: false, destructiveHint: true },
        },
      ]);
      assert.deepStrictEqual(mapped[0].annotations, { readOnlyHint: false, destructiveHint: true });
      assert.strictEqual(mapped[0].outputSchema, null);
      assert.ok(mapped[0].description.includes("Delete an item"));
    });
  });

  describe("mapMessages", () => {
    it("should map user and model text messages", () => {
      const input = [
        { role: "user", type: "message", content: "Hello" },
        { role: "model", type: "message", content: "Hi there!" },
      ];

      const output = mapMessages(input);

      assert.deepStrictEqual(output, [
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi there!" },
      ]);
    });

    it("should map functioncall messages into tool-call assistant role", () => {
      const input = [
        {
          role: "model",
          type: "functioncall",
          name: "search_product",
          arguments: { query: "shoes" },
        },
      ];

      const output = mapMessages(input);

      assert.deepStrictEqual(output, [
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolName: "search_product",
              toolCallId: "call-search_product",
              input: { query: "shoes" },
            },
          ],
        },
      ]);
    });

    it("should map functionresponse messages into tool-result tool role", () => {
      const input = [
        {
          role: "user",
          type: "functionresponse",
          name: "search_product",
          response: { result: [{ id: "1", name: "Shoe" }] },
        },
      ];

      const output = mapMessages(input);

      assert.deepStrictEqual(output, [
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolName: "search_product",
              toolCallId: "call-search_product",
              output: { type: "json", value: [{ id: "1", name: "Shoe" }] },
            },
          ],
        },
      ]);
    });
  });

  describe("mapJsonSchemaToAiTools", () => {
    it("should map tools into AI SDK tool shapes", () => {
      const tools: Tool[] = [
        {
          functionName: "search",
          description: "Search items",
          parameters: { type: "object", properties: { query: { type: "string" } } },
        },
      ];

      const mapped = mapJsonSchemaToAiTools(tools);

      assert.strictEqual(typeof mapped.search, "object");
      assert.strictEqual(mapped.search.description, "Search items");
      assert.strictEqual(mapped.search.strict, false);
      assert.strictEqual(mapped.search.execute, undefined);
    });

    it("should preserve default values in inputSchema", () => {
      const tools: Tool[] = [
        {
          functionName: "list_hotels",
          description: "List hotels",
          parameters: {
            type: "object",
            properties: {
              currency: { type: "string", default: "USD" },
              adults: { type: "integer", default: 2 },
              freeCancellation: { type: "boolean", default: false },
            },
          },
        },
      ];

      const mapped = mapJsonSchemaToAiTools(tools);
      assert.deepStrictEqual(mapped.list_hotels.inputSchema.jsonSchema, tools[0].parameters);
    });

    it("should attach execute function when execute callback is provided", async () => {
      let executedName = "";
      let executedArgs: any = null;
      const executeFn = (name: string, args: unknown) => {
        executedName = name;
        executedArgs = args;
        return { success: true };
      };

      const tools: Tool[] = [
        {
          functionName: "add_item",
          description: "Add an item",
          parameters: {},
        },
      ];

      const mapped = mapJsonSchemaToAiTools(tools, executeFn);
      assert.strictEqual(typeof mapped.add_item.execute, "function");

      const res = await mapped.add_item.execute({ id: 123 });
      assert.strictEqual(executedName, "add_item");
      assert.deepStrictEqual(executedArgs, { id: 123 });
      assert.deepStrictEqual(res, { success: true });
    });
  });

  describe("mapRawBrowserToolsToConfig", () => {
    it("formats Puppeteer's CDP annotation keys like the same static tool", () => {
      for (const [wire, hint] of [
        ["readOnly", "readOnlyHint"],
        ["consequential", "consequentialHint"],
        ["untrustedContent", "untrustedContentHint"],
      ] as const) {
        const spec = { name: "sample", description: "A sample", inputSchema: { type: "object" } };
        const raw = Object.freeze({ [wire]: true });
        const [live] = mapRawBrowserToolsToConfig([
          { ...spec, annotations: raw } as unknown as WebMCPTool,
        ]);
        const [local] = mapToolSchemaEntriesToTools([{ ...spec, annotations: { [hint]: true } }]);
        assert.notStrictEqual(local.description, spec.description);
        assert.strictEqual(live.description, local.description);
        assert.deepStrictEqual(live.annotations, local.annotations);
        assert.deepStrictEqual(raw, { [wire]: true });
      }
    });

    it("preserves explicit false values, existing hints and unrelated fields", () => {
      const [live] = mapRawBrowserToolsToConfig([
        {
          name: "sample",
          description: "A sample",
          annotations: {
            readOnly: true,
            readOnlyHint: false,
            consequential: false,
            untrustedContent: false,
            autosubmit: true,
          },
        } as unknown as WebMCPTool,
      ]);
      assert.strictEqual(live.description, "A sample");
      assert.deepStrictEqual(live.annotations, {
        readOnlyHint: false,
        consequentialHint: false,
        untrustedContentHint: false,
        autosubmit: true,
      });
    });

    it("should map raw browser tools", () => {
      const rawTools = [
        {
          name: "search_gear",
          description: "Search for gear",
          inputSchema: { type: "object", properties: { item: { type: "string" } } },
        },
        {
          name: "get_cart",
          description: "Get current cart",
          inputSchema: { type: "object" },
        },
        {
          name: "add_to_cart",
          description: "Add to cart",
          inputSchema: undefined,
        },
      ] as WebMCPTool[];

      const result = mapRawBrowserToolsToConfig(rawTools);

      assert.deepStrictEqual(result, [
        {
          functionName: "search_gear",
          description: "Search for gear",
          parameters: { type: "object", properties: { item: { type: "string" } } },
          outputSchema: null,
        },
        {
          functionName: "get_cart",
          description: "Get current cart",
          parameters: { type: "object" },
          outputSchema: null,
        },
        {
          functionName: "add_to_cart",
          description: "Add to cart",
          parameters: {},
          outputSchema: null,
        },
      ]);
    });

    it("preserves outputSchema when the browser tool supplies it", () => {
      // Simulates Puppeteer 26.1.0+ (puppeteer#15579) while this package pins puppeteer-core ^25.16.0.
      const rawTools = [
        {
          name: "search_flights",
          description: "Search flights",
          inputSchema: { type: "object" },
          outputSchema: {
            type: "object",
            properties: { flight_id: { type: "string" } },
          },
        },
      ] as unknown as WebMCPTool[];
      const result = mapRawBrowserToolsToConfig(rawTools);
      assert.deepStrictEqual(result[0].outputSchema, {
        type: "object",
        properties: { flight_id: { type: "string" } },
      });
    });
  });

  describe("schema projection reporting", () => {
    it("surfaces stripped paths without mutating frozen input tools", () => {
      const bookTool: Tool = Object.freeze({
        functionName: "book",
        description: "Book",
        parameters: {
          type: "object",
          properties: {
            guests: { type: "string", oneOf: [{ const: "1" }] },
            seat: { anyOf: [{ type: "string" }] },
          },
        },
      });
      const plainTool: Tool = Object.freeze({
        functionName: "plain",
        description: "Plain",
        parameters: { type: "object", properties: { q: { type: "string" } } },
      });
      const tools: Tool[] = [bookTool, plainTool];

      // Pure mapper does not mutate or throw on frozen tools.
      mapJsonSchemaToAiTools(tools);
      assert.strictEqual(bookTool.schemaProjection, undefined);
      assert.strictEqual(plainTool.schemaProjection, undefined);

      const { toolsWithProjections, projections } = mapJsonSchemaToAiToolsWithDiagnostics(tools);
      assert.strictEqual(toolsWithProjections[1]!.schemaProjection, undefined);
      assert.deepStrictEqual(projections, collectSchemaProjectionsForTools(tools));

      const summaries = collectSchemaProjectionSummaries(toolsWithProjections);
      assert.strictEqual(summaries.length, 1);
      assert.strictEqual(summaries[0]!.functionName, "book");
      assert.ok(summaries[0]!.strippedOneOfPaths.some((p) => p.includes("guests")));
      assert.ok(summaries[0]!.strippedAnyOfPaths.some((p) => p.includes("seat")));

      assert.strictEqual(
        formatSchemaProjectionDetails(summaries[0]!),
        "stripped oneOf@properties.guests; anyOf@properties.seat",
      );
      const lines = formatSchemaProjectionReport(summaries);
      assert.strictEqual(lines.length, 1);
      assert.match(lines[0]!, /book: stripped/);
      assert.match(lines[0]!, /oneOf@/);
      assert.match(lines[0]!, /anyOf@/);
    });

    it("merges unique projections across dynamic browser steps and simulation turns", () => {
      const step1Tool: Tool = {
        functionName: "book",
        description: "Book",
        parameters: {},
        schemaProjection: {
          strippedOneOfPaths: ["properties.guests"],
          strippedAnyOfPaths: [],
        },
      };
      const step2Tool: Tool = {
        functionName: "book",
        description: "Book",
        parameters: {},
        schemaProjection: {
          strippedOneOfPaths: ["properties.guests", "properties.date"],
          strippedAnyOfPaths: ["properties.seat"],
        },
      };
      const simTool: Tool = {
        functionName: "alpha",
        description: "Alpha",
        parameters: {},
        schemaProjection: {
          strippedOneOfPaths: ["properties.choice"],
          strippedAnyOfPaths: [],
        },
      };
      const fromResults = collectSchemaProjectionsFromResults({
        results: [
          { trajectory: [{ availableTools: [step1Tool] }, { availableTools: [step2Tool] }] },
          { conversation: { turns: [{ steps: [{ availableTools: [simTool] }] }] } },
        ],
      });
      assert.deepStrictEqual(fromResults, [
        {
          functionName: "alpha",
          strippedOneOfPaths: ["properties.choice"],
          strippedAnyOfPaths: [],
        },
        {
          functionName: "book",
          strippedOneOfPaths: ["properties.guests", "properties.date"],
          strippedAnyOfPaths: ["properties.seat"],
        },
      ]);
    });

    it("includes top-level schemaProjections from local evals without trajectory tools", () => {
      const fromResults = collectSchemaProjectionsFromResults({
        results: [{ trajectory: [{ availableTools: [] }] }],
        schemaProjections: [
          {
            functionName: "read_palette",
            strippedOneOfPaths: ["properties.ink"],
            strippedAnyOfPaths: ["properties.label"],
          },
        ],
      });
      assert.strictEqual(fromResults.length, 1);
      assert.strictEqual(fromResults[0]!.functionName, "read_palette");
      assert.deepStrictEqual(fromResults[0]!.strippedOneOfPaths, ["properties.ink"]);
      assert.deepStrictEqual(fromResults[0]!.strippedAnyOfPaths, ["properties.label"]);
    });
  });
});
