/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, it } from "node:test";
import { generateText } from "ai";
import { getModel, resolveOllamaBaseURL } from "../evaluator/models.js";

const ollamaChatPayload = {
  id: "chatcmpl-ollama-test",
  object: "chat.completion",
  created: 1750000000,
  model: "qwen2.5:14b",
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "hello from ollama" },
      finish_reason: "stop",
    },
  ],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
};

describe("resolveOllamaBaseURL", () => {
  it("defaults to http://127.0.0.1:11434/v1 when unset or blank", () => {
    assert.strictEqual(resolveOllamaBaseURL(undefined), "http://127.0.0.1:11434/v1");
    assert.strictEqual(resolveOllamaBaseURL(""), "http://127.0.0.1:11434/v1");
    assert.strictEqual(resolveOllamaBaseURL("   "), "http://127.0.0.1:11434/v1");
  });

  it("appends /v1 when absent and strips trailing slashes", () => {
    assert.strictEqual(resolveOllamaBaseURL("http://localhost:11434"), "http://localhost:11434/v1");
    assert.strictEqual(
      resolveOllamaBaseURL("http://localhost:11434/"),
      "http://localhost:11434/v1",
    );
    assert.strictEqual(
      resolveOllamaBaseURL("https://proxy.example.com/ollama"),
      "https://proxy.example.com/ollama/v1",
    );
    assert.strictEqual(
      resolveOllamaBaseURL("https://proxy.example.com/ollama/"),
      "https://proxy.example.com/ollama/v1",
    );
  });

  it("preserves /v1 without duplicating it", () => {
    assert.strictEqual(
      resolveOllamaBaseURL("http://127.0.0.1:11434/v1"),
      "http://127.0.0.1:11434/v1",
    );
    assert.strictEqual(
      resolveOllamaBaseURL("http://127.0.0.1:11434/v1/"),
      "http://127.0.0.1:11434/v1",
    );
    assert.strictEqual(
      resolveOllamaBaseURL("https://proxy.example.com/ollama/v1/"),
      "https://proxy.example.com/ollama/v1",
    );
  });

  it("does not treat a path merely ending in 'v1' without a slash as /v1", () => {
    assert.strictEqual(
      resolveOllamaBaseURL("http://localhost:11434/myv1"),
      "http://localhost:11434/myv1/v1",
    );
  });

  it("handles scheme-less ollama CLI host formats", () => {
    assert.strictEqual(resolveOllamaBaseURL("localhost:11434"), "http://localhost:11434/v1");
    assert.strictEqual(resolveOllamaBaseURL("127.0.0.1:11434/v1"), "http://127.0.0.1:11434/v1");
    assert.strictEqual(resolveOllamaBaseURL("[::1]:11434"), "http://[::1]:11434/v1");
    assert.strictEqual(resolveOllamaBaseURL(":11434"), "http://127.0.0.1:11434/v1");
  });
});

describe("getModel Ollama OLLAMA_HOST integration", () => {
  let server: Server;
  let port: number;
  let paths: string[];
  let savedOllamaHost: string | undefined;

  beforeEach(async () => {
    savedOllamaHost = process.env.OLLAMA_HOST;
    paths = [];
    server = createServer((req, res) => {
      paths.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(ollamaChatPayload));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected TCP server address");
    }
    port = addr.port;
  });

  afterEach(async () => {
    if (savedOllamaHost === undefined) {
      delete process.env.OLLAMA_HOST;
    } else {
      process.env.OLLAMA_HOST = savedOllamaHost;
    }
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("hits /v1/chat/completions when OLLAMA_HOST omits /v1", async () => {
    process.env.OLLAMA_HOST = `http://127.0.0.1:${port}`;
    const model = getModel({ model: "ollama:qwen2.5:14b" });
    const result = await generateText({ model, prompt: "Hi" });
    assert.strictEqual(result.text, "hello from ollama");
    assert.deepStrictEqual(paths, ["/v1/chat/completions"]);
  });

  it("hits /v1/chat/completions when OLLAMA_HOST already includes /v1", async () => {
    process.env.OLLAMA_HOST = `http://127.0.0.1:${port}/v1/`;
    const model = getModel({ model: "ollama:qwen2.5:14b" });
    const result = await generateText({ model, prompt: "Hi" });
    assert.strictEqual(result.text, "hello from ollama");
    assert.deepStrictEqual(paths, ["/v1/chat/completions"]);
  });
});
