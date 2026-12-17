/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { EventEmitter } from "node:events";
import { describe, it, mock } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "puppeteer-core";
import { normalizeWebMcpResult, PageToolCallRecorder } from "../extension/pageTelemetry.js";

class FakeWebMcpPage extends EventEmitter {
  readonly webmcpEmitter = new EventEmitter();
  rawTools: any[] = [
    {
      name: "addToCart",
      description: "Adds an item to the cart",
      inputSchema: { type: "object", properties: { itemId: { type: "string" } } },
    },
    {
      name: "checkoutForm",
      description: "Declarative checkout form",
      inputSchema: { type: "object", properties: { email: { type: "string" } } },
    },
  ];

  readonly webmcp = {
    tools: () => this.rawTools,
    on: (event: "toolinvoked" | "toolresponded", listener: (...args: any[]) => void) =>
      this.webmcpEmitter.on(event, listener),
    off: (event: "toolinvoked" | "toolresponded", listener: (...args: any[]) => void) =>
      this.webmcpEmitter.off(event, listener),
  };

  invoke(
    id: string,
    name: string,
    input: Record<string, unknown>,
    formElement?: Promise<{ dispose(): Promise<void> } | undefined>,
    annotations?: { autosubmit?: boolean },
  ) {
    this.webmcpEmitter.emit("toolinvoked", {
      id,
      tool: { name, formElement, annotations },
      input,
    });
  }

  respond(
    id: string,
    status: "Completed" | "Error" | "Canceled",
    output?: unknown,
    errorText?: string,
  ) {
    this.webmcpEmitter.emit("toolresponded", { id, status, output, errorText });
  }

  emitConsoleError(text: string, url = "http://localhost:5173/app.js", lineNumber = 42) {
    this.emit("console", {
      type: () => "error",
      text: () => text,
      location: () => ({ url, lineNumber, columnNumber: 8 }),
    });
  }

  emitConsoleLog(text: string) {
    this.emit("console", {
      type: () => "log",
      text: () => text,
      location: () => ({}),
    });
  }
}

describe("normalizeWebMcpResult", () => {
  it("unwraps JSON strings, MCP content envelopes, and error payloads consistently", () => {
    assert.deepStrictEqual(
      normalizeWebMcpResult("search", {
        status: "Completed",
        output: JSON.stringify({ count: 2 }),
      }),
      { count: 2 },
    );

    assert.strictEqual(
      normalizeWebMcpResult("search", {
        status: "Completed",
        output: JSON.stringify({ content: [{ type: "text", text: "Added!" }] }),
      }),
      "Added!",
    );

    assert.deepStrictEqual(
      normalizeWebMcpResult("search", {
        status: "Completed",
        output: { content: [{ type: "text", text: "Invalid SKU" }], isError: true },
      }),
      { error: "Invalid SKU" },
    );

    assert.deepStrictEqual(
      normalizeWebMcpResult("search", {
        status: "Error",
        errorText: "Tool threw TypeError",
      }),
      { error: "Tool threw TypeError" },
    );

    assert.deepStrictEqual(
      normalizeWebMcpResult("search", {
        status: "Canceled",
      }),
      { error: 'Tool "search" invocation was canceled before it completed' },
    );

    assert.deepStrictEqual(
      normalizeWebMcpResult("search", {
        status: "Canceled",
        errorText: "Navigation interrupted tool",
      }),
      {
        error:
          'Tool "search" invocation was canceled before it completed: Navigation interrupted tool',
      },
    );

    assert.strictEqual(normalizeWebMcpResult("ping", { status: "Completed" }), "Success");
  });
});

