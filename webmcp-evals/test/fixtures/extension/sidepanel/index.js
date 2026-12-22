/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// Deterministic, model-free agent exposed to webmcp-evals through the
// window.__AGENT_AUTOMATION__ bridge (see webmcp-evals/docs/extension-contract.md).
// It reads the active tab's WebMCP tools and calls one of them based on the prompt.

/** @type {Array<{ kind: "user" | "ai" | "error", text: string }>} */
const items = [];
let busy = false;

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function chooseTool(prompt, toolNames) {
  const lower = prompt.toLowerCase();
  for (const name of toolNames) {
    if (lower.includes(name.toLowerCase())) return name;
  }
  const ordinals = [
    [/\b(first|1|one)\b/, "openDoor1"],
    [/\b(second|2|two)\b/, "openDoor2"],
    [/\b(third|3|three)\b/, "openDoor3"],
  ];
  for (const [pattern, name] of ordinals) {
    if (pattern.test(lower) && toolNames.includes(name)) return name;
  }
  return toolNames[0] ?? null;
}

async function runPrompt(prompt) {
  items.push({ kind: "user", text: prompt });
  busy = true;
  try {
    const tab = await activeTab();
    if (!tab || tab.id === undefined) {
      throw new Error("No active tab to attach to.");
    }
    const list = await chrome.tabs.sendMessage(tab.id, { action: "LIST_TOOLS" });
    if (list && list.error) throw new Error(list.error);
    const toolNames = (list?.tools ?? []).map((tool) => tool.name);
    const name = chooseTool(prompt, toolNames);
    if (!name) {
      throw new Error("No WebMCP tools are available on the active page.");
    }
    // A tool that navigates (such as a declarative autosubmit form) can drop the
    // message port before replying; the invocation still reaches the page.
    const result = await chrome.tabs
      .sendMessage(tab.id, { action: "EXECUTE_TOOL", name, inputArgs: {} })
      .catch(() => undefined);
    if (result && result.error) throw new Error(result.error);
    items.push({ kind: "ai", text: `Called ${name}.` });
  } catch (error) {
    items.push({ kind: "error", text: error instanceof Error ? error.message : String(error) });
  } finally {
    busy = false;
  }
}

async function detectedToolCount() {
  const tab = await activeTab().catch(() => undefined);
  if (!tab || tab.id === undefined) return null;
  const list = await chrome.tabs
    .sendMessage(tab.id, { action: "LIST_TOOLS" })
    .catch(() => undefined);
  return Array.isArray(list?.tools) ? list.tools.length : null;
}

window.__AGENT_AUTOMATION__ = {
  async getSnapshot() {
    const tab = await activeTab().catch(() => undefined);
    return {
      consentVisible: false,
      settingsVisible: false,
      composerVisible: true,
      actionVariant: busy ? "stop" : null,
      attachedDomain: tab ? hostOf(tab.url) : null,
      detectedToolCount: await detectedToolCount(),
      items: items.slice(),
      confirmations: [],
    };
  },

  sendPrompt(prompt) {
    void runPrompt(prompt);
  },

  startNewChat() {
    items.length = 0;
    return true;
  },
};
