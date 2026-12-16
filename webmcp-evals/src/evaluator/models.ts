/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import type { OpenAIApi } from "../types/config.js";
import { makeSignaturePreservingFetch } from "./googleThoughtSignatures.js";

const VALID_OPENAI_APIS: ReadonlySet<OpenAIApi> = new Set(["chat-completions", "responses"]);

/**
 * Parses and validates an explicit OpenAI API transport value.
 */
export function parseOpenAIApi(value: string): OpenAIApi {
  const normalized = value.trim().toLowerCase() as OpenAIApi;
  if (!VALID_OPENAI_APIS.has(normalized)) {
    throw new Error(
      `Invalid OpenAI API transport "${value}". Expected one of: "chat-completions", "responses".`,
    );
  }
  return normalized;
}

/**
 * Resolves the OpenAI API transport from an explicit config/CLI option or
 * `WEBMCP_EVALS_OPENAI_API`, defaulting to `"chat-completions"` so
 * OpenAI-compatible gateways and proxies keep working out of the box.
 */
export function resolveOpenAIApi(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
): OpenAIApi {
  const raw = explicit ?? env.WEBMCP_EVALS_OPENAI_API;
  if (raw === undefined || raw.trim() === "") {
    return "chat-completions";
  }
  return parseOpenAIApi(raw);
}

/** Returns true when `model` is an `@ai-sdk/openai` Responses API model instance. */
export function isOpenAIResponsesModel(model: unknown): boolean {
  return (
    typeof model === "object" &&
    model !== null &&
    "provider" in model &&
    (model as { provider?: unknown }).provider === "openai.responses"
  );
}

/**
 * OpenAI Responses API provider options: disables server-side storage so runs
 * stay stateless. With `store: false`, `@ai-sdk/openai` automatically adds
 * `include: ["reasoning.encrypted_content"]` for reasoning models while
 * omitting it for non-reasoning models (such as `gpt-4.1` / `gpt-4o`), which
 * reject `reasoning.encrypted_content` on `/v1/responses`.
 *
 * Returns `undefined` for non-Responses models so non-OpenAI providers and
 * Chat Completions endpoints never receive OpenAI Responses-only options.
 */
export function getOpenAIResponsesProviderOptions(
  model: unknown,
): { openai: { store: false } } | undefined {
  if (!isOpenAIResponsesModel(model)) {
    return undefined;
  }
  return {
    openai: {
      store: false,
    },
  };
}

export function getModel(config: { model?: string; provider?: string; openaiApi?: OpenAIApi }) {
  const modelId = config.model || "google:gemini-3-flash-preview";

  if (config.provider === "openai" || modelId.startsWith("openai:")) {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) console.warn("Warning: OPENAI_API_KEY is missing for OpenAI provider.");
    // Default to the Chat Completions API rather than the Responses API. The
    // Responses API is OpenAI-specific; most "OpenAI-compatible" endpoints
    // (Ollama, vLLM, LiteLLM, corporate gateways, etc.) only implement chat
    // completions. Callers that need the Responses API (e.g. reasoning models
    // that require /v1/responses for function tools) can opt in via
    // `--openai-api responses` or `WEBMCP_EVALS_OPENAI_API=responses`.
    //
    // When the compat proxy fronts Vertex-backed Gemini over Chat Completions
    // (detected by the model id), inject a fetch wrapper that preserves
    // `thought_signature` fields across multi-turn tool-calling — without it,
    // Vertex 400s on turn 2. Auto-enable to keep single-line usage working;
    // force on/off via OPENAI_PRESERVE_GOOGLE_THOUGHT_SIGNATURES=1|0 if the
    // heuristic gets it wrong.
    const useResponses = resolveOpenAIApi(config.openaiApi) === "responses";
    const gemini = /(?:^|[:/])(google|gemini)/.test(modelId);
    const envFlag = process.env.OPENAI_PRESERVE_GOOGLE_THOUGHT_SIGNATURES;
    const preserveSignatures = envFlag === "1" || (envFlag !== "0" && gemini);
    const modelName = modelId.replace(/^openai:/, "");

    const provider = createOpenAI({
      apiKey,
      baseURL: process.env.OPENAI_BASE_URL,
      ...(!useResponses && preserveSignatures ? { fetch: makeSignaturePreservingFetch() } : {}),
    });
    return useResponses ? provider.responses(modelName) : provider.chat(modelName);
  }

  if (config.provider === "anthropic" || modelId.startsWith("anthropic:")) {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) console.warn("Warning: ANTHROPIC_API_KEY is missing for Anthropic provider.");
    return createAnthropic({ apiKey, baseURL: process.env.ANTHROPIC_BASE_URL })(
      modelId.replace("anthropic:", ""),
    );
  }

  if (config.provider === "ollama" || modelId.startsWith("ollama:")) {
    const ollama = createOpenAI({
      baseURL: process.env.OLLAMA_HOST || "http://127.0.0.1:11434/v1",
      apiKey: "ollama", // Required by standard but ignored by Ollama locally
    });
    // Ollama's OpenAI compatibility surface implements /v1/chat/completions,
    // not /v1/responses.
    return ollama.chat(modelId.replace("ollama:", ""));
  }

  // Default to Google
  const apiKey =
    process.env.GOOGLE_AI || process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  if (!apiKey) console.warn("Warning: Missing Google/Gemini API key");
  const google = createGoogleGenerativeAI({
    apiKey,
    baseURL: process.env.GOOGLE_GENERATIVE_AI_BASE_URL,
  });
  return google(modelId.replace("google:", ""));
}
