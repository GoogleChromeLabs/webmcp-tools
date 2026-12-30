<!--
Copyright 2026 Google LLC
SPDX-License-Identifier: Apache-2.0
-->

# React WebMCP Patterns with `use-webmcp-tool`

This guide explains how to expose WebMCP tools in React applications using the official Google Chrome Labs package [`use-webmcp-tool`](https://www.npmjs.com/package/use-webmcp-tool).

> **Core Rule**: In React applications, **every imperative WebMCP tool must be registered via `useWebMCP` from `use-webmcp-tool`**. Components should never call `document.modelContext.registerTool` directly or hand-roll `useEffect` + `AbortController` registration lifecycles.

---

## 1. Installation & Environment

```bash
npm install use-webmcp-tool
```

- **Requirements**: React 18+ peer dependency, ESM-only, bundled TypeScript types (`webmcp-types` is included as a dependency of `use-webmcp-tool` v0.3.0+).
- **Direct `document.modelContext` access** (e.g. tests, consumer code): use `webmcp-types` (already installed with `use-webmcp-tool` v0.3.0+) rather than hand-written declarations; see [vanilla-patterns.md](./vanilla-patterns.md) for setup.
- **Next.js & Server Components**: The hook uses React state and lifecycle effects, so components declaring tools must include the `"use client"` directive. During SSR, the hook gracefully feature-detects and returns `{ supported: false, registered: false, error: null }` without throwing.

---

## 2. Core Hook API

```typescript
import { useWebMCP } from 'use-webmcp-tool';

const { supported, registered, error } = useWebMCP<Args, Result>({
  name: 'tool_name',            // string (required, <= 30 chars)
  description: '...',           // string (required, <= 500 chars)
  inputSchema: { ... },         // JSON Schema object (optional)
  outputSchema: { ... },        // JSON Schema object describing the result (optional)
  annotations: { ... },         // { readOnlyHint?, consequentialHint?, untrustedContentHint? } (optional)
  execute: async (args, { signal }) => { }, // (args: Args, options: { signal: AbortSignal }) => Result | Promise<Result> (required)
  enabled: true,                // boolean: register only while true (default: true)
  formatOutput: (result, args) => { }, // (result: Result, args: Args) => unknown
  onError: (error) => { },      // (error: unknown) => void (telemetry hook)
});
```

### Return Values

| Return Field | Description                                                                                                          |
| :----------- | :------------------------------------------------------------------------------------------------------------------- |
| `supported`  | `true` if `document.modelContext` exists in the browser. `false` during SSR and on unsupported browsers.             |
| `registered` | `true` if the tool is actively registered with the browser. `false` if unregistered, unmounted, or `enabled: false`. |
| `error`      | `Error \| null`. Contains registration errors (such as `NotAllowedError` if Permissions Policy denies `tools`).      |

---

## 3. Re-Registration Triggers & Stability Rules

`useWebMCP` tracks registration dependencies via:
`[name, description, JSON.stringify(inputSchema), JSON.stringify(outputSchema), JSON.stringify(annotations), enabled]`

1. **Stable Literals for Schemas**:
   Because `inputSchema`, `outputSchema`, and `annotations` are compared via `JSON.stringify()`, the comparison is **key-order sensitive** (`{ a, b } !== { b, a }`). Keep schema objects hoisted to module scope or declare object properties with consistent key order to prevent registration churn.
2. **Callbacks Handled via Refs**:
   `execute`, `formatOutput`, and `onError` are stored in React refs. Creating new inline arrow functions on every render will **not** trigger re-registration. You can safely close over component state and props.
3. **Never Derive `name` or `description` from Fast-Changing State**:
   Modifying `name` or `description` forces the browser to abort the previous registration and register a new tool, which resets agent tool discovery.

---

## 4. Result Normalization & Error Handling

`useWebMCP` automatically normalizes return values and errors into `use-webmcp-tool`'s `{ content }` result wrapper (note: this `{ content, isError }` shape is a `use-webmcp-tool` library convention—native `document.modelContext.registerTool()` resolves plain JS values directly):

| What `execute` Returns / Throws      | What the Agent Receives                                             |
| :----------------------------------- | :------------------------------------------------------------------ |
| `string`                             | `{ content: [{ type: "text", text }] }`                             |
| `undefined` / `null`                 | `{ content: [] }` (empty success)                                   |
| Object or Array                      | `{ content: [{ type: "text", text: JSON.stringify(val) }] }`        |
| Already `{ content: [...] }`         | Passed through directly without modification                        |
| `throw new Error("actionable text")` | `{ content: [{ type: "text", text: err.message }], isError: true }` |
| Returns an `Error` instance          | Treated identically to throwing (`isError: true`)                   |

> **Critical Rule**: **Throw actionable errors; do NOT return failure objects.**
> Never return `{ status: "error", message: "..." }`. In `useWebMCP`, returning a plain object is interpreted as a successful execution. Throwing an `Error` triggers `onError` telemetry and resolves `{ content: [{ type: "text", text: err.message }], isError: true }`.
>
> _Under the hood_: `useWebMCP` catches the thrown `Error` and **resolves** the tool promise with `isError: true`. This prevents the browser from discarding the error message into a generic `DOMException: OperationError` (as native WebMCP does on unhandled rejections), ensuring the agent receives both the full remediation text and the error flag to self-correct.

---

## 5. Implementation Patterns

### Pattern A: Co-locating Tools with State Owners

Place the hook in the component that owns the results. It unregisters on unmount. Render the request ID on the list to distinguish searches with the same row count. Check for the commit on a timer so a background tab can complete without an animation frame.

```tsx
import React, { useRef, useState } from "react";
import { useWebMCP } from "use-webmcp-tool";

type Flight = { id: string; airline: string };

export function FlightSearch() {
  const [results, setResults] = useState<{ requestId: number; flights: Flight[] }>();
  const latestRequest = useRef(0);
  const resultsList = useRef<HTMLUListElement>(null);

  const { supported, registered } = useWebMCP<{ destination: string; date: string }, string>({
    name: "search_flights",
    description:
      "Finds available flights to a destination. Use when the user wants to see flight options for a trip before choosing one.",
    inputSchema: {
      type: "object",
      properties: {
        destination: {
          type: "string",
          description: "Airport code (e.g. JFK) or city name as the user said it",
        },
        date: {
          type: "string",
          description:
            "Departure date as ISO YYYY-MM-DD or as the user phrased it (e.g. 'next Friday')",
        },
      },
      required: ["destination", "date"],
    },
    annotations: {
      readOnlyHint: true,
    },
    async execute({ destination, date }, { signal }) {
      const requestId = ++latestRequest.current;
      // The API resolves city names and relative dates ("next Friday") so the model never computes them
      const response = await fetch(
        `/api/flights?dest=${encodeURIComponent(destination)}&date=${encodeURIComponent(date)}`,
        { signal },
      );
      if (!response.ok) {
        throw new Error(`Flight search failed (${response.status}). Check airport code or date.`);
      }
      const { results: flights } = await response.json();
      if (requestId !== latestRequest.current) {
        throw new Error("A newer flight search started. Check its results.");
      }
      setResults({ requestId, flights });

      const deadline = performance.now() + 1000;
      while (performance.now() < deadline) {
        signal.throwIfAborted();
        const list = resultsList.current;
        if (
          list?.dataset.requestId === String(requestId) &&
          list.childElementCount === flights.length &&
          list.checkVisibility({ visibilityProperty: true, opacityProperty: true })
        ) {
          return `Found ${list.childElementCount} flights to ${destination} on ${date}.`;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error("Could not confirm these flight results on screen. Run the search again.");
    },
  });

  return (
    <section>
      {supported && (
        <span aria-live="polite">{registered ? "AI Tools Active" : "Connecting..."}</span>
      )}
      {results && (
        <>
          {results.flights.length === 0 && <p>No flights found.</p>}
          <ul ref={resultsList} data-request-id={results.requestId} aria-label="Flight results">
            {results.flights.map((flight) => (
              <li key={flight.id}>{flight.airline}</li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
```

### Pattern B: State-Gated Tools with `enabled`

When a component remains mounted across multiple steps (e.g. a multi-step checkout wizard), use `enabled` to expose tools only during valid states:

```tsx
import { useWebMCP } from "use-webmcp-tool";

export function CheckoutWizard({ currentStep, orderId }) {
  // Tool only available during the 'payment' step
  useWebMCP({
    name: "apply_coupon",
    description:
      "Applies a promotional coupon to the current order. Use when the user provides a discount or promo code during payment.",
    enabled: currentStep === "payment",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "Coupon code" },
      },
      required: ["code"],
    },
    async execute({ code }, { signal }) {
      const result = await applyDiscount(orderId, code, { signal });
      if (!result.success) {
        throw new Error(
          `Coupon "${code}" is invalid or expired. Prompt user for an alternate code.`,
        );
      }
      return `Coupon "${code}" applied. New total: $${result.newTotal}.`;
    },
    onError: (err) => console.warn("Coupon application failed:", err),
  });

  return <div>{/* Checkout Step UI */}</div>;
}
```

### Pattern C: Output Shaping with `formatOutput`

Enforce character budgets (≤ 1.5K characters) and structure output for LLM consumption (use prose-string formatting only on tools that do **not** declare a structured object `outputSchema`; see §6):

```tsx
useWebMCP({
  name: "search_catalog",
  description:
    "Searches the product catalog and returns top matches with prices and stock. Use when the user looks for products by name, type, or feature.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Search keywords or product terms" },
    },
    required: ["query"],
  },
  annotations: { readOnlyHint: true, untrustedContentHint: true },
  async execute({ query }, { signal }) {
    return await searchCatalogApi(query, { signal }); // returns raw database array
  },
  formatOutput: (results) => {
    if (!results || results.length === 0) {
      return "No products found. Suggest broadening search filters.";
    }
    // Limit to top 5 and format as concise lines under 1.5K chars
    return results
      .slice(0, 5)
      .map(
        (p) => `- [${p.id}] ${p.name} ($${p.price}) - ${p.inStock ? "In Stock" : "Out of Stock"}`,
      )
      .join("\n");
  },
});
```

### Pattern D: Polymorphic Tool Consolidation & Concurrent Fetching

When an application manages multiple entity types (e.g. issues, bug reports, epics), do not register granular tools per entity type (`list_issues`, `list_bugs`, `move_issue`, `move_bug`). Instead, register consolidated polymorphic tools that query or mutate across entity types in a single turn using `Promise.all`.

Both tools share one hoisted `ITEM_TYPES` list, so every `type` value that `list_items` returns is valid input for `move_items`. Map those values to API paths inside `execute` rather than exposing path names (e.g. plural `issues`) in one schema and entity names (`issue`) in the other.

```tsx
import React, { useState } from "react";
import { useWebMCP } from "use-webmcp-tool";

// Shared by both schemas: list_items output feeds straight into move_items input
const ITEM_TYPES = ["issue", "bug", "epic"];
const API_PATHS: Record<string, string> = { issue: "issues", bug: "bugs", epic: "epics" };

export function ProjectBoardView() {
  const [items, setItems] = useState<any[]>([]);

  // 1. Consolidated polymorphic query tool
  useWebMCP({
    name: "list_items",
    description:
      "Finds issues, bug reports, and epics in the project tracker. Use when the user wants to locate, review, or pick items before acting on them.",
    inputSchema: {
      type: "object",
      properties: {
        types: {
          type: "array",
          items: { type: "string", enum: ITEM_TYPES },
          description: "Entity types to query. Defaults to all types if omitted.",
        },
        query: {
          type: "string",
          description: "Natural language keyword query to search across titles and descriptions.",
        },
        page: {
          type: "integer",
          description: "Page number for pagination (starts at 1).",
        },
      },
    },
    outputSchema: {
      type: "object",
      properties: {
        total_found: { type: "integer" },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Item identifier passed to move_items" },
              type: { type: "string", enum: ITEM_TYPES },
              title: { type: "string" },
            },
            required: ["id", "type", "title"],
          },
        },
      },
      required: ["total_found", "items"],
    },
    annotations: {
      readOnlyHint: true,
      untrustedContentHint: true,
    },
    async execute({ types = ITEM_TYPES, query = "", page = 1 }, { signal }) {
      // Execute sub-queries concurrently with Promise.all to avoid multi-turn roundtrips
      const fetchers = types.map(async (type) => {
        const params = new URLSearchParams({ q: query, page: String(page), limit: "10" });
        const res = await fetch(`/api/${API_PATHS[type]}?${params}`, { signal });
        if (!res.ok) throw new Error(`Failed to fetch ${type} items (${res.status})`);
        const data = await res.json();
        return data.items.map((item: any) => ({ ...item, type }));
      });

      const resultsPerType = await Promise.all(fetchers);
      const combined = resultsPerType.flat();

      // Synchronize React state
      setItems(combined);

      // Output formatted within the 1,500 char budget
      return {
        total_found: combined.length,
        items: combined.slice(0, 10).map((i) => ({
          id: i.id,
          type: i.type,
          title: i.title,
        })),
      };
    },
  });

  // 2. Consolidated polymorphic batch mutation tool
  useWebMCP({
    name: "move_items",
    description:
      "Moves one or more issues, bug reports, or epics to another sprint or milestone in a single call. Use when the user asks to triage or reassign items.",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              type: { type: "string", enum: ITEM_TYPES },
              id: { type: "string", description: "Item identifier" },
            },
            required: ["type", "id"],
          },
          description: "Array of items to move.",
        },
        target_sprint_id: {
          type: "string",
          description: "Target destination sprint or milestone ID.",
        },
      },
      required: ["items", "target_sprint_id"],
    },
    annotations: {
      consequentialHint: true,
    },
    async execute({ items, target_sprint_id }, { signal }) {
      const response = await fetch("/api/batch-move", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items, targetSprintId: target_sprint_id }),
        signal,
      });

      if (!response.ok) {
        throw new Error(
          `Batch move failed: ${response.statusText}. Verify item IDs and target sprint.`,
        );
      }

      return `Successfully moved ${items.length} items to sprint "${target_sprint_id}".`;
    },
  });

  return <div>{/* Project Board UI */}</div>;
}
```

---

## 6. `use-webmcp-tool` v0.3.0 Notes & Gotchas

1. **Forward the Cancellation `{ signal }` in `execute`**:
   `use-webmcp-tool` v0.3.0+ forwards the second `{ signal }` argument (`options: { signal: AbortSignal }`) from `document.modelContext.registerTool` to `execute(args, { signal })`. Always forward `{ signal }` to `fetch()` and abortable async operations so agent or user cancellations abort in-flight requests immediately.
2. **`consequentialHint` TypeScript Typing**:
   `use-webmcp-tool` v0.3.0+ includes `webmcp-types@^0.1.7` as a dependency, whose `WebMCP.ToolAnnotations` includes `consequentialHint?: boolean`—do **not** cast `annotations` with `as any`. If `consequentialHint` fails to typecheck, the project likely has an older `webmcp-types` (`< 0.1.7`), `use-webmcp-tool` (`< 0.3.0`), or a custom global `WebMCP` declaration shadowing it; upgrade dependencies or remove the custom declaration rather than casting.
3. **`title` and `exposedTo`**:
   The hook currently does not expose `title` or cross-origin `exposedTo` options. For tools requiring cross-origin exposure, register them directly with `document.modelContext.registerTool` inside a custom `useEffect`.
4. **`outputSchema` & `formatOutput` Conformance**:
   - `useWebMCP` passes `outputSchema` through to `document.modelContext.registerTool` and content-compares it via `JSON.stringify()` alongside `inputSchema` so identical inline literals do not trigger re-registration. Declare `outputSchema` selectively on consolidated read or chaining tools (`list_items`), omitting it on narrow reads/transforms and mutations (`move_items`).
   - Because `useWebMCP` catches thrown `Error`s and resolves `{ content: [{ type: "text", text: err.message }], isError: true }`, React `useWebMCP` tools declare only the **success** schema in `outputSchema`—do not wrap `useWebMCP` `outputSchema` in a `oneOf` `{ error }` branch.
   - Never pair a structured `outputSchema` (e.g. `type: "object"` or `type: "array"`) with a `formatOutput` callback that converts structured data into prose strings (e.g. `` `Found ${rows.length} flights` ``), or return a bare array from `execute()` when `outputSchema` declares an object wrapper like `{ result: [...] }` (or vice versa): agents validate outputs against `outputSchema` and may reject drifted or stringified prose payloads (see [tool-design.md § Output Schemas](./tool-design.md#7-output-schemas-outputschema)).

---

## 7. Deterministic Unit Testing (Vitest + React Testing Library)

Run this example in Vitest Browser Mode so the result list has browser layout.

```tsx
import { render, screen } from "@testing-library/react";
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { FlightSearch } from "./FlightSearch";

describe("FlightSearch WebMCP Integration", () => {
  beforeEach(() => {
    // Mock document.modelContext
    Object.defineProperty(document, "modelContext", {
      configurable: true,
      value: { registerTool: vi.fn().mockResolvedValue(undefined) },
    });
  });

  afterEach(() => {
    delete (document as any).modelContext;
    vi.restoreAllMocks();
  });

  it("registers tool on mount and executes successfully", async () => {
    // Mock successful API fetch response
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      json: async () => ({ results: [{ id: "1", airline: "SkyAir", price: 299 }] }),
    } as any);

    render(<FlightSearch />);

    expect(document.modelContext.registerTool).toHaveBeenCalledTimes(1);
    const [tool, options] = (document.modelContext.registerTool as any).mock.calls[0];

    expect(tool.name).toBe("search_flights");
    expect(options.signal).toBeInstanceOf(AbortSignal);

    // Test tool execution directly (pass an AbortSignal in the second argument)
    const { signal } = new AbortController();
    const result = await tool.execute({ destination: "JFK", date: "2026-10-15" }, { signal });
    expect(result).toHaveProperty("content");
    expect(result.isError).toBeFalsy();
    expect(screen.getByRole("listitem").textContent).toBe("SkyAir");
  });

  it("reports actionable errors when execution fails", async () => {
    // Simulate failing fetch
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({ ok: false, status: 404 } as any);

    render(<FlightSearch />);
    const [tool] = (document.modelContext.registerTool as any).mock.calls[0];

    const { signal } = new AbortController();
    const result = await tool.execute({ destination: "INVALID", date: "2026-10-15" }, { signal });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Flight search failed");
  });
});
```
