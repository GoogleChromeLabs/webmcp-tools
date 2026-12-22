/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert";
import { EventEmitter, getEventListeners } from "node:events";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  BrowserPage,
  BrowserToolRegistry,
  PENDING_FORM_RESULT,
  type SettleClock,
} from "../evaluator/browser.js";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

interface ControlledTimers {
  readonly pendingCount: number;
  readonly clearedCount: number;
  fireAll(): void;
}

/**
 * Replaces global `setTimeout` / `clearTimeout` with deterministic in-memory
 * queues so declarative form tests verify actual timer cancellation without
 * wall-clock races.
 */
async function withControlledTimers<T>(run: (timers: ControlledTimers) => Promise<T>): Promise<T> {
  const origSetTimeout = global.setTimeout;
  const origClearTimeout = global.clearTimeout;
  const pending = new Map<number, () => void>();
  let nextId = 1;
  let clearedCount = 0;

  global.setTimeout = ((cb: (...args: any[]) => void, _ms?: number, ...args: any[]) => {
    const id = nextId++;
    pending.set(id, () => cb(...args));
    return id as unknown as NodeJS.Timeout;
  }) as typeof global.setTimeout;

  global.clearTimeout = ((id: unknown) => {
    if (typeof id === "number" && pending.delete(id)) {
      clearedCount++;
    }
  }) as typeof global.clearTimeout;

  const controls: ControlledTimers = {
    get pendingCount() {
      return pending.size;
    },
    get clearedCount() {
      return clearedCount;
    },
    fireAll() {
      const entries = [...pending.entries()];
      pending.clear();
      for (const [, fn] of entries) {
        fn();
      }
    },
  };

  try {
    return await run(controls);
  } finally {
    global.setTimeout = origSetTimeout;
    global.clearTimeout = origClearTimeout;
  }
}

class MockBrowserPage {
  public evaluateResult: unknown = "complete";
  public evaluateCalls: Array<{ fn: string | Function; args: unknown[] }> = [];
  public webmcp: any = {
    tools: () => [],
  };

  async evaluate(fn: string | Function, ...args: unknown[]): Promise<any> {
    this.evaluateCalls.push({ fn, args });
    return this.evaluateResult;
  }
}

function createRegistry(page: MockBrowserPage): BrowserToolRegistry {
  return new BrowserToolRegistry(page as unknown as BrowserPage);
}