describe("PageToolCallRecorder", () => {
  it("records completed tool calls and pending form tools, and does not blame later console errors on a finished turn", async () => {
    const page = new FakeWebMcpPage();
    const recorder = PageToolCallRecorder.attach(page as unknown as Page);

    // Turn 1: one completed imperative tool call
    recorder.markTurnStart();
    page.invoke("call-1", "addToCart", { itemId: "sku-99" });
    // Before the formElement microtask settles, an unanswered imperative call is
    // labelled as a pending call rather than a pending form submission.
    assert.strictEqual(
      recorder.snapshotTurn("").toolCalls[0]?.result,
      "pending (no response before the turn ended)",
    );
    page.respond("call-1", "Completed", JSON.stringify({ cartCount: 1 }));

    const turn1 = recorder.flushTurn("Added sku-99 to your cart.");
    assert.deepStrictEqual(turn1.toolCalls, [
      {
        functionName: "addToCart",
        args: { itemId: "sku-99" },
        result: { cartCount: 1 },
      },
    ]);
    assert.strictEqual(turn1.steps.length, 2);
    assert.strictEqual(turn1.steps[0]?.availableTools?.length, 2);
    assert.strictEqual(turn1.steps[1]?.text, "Added sku-99 to your cart.");

    // Turn 2: declarative form filled without autosubmit (remains pending)
    recorder.markTurnStart();
    page.invoke(
      "call-2",
      "checkoutForm",
      { email: "alex@example.com" },
      Promise.resolve({ dispose: async () => {} }),
    );
    await Promise.resolve();

    const turn2 = recorder.flushTurn("I filled in your email; please submit the form.");
    assert.deepStrictEqual(turn2.toolCalls, [
      {
        functionName: "checkoutForm",
        args: { email: "alex@example.com" },
        result: "pending form submission",
      },
    ]);

    // A console.error after Turn 2 was flushed is not blamed on Turn 2's pending form.
    page.emitConsoleError("background analytics error between turns");
    assert.strictEqual(recorder.getBrowserConsoleErrors().length, 0);

    recorder.dispose();
  });

  it("labels unanswered calls by tool kind and ignores responses to calls it never saw", async () => {
    const page = new FakeWebMcpPage();
    const recorder = PageToolCallRecorder.attach(page as unknown as Page);
    let formHandleDisposed = false;

    recorder.markTurnStart();
    page.invoke(
      "form-1",
      "checkoutForm",
      { email: "alex@example.com" },
      Promise.resolve({
        dispose: async () => {
          formHandleDisposed = true;
        },
      }),
    );
    page.invoke("call-1", "addToCart", { itemId: "sku-1" }, Promise.resolve(undefined));
    // A late response to a harness setup call made before the recorder attached.
    page.respond("setup-1", "Completed", JSON.stringify({ ok: true }));
    await new Promise((resolve) => setImmediate(resolve));

    const turn = recorder.flushTurn("");
    assert.deepStrictEqual(
      turn.toolCalls.map((call) => [call.functionName, call.result]),
      [
        ["checkoutForm", "pending form submission"],
        ["addToCart", "pending (no response before the turn ended)"],
      ],
    );
    assert.ok(formHandleDisposed, "the form element handle is released");

    recorder.dispose();
  });

  it("reports every call it saw as an attempt, with the outcome rules of the built-in agent", async () => {
    const page = new FakeWebMcpPage();
    const recorder = PageToolCallRecorder.attach(page as unknown as Page);

    recorder.markTurnStart();
    page.invoke("call-1", "addToCart", { itemId: "sku-1" });
    page.respond("call-1", "Completed", JSON.stringify({ cartCount: 1 }));
    page.invoke("call-2", "addToCart", { itemId: "sku-2" });
    page.respond("call-2", "Completed", { success: false, message: "Out of stock" });
    page.invoke("call-3", "addToCart", { itemId: "sku-3" });
    page.respond("call-3", "Error", undefined, "boom");
    page.invoke(
      "form-1",
      "checkoutForm",
      { email: "alex@example.com" },
      Promise.resolve({ dispose: async () => {} }),
    );
    page.invoke("call-4", "addToCart", { itemId: "sku-4" }, Promise.resolve(undefined));
    // A late response to a harness setup call made before the recorder attached.
    page.respond("setup-1", "Completed", JSON.stringify({ ok: true }));
    await new Promise((resolve) => setImmediate(resolve));
    recorder.flushTurn("");

    const attempts = recorder.getToolAttemptMetrics();
    assert.deepStrictEqual(
      attempts.map(({ durationMs: _durationMs, arguments: _arguments, ...rest }) => rest),
      [
        { invocationId: "call-1", functionName: "addToCart", outcome: "completed" },
        {
          invocationId: "call-2",
          functionName: "addToCart",
          outcome: "completed",
          reportedFailure: "tool reported failure: Out of stock",
        },
        { invocationId: "call-3", functionName: "addToCart", outcome: "error", error: "boom" },
        // Waiting for a person is how a declarative form works.
        {
          invocationId: "form-1",
          functionName: "checkoutForm",
          outcome: "pending",
          pendingReason: "form-submission",
        },
        // Any other call without a response may be a tool that hangs.
        {
          invocationId: "call-4",
          functionName: "addToCart",
          outcome: "pending",
          pendingReason: "no-response",
        },
      ],
    );
    assert.deepStrictEqual(attempts[0]!.arguments, { itemId: "sku-1" });
    // Only an answered call has a duration.
    assert.deepStrictEqual(
      attempts.map((attempt) => typeof attempt.durationMs),
      ["number", "number", "number", "undefined", "undefined"],
    );

    // A response that arrives after the turn was flushed still settles its call.
    page.respond("call-4", "Completed", JSON.stringify({ cartCount: 2 }));
    const settled = recorder.getToolAttemptMetrics()[4]!;
    assert.strictEqual(settled.outcome, "completed");
    assert.strictEqual(typeof settled.durationMs, "number");
    assert.ok(!("pendingReason" in settled));

    recorder.dispose();
  });

  it("measures an attempt from the page's toolinvoked event to its toolresponded event", async () => {
    const page = new FakeWebMcpPage();
    const recorder = PageToolCallRecorder.attach(page as unknown as Page);

    page.invoke("call-1", "addToCart", { itemId: "sku-1" });
    await sleep(40);
    page.respond("call-1", "Completed", JSON.stringify({ cartCount: 1 }));

    const durationMs = recorder.getToolAttemptMetrics()[0]?.durationMs;
    // Timers may fire a little early, so the bound is below the tool's 40 ms.
    assert.ok(
      typeof durationMs === "number" && durationMs >= 30,
      `expected at least the tool's 40 ms, got ${durationMs} ms`,
    );

    recorder.dispose();
  });

  it("treats an unanswered autosubmit form as a call without a response, like the built-in agent", async () => {
    const page = new FakeWebMcpPage();
    const recorder = PageToolCallRecorder.attach(page as unknown as Page);
    const formHandle = () => Promise.resolve({ dispose: async () => {} });

    recorder.markTurnStart();
    // Fills in its form and waits for a person to submit it.
    page.invoke("manual-1", "checkoutForm", { email: "alex@example.com" }, formHandle());
    // Submits by itself, so nobody is expected to act: without an answer it may hang.
    page.invoke("auto-1", "checkoutForm", { email: "alex@example.com" }, formHandle(), {
      autosubmit: true,
    });
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepStrictEqual(
      recorder
        .getToolAttemptMetrics()
        .map((attempt) => [attempt.invocationId, attempt.pendingReason]),
      [
        ["manual-1", "form-submission"],
        ["auto-1", "no-response"],
      ],
    );
    // The trajectory labels the two calls the same way.
    assert.deepStrictEqual(
      recorder.flushTurn("").toolCalls.map((call) => call.result),
      ["pending form submission", "pending (no response before the turn ended)"],
    );

    recorder.dispose();
  });

  it("correlates console.error and pageerror events only while a WebMCP tool call is active", () => {
    const page = new FakeWebMcpPage();
    const recorder = PageToolCallRecorder.attach(page as unknown as Page);

    // Unrelated error outside any tool call is ignored
    page.emitConsoleError("unrelated startup warning");
    assert.strictEqual(recorder.getBrowserConsoleErrors().length, 0);

    // Start a tool call and emit console.log (ignored), console.error (captured), and pageerror (captured)
    page.invoke("call-err", "addToCart", { itemId: "bad-id" });
    page.emitConsoleLog("normal debug output");
    page.emitConsoleError("Failed to read inventory");
    page.emit("pageerror", new Error("Cannot read properties of undefined"));
    page.respond("call-err", "Error", undefined, "Inventory lookup failed");

    const errors = recorder.getBrowserConsoleErrors();
    assert.strictEqual(errors.length, 2);
    assert.deepStrictEqual(errors[0], {
      kind: "console",
      message: "Failed to read inventory",
      url: "http://localhost:5173/app.js",
      lineNumber: 42,
      columnNumber: 8,
      toolCalls: [{ functionName: "addToCart", args: { itemId: "bad-id" } }],
    });
    assert.deepStrictEqual(errors[1], {
      kind: "pageerror",
      message: "Cannot read properties of undefined",
      toolCalls: [{ functionName: "addToCart", args: { itemId: "bad-id" } }],
    });

    assert.strictEqual(recorder.flushTurn("").toolCalls.length, 1);
    recorder.dispose();
    // After dispose, further events are ignored
    recorder.markTurnStart();
    page.invoke("call-after", "addToCart", { itemId: "after" });
    assert.strictEqual(recorder.flushTurn("").toolCalls.length, 0);
  });

  it("counts tool calls that arrive between turns in the next turn instead of dropping them", () => {
    const page = new FakeWebMcpPage();
    const recorder = PageToolCallRecorder.attach(page as unknown as Page);
    const warn = mock.method(console, "warn", () => undefined);

    try {
      recorder.markTurnStart();
      page.invoke("call-1", "addToCart", { itemId: "sku-1" });
      page.respond("call-1", "Completed", JSON.stringify({ ok: true }));
      assert.deepStrictEqual(
        recorder.flushTurn("").toolCalls.map((call) => call.args),
        [{ itemId: "sku-1" }],
      );

      // The extension makes one more call after its turn was judged finished.
      page.invoke("late-1", "addToCart", { itemId: "sku-late" });
      page.respond("late-1", "Completed", JSON.stringify({ ok: true }));

      recorder.markTurnStart();
      page.invoke("call-2", "addToCart", { itemId: "sku-2" });
      page.respond("call-2", "Completed", JSON.stringify({ ok: true }));
      assert.deepStrictEqual(
        recorder.flushTurn("").toolCalls.map((call) => call.args),
        [{ itemId: "sku-late" }, { itemId: "sku-2" }],
      );
      assert.match(
        String(warn.mock.calls[0]?.arguments[0]),
        /1 WebMCP tool call\(s\) arrived after the previous extension turn ended/,
      );
    } finally {
      warn.mock.restore();
      recorder.dispose();
    }
  });

  it("records canceled tool invocations as errors and clears active console attribution", () => {
    const page = new FakeWebMcpPage();
    const recorder = PageToolCallRecorder.attach(page as unknown as Page);

    try {
      recorder.markTurnStart();
      page.invoke("call-cancel", "addToCart", { itemId: "sku-9" });
      page.respond("call-cancel", "Canceled");
      // Console error after cancellation should not be attributed to the canceled call.
      page.emitConsoleError("Unrelated later error");

      const turn = recorder.flushTurn("Canceled.");
      assert.deepStrictEqual(turn.toolCalls, [
        {
          functionName: "addToCart",
          args: { itemId: "sku-9" },
          result: { error: 'Tool "addToCart" invocation was canceled before it completed' },
        },
      ]);

      const [attempt] = recorder.getToolAttemptMetrics();
      assert.strictEqual(attempt?.outcome, "error");
      assert.strictEqual(
        attempt?.error,
        'Tool "addToCart" invocation was canceled before it completed',
      );
      assert.strictEqual(typeof attempt?.durationMs, "number");
      assert.deepStrictEqual(recorder.getBrowserConsoleErrors(), []);
    } finally {
      recorder.dispose();
    }
  });
});
