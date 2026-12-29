/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import vm from "node:vm";

const FIXTURE_SOURCE = readFileSync(
  new URL("../../test/fixtures/extension/sidepanel/index.js", import.meta.url),
  "utf8",
);

class FakeEvent {
  readonly type: string;
  defaultPrevented = false;

  constructor(type: string) {
    this.type = type;
  }

  preventDefault(): void {
    this.defaultPrevented = true;
  }
}

class FakeElement {
  textContent = "";
  className = "";
  readonly children: FakeElement[] = [];
  #listeners = new Map<string, Array<(event: FakeEvent) => void>>();

  addEventListener(type: string, listener: (event: FakeEvent) => void): void {
    const listeners = this.#listeners.get(type) ?? [];
    listeners.push(listener);
    this.#listeners.set(type, listeners);
  }

  dispatchEvent(event: FakeEvent): boolean {
    for (const listener of this.#listeners.get(event.type) ?? []) {
      listener(event);
    }
    return !event.defaultPrevented;
  }

  append(...children: FakeElement[]): void {
    this.children.push(...children);
  }

  replaceChildren(...children: FakeElement[]): void {
    this.children.length = 0;
    this.children.push(...children);
  }
}

class FakeDivElement extends FakeElement {}

class FakeTextAreaElement extends FakeElement {
  value = "";
  disabled = false;
}

class FakeButtonElement extends FakeElement {
  disabled = false;
  type: "button" | "submit" = "button";
  form: FakeFormElement | null = null;

  click(): void {
    if (this.disabled) return;
    if (this.type === "submit" && this.form) {
      this.form.requestSubmit();
      return;
    }
    this.dispatchEvent(new FakeEvent("click"));
  }
}

class FakeFormElement extends FakeElement {
  requestSubmitCalls = 0;

  requestSubmit(): void {
    this.requestSubmitCalls++;
    this.dispatchEvent(new FakeEvent("submit"));
  }
}

class FakeDocument {
  readonly #elements: Map<string, FakeElement>;

  constructor(elements: Map<string, FakeElement>) {
    this.#elements = elements;
  }

  querySelector(selector: string): FakeElement | null {
    return this.#elements.get(selector) ?? null;
  }

  createElement(): FakeDivElement {
    return new FakeDivElement();
  }
}

interface LoadedFixture {
  readonly promptForm: FakeFormElement;
  readonly promptInput: FakeTextAreaElement;
  readonly sendPromptButton: FakeButtonElement;
  readonly messages: FakeDivElement;
  readonly sentMessages: Array<Record<string, unknown>>;
  readonly automation: {
    getSnapshot(): Promise<{
      items: Array<{ kind: "user" | "ai" | "error"; text: string }>;
    }>;
    sendPrompt(prompt: string): void;
  };
}

function flushTasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function settleFixture(): Promise<void> {
  await flushTasks();
  await flushTasks();
}

function plainJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function loadFixture(): LoadedFixture {
  const promptForm = new FakeFormElement();
  const promptInput = new FakeTextAreaElement();
  const sendPromptButton = new FakeButtonElement();
  sendPromptButton.type = "submit";
  sendPromptButton.form = promptForm;
  const clearChat = new FakeButtonElement();
  clearChat.type = "button";
  const attachedDomain = new FakeDivElement();
  const toolCount = new FakeDivElement();
  const status = new FakeDivElement();
  const lastAction = new FakeDivElement();
  const messages = new FakeDivElement();

  const elements = new Map<string, FakeElement>([
    ["#attached-domain", attachedDomain],
    ["#tool-count", toolCount],
    ["#agent-status", status],
    ["#last-action", lastAction],
    ["#prompt-form", promptForm],
    ["#prompt-input", promptInput],
    ["#send-prompt", sendPromptButton],
    ["#clear-chat", clearChat],
    ["#messages", messages],
  ]);

  const sentMessages: Array<Record<string, unknown>> = [];
  const context = {
    URL,
    document: new FakeDocument(elements),
    chrome: {
      tabs: {
        query: async () => [{ id: 7, url: "https://example.com/demo" }],
        sendMessage: async (_tabId: number, payload: Record<string, unknown>) => {
          sentMessages.push(payload);
          if (payload.action === "LIST_TOOLS") {
            return {
              tools: [{ name: "add_topping" }],
            };
          }
          return {};
        },
      },
    },
    window: {} as Record<string, unknown>,
    setInterval: () => 1,
    clearInterval: () => undefined,
    HTMLTextAreaElement: FakeTextAreaElement,
    HTMLButtonElement: FakeButtonElement,
    HTMLFormElement: FakeFormElement,
  };
  context.window = context.window;
  vm.runInNewContext(FIXTURE_SOURCE, context);

  return {
    promptForm,
    promptInput,
    sendPromptButton,
    messages,
    sentMessages,
    automation: context.window.__AGENT_AUTOMATION__ as LoadedFixture["automation"],
  };
}

describe("sidepanel fixture UI", () => {
  it("submits a typed prompt through the visible send button", async () => {
    const fixture = loadFixture();
    fixture.promptInput.value = "Add basil";

    fixture.sendPromptButton.click();
    await settleFixture();

    const snapshot = await fixture.automation.getSnapshot();
    assert.deepStrictEqual(plainJson(snapshot.items), [
      { kind: "user", text: "Add basil" },
      { kind: "ai", text: "Called add_topping." },
    ]);
    assert.strictEqual(fixture.promptInput.value, "");
    const executeMessages = fixture.sentMessages.filter(
      (message) => message.action === "EXECUTE_TOOL",
    );
    assert.ok(fixture.sentMessages.some((message) => message.action === "LIST_TOOLS"));
    assert.strictEqual(executeMessages.length, 1);
    assert.deepStrictEqual(plainJson(executeMessages[0]), {
      action: "EXECUTE_TOOL",
      name: "add_topping",
      inputArgs: { topping: "🌿" },
    });
    assert.strictEqual(fixture.messages.children.length, 2);
  });

  it("routes automation prompts through the same visible form submission path", async () => {
    const fixture = loadFixture();

    fixture.automation.sendPrompt("Add basil");
    await settleFixture();

    const snapshot = await fixture.automation.getSnapshot();
    assert.strictEqual(fixture.promptForm.requestSubmitCalls, 1);
    assert.deepStrictEqual(plainJson(snapshot.items), [
      { kind: "user", text: "Add basil" },
      { kind: "ai", text: "Called add_topping." },
    ]);
  });
});