describe("BrowserToolRegistry", () => {
  it("should initialize and return empty list if page returns no tools", async () => {
    const page = new MockBrowserPage();

    const registry = createRegistry(page);
    assert.deepStrictEqual(registry.getCurrentTools(), []);
  });

  it("should execute tool via page.webmcp and return output on Completed status", async () => {
    let executedInput: unknown = null;
    const page = new MockBrowserPage();
    page.webmcp = {
      tools: () => [
        {
          name: "click_button",
          description: "Click a button",
          inputSchema: { type: "object" },
          execute: async (input: unknown) => {
            executedInput = input;
            return { status: "Completed", output: { status: "clicked" } };
          },
        },
      ],
    };

    const registry = createRegistry(page);
    const result = await registry.executeTool("click_button", { id: "btn-1" });

    assert.deepStrictEqual(result, { status: "clicked" });
    assert.deepStrictEqual(executedInput, { id: "btn-1" });
  });

  it("should return error when tool is not found", async () => {
    const page = new MockBrowserPage();

    const registry = createRegistry(page);
    const result = await registry.executeTool("click_button", { id: "btn-1" });

    assert.deepStrictEqual(result, { error: 'no tool named "click_button" was found' });
  });

  it("should expose page execution failures to deterministic callers", async () => {
    const page = new MockBrowserPage();

    const registry = createRegistry(page);
    const result = await registry.executeToolChecked("click_button", { id: "btn-1" });

    assert.deepStrictEqual(result, {
      success: false,
      error: 'no tool named "click_button" was found',
    });
  });

  it("records the agent's calls as distinct attempts, also for duplicate tool names", async () => {
    const page = new MockBrowserPage();
    let calls = 0;
    page.webmcp = {
      tools: () => [
        {
          name: "search",
          description: "Search",
          inputSchema: { type: "object" },
          execute: async () => {
            calls += 1;
            if (calls === 1) return { status: "Completed", output: { ok: true } };
            return { status: "Error", errorText: "boom" };
          },
        },
      ],
    };

    const registry = createRegistry(page);
    await registry.executeTool("search", { q: "a" });
    await registry.executeTool("search", { q: "b" });
    await registry.executeTool("missing", {});

    const attempts = registry.getToolAttemptMetrics();
    assert.deepStrictEqual(
      attempts.map(({ durationMs: _durationMs, ...rest }) => rest),
      [
        {
          invocationId: "inv-1",
          functionName: "search",
          arguments: { q: "a" },
          outcome: "completed",
        },
        {
          invocationId: "inv-2",
          functionName: "search",
          arguments: { q: "b" },
          outcome: "error",
          error: "boom",
        },
        {
          invocationId: "inv-3",
          functionName: "missing",
          arguments: {},
          outcome: "error",
          error: 'no tool named "missing" was found',
        },
      ],
    );
    assert.ok(attempts.every((attempt) => typeof attempt.durationMs === "number"));
  });

  it("measures an attempt from the call to the tool's answer", async () => {
    const page = new MockBrowserPage();
    page.webmcp = {
      tools: () => [
        {
          name: "slow_search",
          description: "Search",
          inputSchema: { type: "object" },
          execute: async () => {
            await sleep(40);
            return { status: "Completed", output: { ok: true } };
          },
        },
      ],
    };

    const registry = createRegistry(page);
    await registry.executeTool("slow_search", {});

    const durationMs = registry.getToolAttemptMetrics()[0]?.durationMs;
    // Timers may fire a little early, so the bound is below the tool's 40 ms.
    assert.ok(
      typeof durationMs === "number" && durationMs >= 30,
      `expected at least the tool's 40 ms, got ${durationMs} ms`,
    );
  });

  it("does not record the harness's own calls as the agent's attempts", async () => {
    const page = new MockBrowserPage();
    page.webmcp = {
      tools: () => [
        {
          name: "addToCart",
          description: "Add to cart",
          inputSchema: { type: "object" },
          execute: async () => ({ status: "Completed", output: { ok: true } }),
        },
      ],
    };

    const registry = createRegistry(page);
    // What setup calls and `smoke` steps use.
    await registry.executeToolChecked("addToCart", { id: "p1" });
    await registry.executeToolChecked("addToCart", { id: "p2" });
    assert.deepStrictEqual(registry.getToolAttemptMetrics(), []);

    await registry.executeTool("addToCart", { id: "p3" });
    const attempts = registry.getToolAttemptMetrics();
    assert.strictEqual(attempts.length, 1);
    assert.strictEqual(attempts[0]!.invocationId, "inv-1");
    assert.deepStrictEqual(attempts[0]!.arguments, { id: "p3" });
  });

  it("keeps an attempt completed and says what failed when the tool's answer reports a failure", async () => {
    const page = new MockBrowserPage();
    page.webmcp = {
      tools: () => [
        {
          name: "book",
          description: "Book",
          inputSchema: { type: "object" },
          execute: async () => ({
            status: "Completed",
            output: { success: false, message: "Sold out" },
          }),
        },
      ],
    };

    const registry = createRegistry(page);
    const result = await registry.executeTool("book", {});

    assert.deepStrictEqual(result, { success: false, message: "Sold out" });
    const [attempt] = registry.getToolAttemptMetrics();
    assert.strictEqual(attempt!.outcome, "completed");
    assert.strictEqual(attempt!.reportedFailure, "tool reported failure: Sold out");
    assert.strictEqual(attempt!.error, undefined);
  });

  it("records a call when it starts, as pending, and settles it when the tool answers", async () => {
    const page = new MockBrowserPage();
    let answer: (response: unknown) => void = () => undefined;
    page.webmcp = {
      tools: () => [
        {
          name: "checkout",
          description: "Checkout",
          inputSchema: { type: "object" },
          execute: () => new Promise((resolve) => (answer = resolve)),
        },
      ],
    };

    const registry = createRegistry(page);
    const call = registry.executeTool("checkout", {});
    // Let the call reach the tool.
    await new Promise((resolve) => setImmediate(resolve));

    // A case that ends now reports the call instead of losing it.
    assert.deepStrictEqual(registry.getToolAttemptMetrics(), [
      {
        invocationId: "inv-1",
        functionName: "checkout",
        arguments: {},
        outcome: "pending",
        pendingReason: "no-response",
      },
    ]);

    answer({ status: "Completed", output: { ok: true } });
    await call;

    const [attempt] = registry.getToolAttemptMetrics();
    assert.strictEqual(attempt!.outcome, "completed");
    assert.strictEqual(typeof attempt!.durationMs, "number");
    assert.ok(!("pendingReason" in attempt!));
  });

  it("should expose successful structured content to deterministic callers", async () => {
    const page = new MockBrowserPage();
    page.webmcp = {
      tools: () => [
        {
          name: "click_button",
          description: "Click a button",
          inputSchema: { type: "object" },
          execute: async () => ({
            status: "Completed",
            output: { content: [{ type: "text", text: "clicked" }] },
          }),
        },
      ],
    };

    const registry = createRegistry(page);
    const result = await registry.executeToolChecked("click_button", { id: "btn-1" });

    assert.deepStrictEqual(result, { success: true, result: "clicked" });
  });

  it("should return error when tool execution fails with Error status", async () => {
    const page = new MockBrowserPage();
    page.webmcp = {
      tools: () => [
        {
          name: "failing_tool",
          description: "Fails always",
          inputSchema: { type: "object" },
          execute: async () => {
            return { status: "Error", errorText: "Execution failed in page context" };
          },
        },
      ],
    };

    const registry = createRegistry(page);
    const result = await registry.executeTool("failing_tool", {});

    assert.deepStrictEqual(result, { error: "Execution failed in page context" });
  });

  it("should preserve null return values in executeTool and executeToolChecked", async () => {
    const page = new MockBrowserPage();
    page.webmcp = {
      tools: () => [
        {
          name: "null_tool",
          description: "Tool that returns explicit null output",
          inputSchema: { type: "object" },
          execute: async () => ({
            status: "Completed",
            output: null,
          }),
        },
      ],
    };

    const registry = createRegistry(page);

    // 1. Verify executeToolChecked preserves null inside { success: true, result: null }
    const checkedResult = await registry.executeToolChecked("null_tool", {});
    assert.deepStrictEqual(checkedResult, { success: true, result: null });

    // 2. Verify executeTool returns null directly (instead of coercing to "Success")
    const result = await registry.executeTool("null_tool", {});
    assert.strictEqual(result, null);
  });

  it("should handle declarative tool without autosubmit, listen for toolinvoked, and resolve pending form submission on timeout", async () => {
    const page = new MockBrowserPage();
    const emitter = new EventEmitter();
    const tool = {
      name: "book_table",
      description: "Form-based tool without autosubmit",
      formElement: Promise.resolve({} as any),
      annotations: { autosubmit: false },
      execute: async () => {
        // Trigger toolinvoked listener like Puppeteer CDP event would
        emitter.emit("toolinvoked", { tool });
        // Promise that doesn't resolve immediately (simulating form wait)
        return new Promise(() => {});
      },
    };
    page.webmcp = Object.assign(emitter, { tools: () => [tool] });

    const registry = createRegistry(page);
    await withControlledTimers(async (timers) => {
      const pending = registry.executeTool("book_table", { guests: 2 });
      await flushMicrotasks();
      assert.strictEqual(timers.pendingCount, 1);
      assert.strictEqual(emitter.listenerCount("toolinvoked"), 0);
      timers.fireAll();
      const result = await pending;
      assert.strictEqual(result, PENDING_FORM_RESULT);
      assert.strictEqual(timers.pendingCount, 0);
    });

    assert.strictEqual(emitter.listenerCount("toolinvoked"), 0);
    // The form's handler has not run: the wait above is the registry's own, so the
    // attempt is pending and has no duration.
    assert.deepStrictEqual(registry.getToolAttemptMetrics(), [
      {
        invocationId: "inv-1",
        functionName: "book_table",
        arguments: { guests: 2 },
        outcome: "pending",
        pendingReason: "form-submission",
      },
    ]);
  });

  it("exposes pendingFormSubmission on executeToolChecked only for pending-form timeouts", async () => {
    const page = new MockBrowserPage();
    const emitter = new EventEmitter();
    const pendingTool = {
      name: "book_table",
      description: "Pending form tool",
      formElement: Promise.resolve({} as any),
      annotations: { autosubmit: false },
      execute: () => {
        emitter.emit("toolinvoked", { tool: pendingTool });
        return new Promise(() => {});
      },
    };
    const literalTool = {
      name: "status",
      description: "Returns literal text",
      inputSchema: { type: "object" },
      execute: async () => ({ status: "Completed", output: PENDING_FORM_RESULT }),
    };
    page.webmcp = Object.assign(emitter, { tools: () => [pendingTool, literalTool] });
    const registry = createRegistry(page);

    await withControlledTimers(async (timers) => {
      const pendingOutcomePromise = registry.executeToolChecked("book_table", {});
      await flushMicrotasks();
      timers.fireAll();
      const pendingOutcome = await pendingOutcomePromise;
      assert.deepStrictEqual(pendingOutcome, {
        success: true,
        result: PENDING_FORM_RESULT,
        pendingFormSubmission: true,
      });
    });

    const completedOutcome = await registry.executeToolChecked("status", {});
    assert.deepStrictEqual(completedOutcome, {
      success: true,
      result: PENDING_FORM_RESULT,
    });
    assert.strictEqual("pendingFormSubmission" in completedOutcome, false);
  });

  it("records a completed literal pending-form message as completed, not pending", async () => {
    const page = new MockBrowserPage();
    page.webmcp = {
      tools: () => [
        {
          name: "status",
          description: "Returns literal text",
          inputSchema: { type: "object" },
          execute: async () => ({ status: "Completed", output: PENDING_FORM_RESULT }),
        },
      ],
    };
    const registry = createRegistry(page);
    assert.strictEqual(await registry.executeTool("status"), PENDING_FORM_RESULT);
    const [attempt] = registry.getToolAttemptMetrics();
    assert.strictEqual(attempt?.outcome, "completed");
    assert.strictEqual(attempt?.pendingReason, undefined);
    assert.strictEqual(typeof attempt?.durationMs, "number");
  });

  it("does not consume a declarative form listener on a different tool invocation", async () => {
    const page = new MockBrowserPage();
    const emitter = new EventEmitter();
    const complete: Array<(result: unknown) => void> = [];
    const tools = ["form_a", "form_b"].map((name) => ({
      name,
      description: name,
      formElement: Promise.resolve({}),
      annotations: { autosubmit: false },
      execute: () => new Promise((resolve) => complete.push(resolve)),
    }));
    const unrelatedTool = { name: "other_tool", description: "Other" };
    page.webmcp = Object.assign(emitter, { tools: () => tools });
    const registry = createRegistry(page);

    const calls: Array<Promise<unknown>> = [];
    await withControlledTimers(async (timers) => {
      try {
        calls.push(...tools.map((tool) => registry.executeTool(tool.name)));
        await flushMicrotasks();
        assert.strictEqual(complete.length, 2);
        // An unrelated invocation must not consume either form's listener.
        emitter.emit("toolinvoked", { tool: unrelatedTool });
        assert.strictEqual(emitter.listenerCount("toolinvoked"), 2);
        assert.strictEqual(timers.pendingCount, 0);
        // First form's invocation detaches only its own listener, leaving form_b attached.
        emitter.emit("toolinvoked", { tool: tools[0] });
        assert.strictEqual(emitter.listenerCount("toolinvoked"), 1);
        assert.strictEqual(timers.pendingCount, 1);
        emitter.emit("toolinvoked", { tool: tools[1] });
        assert.strictEqual(emitter.listenerCount("toolinvoked"), 0);
        assert.strictEqual(timers.pendingCount, 2);

        timers.fireAll();
        const result = await Promise.all(calls);
        assert.deepStrictEqual(result, [PENDING_FORM_RESULT, PENDING_FORM_RESULT]);
        assert.deepStrictEqual(
          registry.getToolAttemptMetrics().map((a) => ({
            functionName: a.functionName,
            outcome: a.outcome,
            pendingReason: a.pendingReason,
          })),
          [
            { functionName: "form_a", outcome: "pending", pendingReason: "form-submission" },
            { functionName: "form_b", outcome: "pending", pendingReason: "form-submission" },
          ],
        );
        assert.strictEqual(emitter.listenerCount("toolinvoked"), 0);
        assert.strictEqual(timers.pendingCount, 0);
      } finally {
        complete.forEach((resolve) => resolve({ status: "Completed", output: "submitted" }));
        await Promise.all(calls);
      }
    });
  });

  it("claims each toolinvoked event once when the same declarative form tool is invoked concurrently", async () => {
    const page = new MockBrowserPage();
    const emitter = new EventEmitter();
    const resolvers: Array<(result: unknown) => void> = [];
    const tool = {
      name: "book_table",
      description: "Same declarative form called twice concurrently",
      formElement: Promise.resolve({}),
      annotations: { autosubmit: false },
      execute: () => new Promise((resolve) => resolvers.push(resolve)),
    };
    page.webmcp = Object.assign(emitter, { tools: () => [tool] });
    const registry = createRegistry(page);

    await withControlledTimers(async (timers) => {
      const first = registry.executeTool("book_table", { guests: 2 });
      const second = registry.executeTool("book_table", { guests: 4 });
      let secondSettled = false;
      void second.then(() => {
        secondSettled = true;
      });
      await flushMicrotasks();

      assert.strictEqual(resolvers.length, 2);
      assert.strictEqual(emitter.listenerCount("toolinvoked"), 2);

      // A single toolinvoked event must claim only one of the two concurrent calls.
      emitter.emit("toolinvoked", { id: "call-1", tool });
      assert.strictEqual(emitter.listenerCount("toolinvoked"), 1);
      assert.strictEqual(timers.pendingCount, 1);

      timers.fireAll();
      assert.strictEqual(await first, PENDING_FORM_RESULT);
      await flushMicrotasks();
      assert.strictEqual(secondSettled, false, "second call must wait for its own toolinvoked");

      // Second call's own toolinvoked event starts its timer and settles cleanly.
      emitter.emit("toolinvoked", { id: "call-2", tool });
      assert.strictEqual(emitter.listenerCount("toolinvoked"), 0);
      assert.strictEqual(timers.pendingCount, 1);
      timers.fireAll();
      assert.strictEqual(await second, PENDING_FORM_RESULT);
      assert.strictEqual(timers.pendingCount, 0);
    });
  });

  it("matches same-frame re-registered declarative descriptors while isolating different frames", async () => {
    const page = new MockBrowserPage();
    const emitter = new EventEmitter();
    const mainFrame = { _id: "frame-main" };
    const otherFrame = { _id: "frame-sub" };
    const originalTool = {
      name: "book_table",
      description: "Original descriptor",
      frame: mainFrame,
      formElement: Promise.resolve({}),
      annotations: { autosubmit: false },
      execute: () => new Promise(() => {}),
    };
    const reRegisteredSameFrame = { ...originalTool };
    const sameNameDifferentFrame = { ...originalTool, frame: otherFrame };
    page.webmcp = Object.assign(emitter, { tools: () => [originalTool] });
    const registry = createRegistry(page);

    await withControlledTimers(async (timers) => {
      const pending = registry.executeTool("book_table", { guests: 2 });
      await flushMicrotasks();

      // Same tool name in a different frame must not trigger this call's timer.
      emitter.emit("toolinvoked", { id: "other-frame", tool: sameNameDifferentFrame });
      assert.strictEqual(emitter.listenerCount("toolinvoked"), 1);
      assert.strictEqual(timers.pendingCount, 0);

      // Re-registered descriptor in the same frame matches and starts the timer.
      emitter.emit("toolinvoked", { id: "same-frame", tool: reRegisteredSameFrame });
      assert.strictEqual(emitter.listenerCount("toolinvoked"), 0);
      assert.strictEqual(timers.pendingCount, 1);

      timers.fireAll();
      assert.strictEqual(await pending, PENDING_FORM_RESULT);
    });
  });

  it("clears the timer and records completed when a declarative form finishes before timeout", async () => {
    const page = new MockBrowserPage();
    const emitter = new EventEmitter();
    let resolveExecute: (value: unknown) => void = () => undefined;
    const tool = {
      name: "quick_form",
      description: "Form that finishes before timeout",
      formElement: Promise.resolve({}),
      annotations: { autosubmit: false },
      execute: () => {
        emitter.emit("toolinvoked", { tool });
        return new Promise((resolve) => {
          resolveExecute = resolve;
        });
      },
    };
    page.webmcp = Object.assign(emitter, { tools: () => [tool] });
    const registry = createRegistry(page);

    await withControlledTimers(async (timers) => {
      const pending = registry.executeTool("quick_form", { item: "desk" });
      await flushMicrotasks();
      assert.strictEqual(timers.pendingCount, 1);
      // Even if a completed form returns literal "pending form submission", it is completed.
      resolveExecute({ status: "Completed", output: PENDING_FORM_RESULT });
      const result = await pending;
      assert.strictEqual(result, PENDING_FORM_RESULT);
      assert.strictEqual(timers.pendingCount, 0, "must clear pending-form timer on completion");
      assert.strictEqual(timers.clearedCount, 1);
    });

    assert.strictEqual(emitter.listenerCount("toolinvoked"), 0);
    const [attempt] = registry.getToolAttemptMetrics();
    assert.strictEqual(attempt?.outcome, "completed");
    assert.strictEqual(attempt?.pendingReason, undefined);
    assert.strictEqual(typeof attempt?.durationMs, "number");
  });

  it("clears the timer and records error when a declarative form errors before timeout", async () => {
    const page = new MockBrowserPage();
    const emitter = new EventEmitter();
    let resolveExecute: (value: unknown) => void = () => undefined;
    const tool = {
      name: "broken_form",
      description: "Form that errors before timeout",
      formElement: Promise.resolve({}),
      annotations: { autosubmit: false },
      execute: () => {
        emitter.emit("toolinvoked", { tool });
        return new Promise((resolve) => {
          resolveExecute = resolve;
        });
      },
    };
    page.webmcp = Object.assign(emitter, { tools: () => [tool] });
    const registry = createRegistry(page);

    await withControlledTimers(async (timers) => {
      const pending = registry.executeTool("broken_form", {});
      await flushMicrotasks();
      assert.strictEqual(timers.pendingCount, 1);
      resolveExecute({ status: "Error", errorText: "validation failed" });
      const result = await pending;
      assert.deepStrictEqual(result, { error: "validation failed" });
      assert.strictEqual(timers.pendingCount, 0, "must clear pending-form timer on error");
      assert.strictEqual(timers.clearedCount, 1);
    });

    assert.strictEqual(emitter.listenerCount("toolinvoked"), 0);
    const [attempt] = registry.getToolAttemptMetrics();
    assert.strictEqual(attempt?.outcome, "error");
    assert.strictEqual(attempt?.error, "validation failed");
    assert.strictEqual(typeof attempt?.durationMs, "number");
  });

  it("formats declarative sync throws and async rejections consistently and cleans up listeners/timers", async () => {
    const page = new MockBrowserPage();
    const emitter = new EventEmitter();
    const controller = new AbortController();
    let rejectAsync: (err: unknown) => void = () => undefined;

    const syncThrowTool = {
      name: "sync_throw_form",
      description: "Throws synchronously",
      formElement: Promise.resolve({}),
      annotations: { autosubmit: false },
      execute: () => {
        throw new Error("sync boom");
      },
    };
    const asyncRejectTool = {
      name: "async_reject_form",
      description: "Rejects after toolinvoked",
      formElement: Promise.resolve({}),
      annotations: { autosubmit: false },
      execute: () => {
        emitter.emit("toolinvoked", { tool: asyncRejectTool });
        return new Promise((_resolve, reject) => {
          rejectAsync = reject;
        });
      },
    };
    const lateRejectTool = {
      name: "late_reject_form",
      description: "Rejects after pending-form timeout",
      formElement: Promise.resolve({}),
      annotations: { autosubmit: false },
      execute: () => {
        emitter.emit("toolinvoked", { tool: lateRejectTool });
        return new Promise((_resolve, reject) => {
          rejectAsync = reject;
        });
      },
    };
    page.webmcp = Object.assign(emitter, {
      tools: () => [syncThrowTool, asyncRejectTool, lateRejectTool],
    });
    const registry = createRegistry(page);

    const syncResult = await registry.executeToolChecked(
      "sync_throw_form",
      {},
      { signal: controller.signal },
    );
    assert.deepStrictEqual(syncResult, {
      success: false,
      error: "Tool execution error: sync boom",
    });
    assert.strictEqual(emitter.listenerCount("toolinvoked"), 0);
    assert.strictEqual(getEventListeners(controller.signal, "abort").length, 0);

    await withControlledTimers(async (timers) => {
      const asyncPending = registry.executeToolChecked(
        "async_reject_form",
        {},
        { signal: controller.signal },
      );
      await flushMicrotasks();
      assert.strictEqual(timers.pendingCount, 1);
      rejectAsync(new Error("async boom"));
      assert.deepStrictEqual(await asyncPending, {
        success: false,
        error: "Tool execution error: async boom",
      });
      assert.strictEqual(timers.pendingCount, 0);
      assert.strictEqual(timers.clearedCount, 1);
      assert.strictEqual(emitter.listenerCount("toolinvoked"), 0);
      assert.strictEqual(getEventListeners(controller.signal, "abort").length, 0);

      // Late rejection after the pending-form timeout must not surface an unhandled rejection.
      const latePending = registry.executeToolChecked("late_reject_form", {});
      await flushMicrotasks();
      timers.fireAll();
      assert.deepStrictEqual(await latePending, {
        success: true,
        result: PENDING_FORM_RESULT,
        pendingFormSubmission: true,
      });
      rejectAsync(new Error("late rejection after timeout"));
      await flushMicrotasks();
    });
  });

  it("should propagate isError flag on structured MCP response as failure", async () => {
    const page = new MockBrowserPage();
    page.webmcp = {
      tools: () => [
        {
          name: "failing_mcp",
          description: "Fails with isError",
          inputSchema: { type: "object" },
          execute: async () => ({
            status: "Completed",
            output: { content: [{ type: "text", text: "Out of stock" }], isError: true },
          }),
        },
      ],
    };

    const registry = createRegistry(page);
    const result = await registry.executeToolChecked("failing_mcp", {});

    assert.deepStrictEqual(result, { success: false, error: "Out of stock" });
  });

  it("should report a canceled invocation as canceled instead of a raw status", async () => {
    const page = new MockBrowserPage();
    page.webmcp = {
      tools: () => [
        {
          name: "slow_report",
          description: "Takes a while",
          inputSchema: { type: "object" },
          execute: async () => ({ status: "Canceled" }),
        },
      ],
    };

    const registry = createRegistry(page);

    assert.deepStrictEqual(await registry.executeToolChecked("slow_report", {}), {
      success: false,
      error: 'Tool "slow_report" invocation was canceled before it completed',
    });
  });

  it("should forward the abort signal to the page tool", async () => {
    const controller = new AbortController();
    let receivedOptions: unknown = null;
    const page = new MockBrowserPage();
    page.webmcp = {
      tools: () => [
        {
          name: "slow_report",
          description: "Takes a while",
          inputSchema: { type: "object" },
          execute: async (_input: unknown, options: unknown) => {
            receivedOptions = options;
            return { status: "Completed", output: "done" };
          },
        },
      ],
    };

    const registry = createRegistry(page);
    await registry.executeToolChecked("slow_report", {}, { signal: controller.signal });

    assert.deepStrictEqual(receivedOptions, { signal: controller.signal });
  });

  it("should forward the abort signal to declarative form tools and surface cancellation", async () => {
    const emitter = new EventEmitter();
    const controller = new AbortController();
    let receivedOptions: any = null;
    const page = new MockBrowserPage();
    const tool = {
      name: "book_table",
      description: "Form-based tool without autosubmit",
      formElement: Promise.resolve({} as any),
      annotations: { autosubmit: false },
      execute: async (_input: unknown, options: any) => {
        receivedOptions = options;
        return { status: "Canceled" };
      },
    };
    page.webmcp = Object.assign(emitter, { tools: () => [tool] });

    const registry = createRegistry(page);
    const result = await registry.executeToolChecked(
      "book_table",
      { guests: 2 },
      { signal: controller.signal },
    );

    assert.deepStrictEqual(receivedOptions, { signal: controller.signal });
    assert.deepStrictEqual(result, {
      success: false,
      error: 'Tool "book_table" invocation was canceled before it completed',
    });
    assert.strictEqual(emitter.listenerCount("toolinvoked"), 0);
    assert.strictEqual(getEventListeners(controller.signal, "abort").length, 0);
  });

  it("should preserve errorText when a canceled invocation includes one", async () => {
    const page = new MockBrowserPage();
    page.webmcp = {
      tools: () => [
        {
          name: "slow_report",
          description: "Takes a while",
          inputSchema: { type: "object" },
          execute: async () => ({ status: "Canceled", errorText: "User navigated away" }),
        },
      ],
    };

    const registry = createRegistry(page);
    assert.deepStrictEqual(await registry.executeToolChecked("slow_report", {}), {
      success: false,
      error: 'Tool "slow_report" invocation was canceled before it completed: User navigated away',
    });
  });

  it("should not invoke the page tool when signal is already aborted or aborts during formElement lookup", async () => {
    let executeCalls = 0;
    const preAborted = new AbortController();
    preAborted.abort();

    const page = new MockBrowserPage();
    page.webmcp = {
      tools: () => [
        {
          name: "charge_card",
          description: "Charges a card",
          inputSchema: { type: "object" },
          execute: async () => {
            executeCalls += 1;
            return { status: "Completed", output: "charged" };
          },
        },
      ],
    };

    const registry = createRegistry(page);
    const preResult = await registry.executeToolChecked(
      "charge_card",
      {},
      { signal: preAborted.signal },
    );
    assert.strictEqual(executeCalls, 0);
    assert.deepStrictEqual(preResult, {
      success: false,
      error: 'Tool "charge_card" invocation was canceled before it completed',
    });

    // Abort while awaiting `tool.formElement` (an async CDP lookup).
    const midLookupController = new AbortController();
    let resolveFormElement: (value: unknown) => void = () => undefined;
    page.webmcp = {
      tools: () => [
        {
          name: "book_table",
          description: "Book a table",
          formElement: new Promise((resolve) => {
            resolveFormElement = resolve;
          }),
          annotations: { autosubmit: false },
          execute: async () => {
            executeCalls += 1;
            return { status: "Completed", output: "booked" };
          },
        },
      ],
    };

    const pendingCall = registry.executeToolChecked(
      "book_table",
      {},
      { signal: midLookupController.signal },
    );
    midLookupController.abort();
    resolveFormElement({});

    const midResult = await pendingCall;
    assert.strictEqual(executeCalls, 0);
    assert.deepStrictEqual(midResult, {
      success: false,
      error: 'Tool "book_table" invocation was canceled before it completed',
    });
  });

  it("should clear the declarative pending-form timer when aborted and surface cancellation", async () => {
    const emitter = new EventEmitter();
    const controller = new AbortController();
    let resolveExecute: (value: unknown) => void = () => undefined;
    const page = new MockBrowserPage();
    const tool = {
      name: "book_table",
      description: "Form-based tool without autosubmit",
      formElement: Promise.resolve({} as any),
      annotations: { autosubmit: false },
      execute: async () => {
        emitter.emit("toolinvoked", { tool });
        return await new Promise((resolve) => {
          resolveExecute = resolve;
        });
      },
    };
    page.webmcp = Object.assign(emitter, { tools: () => [tool] });

    const registry = createRegistry(page);
    await withControlledTimers(async (timers) => {
      const pending = registry.executeTool(
        "book_table",
        { guests: 2 },
        { signal: controller.signal },
      );
      await flushMicrotasks();
      assert.strictEqual(timers.pendingCount, 1);

      // Abort before the pending-form timer fires, then deliver Canceled.
      controller.abort();
      assert.strictEqual(timers.pendingCount, 0);
      assert.strictEqual(timers.clearedCount, 1);
      timers.fireAll();
      resolveExecute({ status: "Canceled" });

      const result = await pending;
      assert.deepStrictEqual(result, {
        error: 'Tool "book_table" invocation was canceled before it completed',
      });
    });

    assert.strictEqual(emitter.listenerCount("toolinvoked"), 0);
    assert.strictEqual(getEventListeners(controller.signal, "abort").length, 0);
    const [attempt] = registry.getToolAttemptMetrics();
    assert.strictEqual(attempt?.outcome, "error");
    assert.strictEqual(
      attempt?.error,
      'Tool "book_table" invocation was canceled before it completed',
    );
  });

  it("should interpret declarative form Completed/isError responses and detach listeners", async () => {
    const emitter = new EventEmitter();
    const controller = new AbortController();
    const page = new MockBrowserPage();
    const tool = {
      name: "book_table",
      description: "Form-based tool without autosubmit",
      formElement: Promise.resolve({} as any),
      annotations: { autosubmit: false },
      execute: async () => ({
        status: "Completed",
        output: { content: [{ type: "text", text: "Table full" }], isError: true },
      }),
    };
    page.webmcp = Object.assign(emitter, { tools: () => [tool] });

    const registry = createRegistry(page);
    const result = await registry.executeToolChecked(
      "book_table",
      { guests: 2 },
      { signal: controller.signal },
    );

    assert.deepStrictEqual(result, { success: false, error: "Table full" });
    assert.strictEqual(emitter.listenerCount("toolinvoked"), 0);
    assert.strictEqual(getEventListeners(controller.signal, "abort").length, 0);
  });

  it("should detach browser console listeners when a tool settles with Canceled", async () => {
    const page = new EventEmitter() as EventEmitter & { webmcp: any };
    page.webmcp = {
      tools: () => [
        {
          name: "slow_report",
          description: "Takes a while",
          inputSchema: { type: "object" },
          execute: async () => ({ status: "Canceled" }),
        },
      ],
    };

    const registry = new BrowserToolRegistry(page as unknown as BrowserPage);
    const result = await registry.executeToolChecked("slow_report", {});

    assert.deepStrictEqual(result, {
      success: false,
      error: 'Tool "slow_report" invocation was canceled before it completed',
    });
    assert.strictEqual(page.listenerCount("console"), 0);
    assert.strictEqual(page.listenerCount("pageerror"), 0);
  });

  it("should forward the abort signal from executeTool and record canceled attempts in metrics", async () => {
    const controller = new AbortController();
    let receivedOptions: unknown = null;
    const page = new MockBrowserPage();
    page.webmcp = {
      tools: () => [
        {
          name: "slow_report",
          description: "Takes a while",
          inputSchema: { type: "object" },
          execute: async (_input: unknown, options: unknown) => {
            receivedOptions = options;
            return { status: "Canceled" };
          },
        },
      ],
    };

    const registry = createRegistry(page);
    const result = await registry.executeTool(
      "slow_report",
      { id: 1 },
      { signal: controller.signal },
    );

    assert.deepStrictEqual(receivedOptions, { signal: controller.signal });
    assert.deepStrictEqual(result, {
      error: 'Tool "slow_report" invocation was canceled before it completed',
    });
    const [attempt] = registry.getToolAttemptMetrics();
    assert.strictEqual(attempt?.outcome, "error");
    assert.strictEqual(
      attempt?.error,
      'Tool "slow_report" invocation was canceled before it completed',
    );
    assert.strictEqual(typeof attempt?.durationMs, "number");
  });

  it("should not pass an options argument to tool.execute when none is provided", async () => {
    let argCount = -1;
    const page = new MockBrowserPage();
    page.webmcp = {
      tools: () => [
        {
          name: "ping",
          description: "Ping",
          inputSchema: { type: "object" },
          execute: async (...callArgs: unknown[]) => {
            argCount = callArgs.length;
            return { status: "Completed", output: "pong" };
          },
        },
      ],
    };

    const registry = createRegistry(page);
    await registry.executeToolChecked("ping", {});

    assert.strictEqual(argCount, 1);
  });

  it("should preserve falsy returns like false or 0 in executeTool", async () => {
    const page = new MockBrowserPage();
    page.webmcp = {
      tools: () => [
        {
          name: "bool_tool",
          description: "Returns false",
          inputSchema: { type: "object" },
          execute: async () => ({
            status: "Completed",
            output: false,
          }),
        },
      ],
    };

    const registry = createRegistry(page);
    const result = await registry.executeTool("bool_tool", {});

    assert.strictEqual(result, false);
  });

  describe("waitForToolsToSettle", () => {
    function fakeSettleClock(onStep?: (prev: number, next: number) => void): {
      clock: SettleClock;
      elapsed: () => number;
    } {
      let now = 0;
      return {
        elapsed: () => now,
        clock: {
          now: () => now,
          sleep: async (ms, signal) => {
            signal?.throwIfAborted();
            const prev = now;
            now += ms;
            onStep?.(prev, now);
            signal?.throwIfAborted();
          },
        },
      };
    }

    it("should wait for late-registered tools until changes pause", async () => {
      type RawMockTool = {
        name: string;
        description: string;
        frame?: object;
        inputSchema?: object;
      };
      const webmcpEmitter = new EventEmitter() as EventEmitter & { tools: () => RawMockTool[] };
      let currentTools: RawMockTool[] = [{ name: "search_location", description: "Search" }];
      webmcpEmitter.tools = () => currentTools;

      const page = new EventEmitter() as EventEmitter & {
        webmcp: typeof webmcpEmitter;
        evaluate: () => Promise<string>;
      };
      page.webmcp = webmcpEmitter;
      page.evaluate = async () => "complete";

      const { clock, elapsed } = fakeSettleClock((prev, next) => {
        if (prev < 150 && next >= 150) {
          currentTools = [
            { name: "search_location", description: "Search" },
            { name: "get_hotel_search_results", description: "Get results" },
          ];
          webmcpEmitter.emit("toolsadded");
        }
        if (prev < 200 && next >= 200) {
          currentTools = [
            { name: "search_location", description: "Search" },
            { name: "get_hotel_search_results", description: "Get results" },
            { name: "filter_search_results", description: "Filter results" },
          ];
          webmcpEmitter.emit("toolsadded");
        }
      });

      const controller = new AbortController();
      const registry = new BrowserToolRegistry(page as unknown as BrowserPage);
      await registry.waitForToolsToSettle(
        { signal: controller.signal, quietMs: 250, timeoutMs: 2_000, pollMs: 25 },
        clock,
      );

      assert.deepStrictEqual(
        registry.getCurrentTools().map((tool) => tool.functionName),
        ["search_location", "get_hotel_search_results", "filter_search_results"],
      );
      assert.strictEqual(elapsed(), 450);
      assert.strictEqual(webmcpEmitter.listenerCount("toolsadded"), 0);
      assert.strictEqual(webmcpEmitter.listenerCount("toolsremoved"), 0);
      assert.strictEqual(page.listenerCount("framenavigated"), 0);
      assert.strictEqual(page.listenerCount("close"), 0);
      assert.strictEqual(getEventListeners(controller.signal, "abort").length, 0);
    });

    it("should wait across document navigation, evaluate rejections, and in-flight navigation races", async () => {
      type RawMockTool = { name: string; description: string };
      const webmcpEmitter = new EventEmitter() as EventEmitter & { tools: () => RawMockTool[] };
      let currentTools: RawMockTool[] = [{ name: "open_door", description: "Open door" }];
      let readyState = "complete";
      let rejectNextEvaluate = false;
      let triggerMidEvaluateNav = true;
      const mainFrame = {};
      webmcpEmitter.tools = () => currentTools;

      const page = new EventEmitter() as EventEmitter & {
        webmcp: typeof webmcpEmitter;
        mainFrame: () => object;
        evaluate: () => Promise<string>;
      };
      page.webmcp = webmcpEmitter;
      page.mainFrame = () => mainFrame;
      page.evaluate = async () => {
        if (triggerMidEvaluateNav) {
          triggerMidEvaluateNav = false;
          readyState = "loading";
          currentTools = [];
          page.emit("framenavigated", mainFrame);
          webmcpEmitter.emit("toolsremoved");
          rejectNextEvaluate = true;
          return "complete";
        }
        if (rejectNextEvaluate) {
          rejectNextEvaluate = false;
          throw new Error("Execution context was destroyed");
        }
        return readyState;
      };

      const { clock, elapsed } = fakeSettleClock((prev, next) => {
        if (prev < 100 && next >= 100) {
          readyState = "complete";
          currentTools = [{ name: "enter_forest", description: "Enter forest" }];
          webmcpEmitter.emit("toolsadded");
        }
      });

      const registry = new BrowserToolRegistry(page as unknown as BrowserPage);
      await registry.waitForToolsToSettle({ quietMs: 100, timeoutMs: 1_000, pollMs: 25 }, clock);

      assert.deepStrictEqual(
        registry.getCurrentTools().map((tool) => tool.functionName),
        ["enter_forest"],
      );
      assert.ok(
        elapsed() >= 200,
        `expected to wait until new page loaded + quietMs, got ${elapsed()}ms`,
      );
    });

    it("should detect subframe navigation, distinct frame tools, and in-place schema updates", async () => {
      const mainFrame = {};
      const childFrame = {};
      let currentTools: Array<{
        name: string;
        description: string;
        frame: object;
        inputSchema?: object;
      }> = [{ name: "submit", description: "Submit", frame: mainFrame, inputSchema: { v: 1 } }];

      const webmcpEmitter = new EventEmitter() as EventEmitter & {
        tools: () => typeof currentTools;
      };
      webmcpEmitter.tools = () => currentTools;

      const page = new EventEmitter() as EventEmitter & {
        webmcp: typeof webmcpEmitter;
        mainFrame: () => object;
        evaluate: () => Promise<string>;
      };
      page.webmcp = webmcpEmitter;
      page.mainFrame = () => mainFrame;
      let evaluateCalls = 0;
      page.evaluate = async () => {
        evaluateCalls++;
        return "complete";
      };

      const { clock, elapsed } = fakeSettleClock((prev, next) => {
        if (prev < 50 && next >= 50) {
          page.emit("framenavigated", childFrame);
          currentTools = [
            { name: "submit", description: "Submit", frame: childFrame, inputSchema: { v: 1 } },
          ];
        }
        if (prev < 100 && next >= 100) {
          currentTools = [
            { name: "submit", description: "Submit", frame: childFrame, inputSchema: { v: 2 } },
          ];
        }
      });

      const registry = new BrowserToolRegistry(page as unknown as BrowserPage);
      await registry.waitForToolsToSettle({ quietMs: 100, timeoutMs: 1_000, pollMs: 25 }, clock);

      assert.strictEqual(evaluateCalls, 1, "Subframe navigation should not reset main-frame ready");
      assert.strictEqual(elapsed(), 200);
    });

    it("should give up after timeoutMs when page registers no tools or evaluate hangs", async () => {
      const page = new MockBrowserPage();
      const registry = createRegistry(page);
      const { clock, elapsed } = fakeSettleClock();

      await registry.waitForToolsToSettle({ quietMs: 250, timeoutMs: 2_000, pollMs: 25 }, clock);
      assert.strictEqual(elapsed(), 2_000);

      const hungPage = new MockBrowserPage();
      hungPage.evaluate = () => new Promise(() => {});
      await assert.doesNotReject(
        createRegistry(hungPage).waitForToolsToSettle({ timeoutMs: 30, pollMs: 10 }),
      );
    });

    it("should return immediately on pre-aborted signal or already-closed page", async () => {
      const page = new MockBrowserPage();
      const registry = createRegistry(page);

      const preAborted = new AbortController();
      preAborted.abort();
      await registry.waitForToolsToSettle({ signal: preAborted.signal });
      assert.strictEqual(page.evaluateCalls.length, 0);

      const closedPage = new EventEmitter() as EventEmitter & {
        webmcp: { tools: () => never[] };
        isClosed: () => boolean;
        evaluate: () => Promise<string>;
      };
      closedPage.webmcp = { tools: () => [] };
      closedPage.isClosed = () => true;
      closedPage.evaluate = async () => {
        throw new Error("should not evaluate a closed page");
      };
      await new BrowserToolRegistry(closedPage as unknown as BrowserPage).waitForToolsToSettle();
    });

    it("should resolve early without throwing and clean up listeners on mid-wait abort or page close", async () => {
      const webmcpEmitter = new EventEmitter() as EventEmitter & {
        tools: () => Array<{ name: string; description: string }>;
      };
      webmcpEmitter.tools = () => [{ name: "search_location", description: "Search" }];

      const page = new EventEmitter() as EventEmitter & {
        webmcp: typeof webmcpEmitter;
        evaluate: () => Promise<string>;
      };
      page.webmcp = webmcpEmitter;
      page.evaluate = async () => "complete";

      // 1. Deterministic mid-wait AbortSignal cancellation with rejecting SettleClock.
      const abortController = new AbortController();
      const abortRun = fakeSettleClock((prev, next) => {
        if (prev < 50 && next >= 50) {
          abortController.abort(new Error("cancelled"));
        }
      });
      const registry = new BrowserToolRegistry(page as unknown as BrowserPage);
      await assert.doesNotReject(
        registry.waitForToolsToSettle(
          { signal: abortController.signal, quietMs: 500, timeoutMs: 2_000, pollMs: 25 },
          abortRun.clock,
        ),
      );
      assert.strictEqual(abortRun.elapsed(), 50);
      assert.strictEqual(getEventListeners(abortController.signal, "abort").length, 0);

      // 2. Deterministic mid-wait page "close" event with rejecting SettleClock.
      const closeSignal = new AbortController();
      const closeRun = fakeSettleClock((prev, next) => {
        if (prev < 50 && next >= 50) {
          page.emit("close");
        }
      });
      await assert.doesNotReject(
        registry.waitForToolsToSettle(
          { signal: closeSignal.signal, quietMs: 500, timeoutMs: 2_000, pollMs: 25 },
          closeRun.clock,
        ),
      );
      assert.strictEqual(closeRun.elapsed(), 50);
      assert.strictEqual(webmcpEmitter.listenerCount("toolsadded"), 0);
      assert.strictEqual(webmcpEmitter.listenerCount("toolsremoved"), 0);
      assert.strictEqual(page.listenerCount("framenavigated"), 0);
      assert.strictEqual(page.listenerCount("close"), 0);
      assert.strictEqual(getEventListeners(closeSignal.signal, "abort").length, 0);
    });
  });

  describe("main-frame scoping", () => {
    it("only exposes and executes top-level mainFrame tools when duplicate names exist across frames", async () => {
      const mainFrame = { url: () => "https://example.com/" };
      const childFrame = { url: () => "https://example.com/child" };
      const executed: string[] = [];
      const childTool = {
        name: "update",
        description: "Update child",
        inputSchema: { type: "object", properties: { childId: { type: "string" } } },
        frame: childFrame,
        execute: async (args: Record<string, unknown>) => {
          executed.push(`child:${JSON.stringify(args)}`);
          return { status: "Completed", result: "child-ok" };
        },
      };
      const topTool = {
        name: "update",
        description: "Update top",
        inputSchema: { type: "object", properties: { topId: { type: "string" } } },
        frame: mainFrame,
        execute: async (args: Record<string, unknown>) => {
          executed.push(`top:${JSON.stringify(args)}`);
          return { status: "Completed", result: "top-ok" };
        },
      };
      const iframeOnlyTool = {
        name: "iframe_only",
        description: "Child only",
        inputSchema: { type: "object", properties: {} },
        frame: childFrame,
        execute: async () => ({ status: "Completed", result: "iframe-ok" }),
      };

      const page = {
        mainFrame: () => mainFrame,
        webmcp: {
          tools: () => [childTool, topTool, iframeOnlyTool],
        },
        evaluate: async () => "complete",
      };

      const registry = new BrowserToolRegistry(page as unknown as BrowserPage);
      const declared = registry.getCurrentTools();
      assert.strictEqual(declared.length, 1);
      assert.strictEqual(declared[0].functionName, "update");
      assert.strictEqual(declared[0].description, "Update top");

      const topResult = await registry.executeToolChecked("update", { topId: "t-1" });
      assert.strictEqual(topResult.success, true);
      assert.deepStrictEqual(executed, ['top:{"topId":"t-1"}']);

      const iframeResult = await registry.executeToolChecked("iframe_only", {});
      assert.strictEqual(iframeResult.success, false);
    });
  });
});
