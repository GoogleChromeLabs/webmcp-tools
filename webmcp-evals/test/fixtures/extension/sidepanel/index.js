/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// Deterministic, model-free agent exposed to webmcp-evals through the
// window.__AGENT_AUTOMATION__ bridge (see webmcp-evals/docs/extension-contract.md).
// It reads the active tab's WebMCP tools and calls one or more of them from a
// small rule set, so the fixture can exercise declarative and imperative demos.

/** @type {Array<{ kind: "user" | "ai" | "error", text: string }>} */
const items = [];
let busy = false;
const elements = {
  attachedDomain: document.querySelector("#attached-domain"),
  toolCount: document.querySelector("#tool-count"),
  status: document.querySelector("#agent-status"),
  lastAction: document.querySelector("#last-action"),
  promptForm: document.querySelector("#prompt-form"),
  promptInput: document.querySelector("#prompt-input"),
  sendPrompt: document.querySelector("#send-prompt"),
  clearChat: document.querySelector("#clear-chat"),
  messages: document.querySelector("#messages"),
};

const NUMBER_WORDS = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

const TOPPING_ALIASES = [
  { pattern: /\bpepperoni\b/, emoji: "🍕" },
  { pattern: /\b(?:mushroom|mushrooms)\b/, emoji: "🍄" },
  { pattern: /\bbasil\b/, emoji: "🌿" },
  { pattern: /\bpineapple\b/, emoji: "🍍" },
  { pattern: /\b(?:bell pepper|bell peppers|pepper|peppers)\b/, emoji: "🫑" },
  { pattern: /\bbacon\b/, emoji: "🥓" },
  { pattern: /\b(?:onion|onions)\b/, emoji: "🧅" },
  { pattern: /\b(?:olive|olives)\b/, emoji: "🫒" },
  { pattern: /\bcorn\b/, emoji: "🌽" },
  { pattern: /\b(?:hot pepper|hot peppers|chili|chilli)\b/, emoji: "🌶️" },
];

const PIZZA_SIZES = ["Extra Large", "Large", "Medium", "Small"];
const PIZZA_STYLES = ["Classic", "Bianca", "BBQ", "Pesto", "Wales"];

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

function numberFromPrompt(prompt) {
  const explicit = prompt.match(/\b(\d+)\b/);
  if (explicit) return Number(explicit[1]);
  for (const [word, value] of Object.entries(NUMBER_WORDS)) {
    if (new RegExp(`\\b${word}\\b`).test(prompt)) return value;
  }
  return null;
}

function sizeFromPrompt(prompt) {
  for (const size of PIZZA_SIZES) {
    if (prompt.includes(size.toLowerCase())) return size;
  }
  return null;
}

function styleFromPrompt(prompt) {
  for (const style of PIZZA_STYLES) {
    if (prompt.includes(style.toLowerCase())) return style;
  }
  return null;
}

function toppingFromPrompt(prompt) {
  for (const candidate of TOPPING_ALIASES) {
    if (candidate.pattern.test(prompt)) return candidate.emoji;
  }
  return null;
}

function inferPizzaCalls(prompt, toolNames) {
  const calls = [];

  if (toolNames.includes("set_pizza_size")) {
    const peopleMatch = prompt.match(
      /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:people|persons|guests)\b/,
    );
    if (peopleMatch) {
      const persons = numberFromPrompt(peopleMatch[1]);
      if (persons)
        calls.push({ name: "set_pizza_size", inputArgs: { number_of_persons: persons } });
    } else {
      const size = sizeFromPrompt(prompt);
      if (size) calls.push({ name: "set_pizza_size", inputArgs: { size } });
    }
  }

  if (toolNames.includes("set_pizza_style")) {
    const style = styleFromPrompt(prompt);
    if (style) calls.push({ name: "set_pizza_style", inputArgs: { style } });
  }

  if (toolNames.includes("toggle_layer")) {
    const layer = prompt.includes("sauce")
      ? "sauce-layer"
      : prompt.includes("cheese")
        ? "cheese-layer"
        : null;
    if (layer) {
      const action = prompt.includes("remove") || prompt.includes("without") ? "remove" : "add";
      calls.push({ name: "toggle_layer", inputArgs: { layer, action } });
    }
  }

  const topping = toppingFromPrompt(prompt);
  if (topping && toolNames.includes("remove_topping") && prompt.includes("remove")) {
    calls.push({
      name: "remove_topping",
      inputArgs: { topping, ...(prompt.includes("all") ? { all: true } : {}) },
    });
  } else if (topping && toolNames.includes("add_topping")) {
    const count = numberFromPrompt(prompt);
    const size = sizeFromPrompt(prompt);
    calls.push({
      name: "add_topping",
      inputArgs: {
        topping,
        ...(size ? { size } : {}),
        ...(count ? { count } : {}),
      },
    });
  }

  if (toolNames.includes("manage_pizza")) {
    if (prompt.includes("start over") || prompt.includes("reset")) {
      calls.push({ name: "manage_pizza", inputArgs: { action: "reset" } });
    } else if (prompt.includes("remove last")) {
      calls.push({ name: "manage_pizza", inputArgs: { action: "remove_last" } });
    }
  }

  if (toolNames.includes("share_pizza") && (prompt.includes("share") || prompt.includes("link"))) {
    calls.push({ name: "share_pizza", inputArgs: {} });
  }

  return calls;
}

