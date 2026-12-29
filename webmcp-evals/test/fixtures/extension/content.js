/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// WebMCP lives on the web page, not on chrome-extension:// pages, so the side
// panel reaches the active tab's document.modelContext through this content
// script (LIST_TOOLS / EXECUTE_TOOL), mirroring GoogleChromeLabs/webmcp-extension.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== "object") return undefined;

  if (message.action === "LIST_TOOLS") {
    listTools().then(
      (tools) => sendResponse({ tools }),
      (error) => sendResponse({ error: toMessage(error) }),
    );
    return true;
  }

  if (message.action === "EXECUTE_TOOL" && typeof message.name === "string") {
    executeTool(message.name, message.inputArgs ?? {}).then(
      (result) => sendResponse({ result }),
      (error) => sendResponse({ error: toMessage(error) }),
    );
    return true;
  }

  return undefined;
});

function toMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function modelContextOrNull() {
  return document.modelContext ?? null;
}

async function listTools() {
  const modelContext = modelContextOrNull();
  if (!modelContext) return [];
  const tools = await modelContext.getTools();
  return tools.map((tool) => ({ name: tool.name, description: tool.description }));
}

async function executeTool(name, inputArgs) {
  const modelContext = modelContextOrNull();
  if (!modelContext) {
    throw new Error("document.modelContext is not available on this page.");
  }
  const tools = await modelContext.getTools();
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) {
    throw new Error(`Tool "${name}" is not available on this page.`);
  }
  return await modelContext.executeTool(tool, inputArgs);
}
