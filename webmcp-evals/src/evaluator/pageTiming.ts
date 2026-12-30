/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Page as BrowserPage } from "puppeteer-core";
import type { ToolCallPageTiming } from "../types/evals.js";

interface PageTimingWindowStart {
  ok: true;
  startTime: number;
  eventCursor: number;
  loafCursor: number;
  toolActivatedCursor: number;
}

/**
 * Marks the start of a tool invocation window on the live page.
 * Returns `undefined` when `page.evaluate` is unavailable or mocked so callers
 * omit missing browser telemetry instead of coercing it to zero.
 */
export async function beginPageTimingWindow(
  page: BrowserPage,
): Promise<PageTimingWindowStart | undefined> {
  if (typeof page.evaluate !== "function") return undefined;
  try {
    const res = await page.evaluate(() => {
      if (typeof performance === "undefined" || typeof document === "undefined") {
        return null;
      }
      const g = globalThis as any;
      if (!g.__webmcpEvalPageTimingInstalled) {
        const supported =
          typeof PerformanceObserver !== "undefined" &&
          Array.isArray(PerformanceObserver.supportedEntryTypes)
            ? PerformanceObserver.supportedEntryTypes
            : [];
        const state: any = {
          eventTimingSupported: supported.includes("event"),
          loafSupported: supported.includes("long-animation-frame"),
          events: [],
          loafs: [],
          toolActivated: [],
        };
        if (state.eventTimingSupported) {
          try {
            const obs = new PerformanceObserver((list) => {
              for (const entry of list.getEntries() as any[]) {
                if (entry.interactionId && entry.interactionId > 0) {
                  state.events.push({
                    name: entry.name,
                    startTime: entry.startTime,
                    duration: entry.duration,
                    interactionId: entry.interactionId,
                  });
                }
              }
            });
            obs.observe({ type: "event", durationThreshold: 16, buffered: false } as any);
          } catch {
            state.eventTimingSupported = false;
          }
        }
        if (state.loafSupported) {
          try {
            const obs = new PerformanceObserver((list) => {
              for (const entry of list.getEntries() as any[]) {
                const invokers = Array.isArray(entry.scripts)
                  ? entry.scripts
                      .map((s: any) => s.invoker)
                      .filter((v: any) => typeof v === "string" && v.length > 0)
                  : [];
                state.loafs.push({
                  startTime: entry.startTime,
                  duration: entry.duration,
                  blockingDuration:
                    typeof entry.blockingDuration === "number" ? entry.blockingDuration : 0,
                  invokers,
                });
              }
            });
            obs.observe({ type: "long-animation-frame", buffered: false } as any);
          } catch {
            state.loafSupported = false;
          }
        }
        const mc = (document as any).modelContext;
        if (mc && typeof mc.addEventListener === "function") {
          try {
            mc.addEventListener("toolactivated", (ev: any) => {
              state.toolActivated.push({
                timeStamp: typeof ev?.timeStamp === "number" ? ev.timeStamp : performance.now(),
                toolName: typeof ev?.toolName === "string" ? ev.toolName : null,
              });
            });
          } catch {
            // Ignore if experimental event listener throws on a build.
          }
        }
        g.__webmcpEvalPageTimingState = state;
        g.__webmcpEvalPageTimingInstalled = true;
      }
      const state = g.__webmcpEvalPageTimingState;
      if (!state) return null;
      return {
        ok: true as const,
        startTime: performance.now(),
        eventCursor: state.events.length,
        loafCursor: state.loafs.length,
        toolActivatedCursor: state.toolActivated.length,
      };
    });
    if (res && typeof res === "object" && (res as PageTimingWindowStart).ok === true) {
      return res as PageTimingWindowStart;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Waits for the next painted animation frame (bounded so background tabs do not hang)
 * and collects page-side Event Timing, LoAF, `ontoolactivated`, and paint-settle
 * timings accumulated during the tool invocation.
 */
export async function finishPageTimingWindow(
  page: BrowserPage,
  windowStart: PageTimingWindowStart | undefined,
  maxPaintWaitMs = 250,
): Promise<ToolCallPageTiming | undefined> {
  if (!windowStart || typeof page.evaluate !== "function") return undefined;
  try {
    const res = await page.evaluate(
      async (start: PageTimingWindowStart, maxWait: number) => {
        const state = (globalThis as any).__webmcpEvalPageTimingState;
        if (!state || typeof performance === "undefined") return null;
        const settledAt = performance.now();
        let paintSettledAt: number | null = null;
        if (typeof requestAnimationFrame === "function") {
          paintSettledAt = await new Promise<number | null>((resolve) => {
            let done = false;
            const timer = setTimeout(() => {
              if (!done) {
                done = true;
                resolve(null);
              }
            }, maxWait);
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                if (!done) {
                  done = true;
                  clearTimeout(timer);
                  resolve(performance.now());
                }
              });
            });
          });
        }
        const events = state.events.slice(start.eventCursor);
        const loafs = state.loafs.slice(start.loafCursor);
        const activations = state.toolActivated.slice(start.toolActivatedCursor);

        const maxEventTimingMs =
          state.eventTimingSupported && events.length > 0
            ? Math.round(Math.max(...events.map((e: any) => Number(e.duration) || 0)) * 10) / 10
            : null;

        const maxLoafDurationMs =
          state.loafSupported && loafs.length > 0
            ? Math.round(Math.max(...loafs.map((l: any) => Number(l.duration) || 0)) * 10) / 10
            : null;
        const totalLoafBlockingMs = state.loafSupported
          ? Math.round(
              loafs.reduce((sum: number, l: any) => sum + (Number(l.blockingDuration) || 0), 0) *
                10,
            ) / 10
          : null;
        const invokerSet = new Set<string>();
        for (const loaf of loafs) {
          for (const inv of loaf.invokers || []) {
            invokerSet.add(inv);
          }
        }
        const lastActivation = activations.length > 0 ? activations[activations.length - 1] : null;
        const toolActivatedDeltaMs =
          lastActivation && typeof lastActivation.timeStamp === "number"
            ? Math.round((lastActivation.timeStamp - settledAt) * 10) / 10
            : null;
        const paintSettleMs =
          paintSettledAt !== null ? Math.round((paintSettledAt - settledAt) * 10) / 10 : null;

        return {
          eventTimingSupported: Boolean(state.eventTimingSupported),
          eventTimingCount: state.eventTimingSupported ? events.length : null,
          maxEventTimingMs,
          loafSupported: Boolean(state.loafSupported),
          loafCount: state.loafSupported ? loafs.length : null,
          maxLoafDurationMs,
          totalLoafBlockingMs,
          loafInvokers: [...invokerSet],
          paintSettleMs,
          toolActivatedDeltaMs,
        };
      },
      windowStart,
      maxPaintWaitMs,
    );
    if (res && typeof res === "object" && "eventTimingSupported" in res) {
      return res as ToolCallPageTiming;
    }
    return undefined;
  } catch {
    return undefined;
  }
}