function planToolCalls(prompt, toolNames) {
  const lower = prompt.toLowerCase();
  const pizzaCalls = inferPizzaCalls(lower, toolNames);
  if (pizzaCalls.length > 0) return pizzaCalls;

  const chosen = chooseTool(prompt, toolNames);
  return chosen ? [{ name: chosen, inputArgs: {} }] : [];
}

function renderItems() {
  if (!elements.messages) return;
  elements.messages.replaceChildren();
  if (items.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "No prompts yet.";
    elements.messages.append(empty);
    return;
  }

  for (const item of items) {
    const row = document.createElement("div");
    row.className = `message message-${item.kind}`;
    row.textContent = item.text;
    elements.messages.append(row);
  }
}

async function renderPanel() {
  const tab = await activeTab().catch(() => undefined);
  const toolCount = await detectedToolCount();
  if (elements.attachedDomain) {
    elements.attachedDomain.textContent = tab?.url
      ? (hostOf(tab.url) ?? "Unknown")
      : "No active tab";
  }
  if (elements.toolCount) {
    elements.toolCount.textContent =
      toolCount === null ? "Checking..." : `${toolCount} tool${toolCount === 1 ? "" : "s"}`;
  }
  if (elements.status) {
    const hasError = items.at(-1)?.kind === "error";
    elements.status.textContent = hasError ? "Error" : busy ? "Busy" : "Idle";
    elements.status.className = `stat-value ${
      hasError ? "status-error" : busy ? "status-busy" : "status-idle"
    }`;
  }
  if (elements.lastAction) {
    const lastItem = items.at(-1);
    elements.lastAction.textContent =
      lastItem?.kind === "user"
        ? "Prompt received"
        : lastItem?.kind === "ai"
          ? "Tool call completed"
          : lastItem?.kind === "error"
            ? "Prompt failed"
            : "Waiting for input";
  }
  if (elements.sendPrompt instanceof HTMLButtonElement) {
    elements.sendPrompt.disabled = busy;
  }
  if (elements.promptInput instanceof HTMLTextAreaElement) {
    elements.promptInput.disabled = busy;
  }
  renderItems();
}

async function runPrompt(prompt) {
  items.push({ kind: "user", text: prompt });
  busy = true;
  await renderPanel();
  try {
    const tab = await activeTab();
    if (!tab || tab.id === undefined) {
      throw new Error("No active tab to attach to.");
    }
    const list = await chrome.tabs.sendMessage(tab.id, { action: "LIST_TOOLS" });
    if (list && list.error) throw new Error(list.error);
    const toolNames = (list?.tools ?? []).map((tool) => tool.name);
    const calls = planToolCalls(prompt, toolNames);
    if (calls.length === 0) {
      throw new Error("No WebMCP tools are available on the active page.");
    }
    for (const call of calls) {
      // A tool that navigates (such as a declarative autosubmit form) can drop the
      // message port before replying; the invocation still reaches the page.
      const result = await chrome.tabs
        .sendMessage(tab.id, { action: "EXECUTE_TOOL", name: call.name, inputArgs: call.inputArgs })
        .catch(() => undefined);
      if (result && result.error) throw new Error(result.error);
    }
    items.push({ kind: "ai", text: `Called ${calls.map((call) => call.name).join(", ")}.` });
  } catch (error) {
    items.push({ kind: "error", text: error instanceof Error ? error.message : String(error) });
  } finally {
    busy = false;
    await renderPanel();
  }
}

function queuePrompt(prompt) {
  if (
    !(elements.promptInput instanceof HTMLTextAreaElement) ||
    !(elements.promptForm instanceof HTMLFormElement)
  ) {
    return;
  }
  elements.promptInput.value = prompt;
  elements.promptForm.requestSubmit();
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
    queuePrompt(prompt);
  },

  startNewChat() {
    items.length = 0;
    void renderPanel();
    return true;
  },
};

if (elements.promptForm instanceof HTMLFormElement) {
  elements.promptForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const prompt =
      elements.promptInput instanceof HTMLTextAreaElement ? elements.promptInput.value.trim() : "";
    if (!prompt || busy) return;
    if (elements.promptInput instanceof HTMLTextAreaElement) {
      elements.promptInput.value = "";
    }
    void runPrompt(prompt);
  });
}

if (elements.clearChat instanceof HTMLButtonElement) {
  elements.clearChat.addEventListener("click", () => {
    items.length = 0;
    void renderPanel();
  });
}

if (elements.promptInput instanceof HTMLTextAreaElement) {
  elements.promptInput.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      queuePrompt(elements.promptInput.value);
    }
  });
}

void renderPanel();
setInterval(() => {
  void renderPanel();
}, 1000);
