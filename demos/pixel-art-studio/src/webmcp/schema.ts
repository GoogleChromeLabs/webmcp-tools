/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/** Shared JSON Schema fragments so every tool describes common params identically. */
import type { JsonSchema, ToolInput } from "./types";

// `defaultValue` becomes the JSON Schema `default`: the value a tool uses when the agent omits
// the parameter. Descriptions then explain what a value means, not which value is the default.
export const int = (
  description: string,
  minimum?: number,
  maximum?: number,
  defaultValue?: number,
): JsonSchema => ({
  type: "integer",
  description,
  ...(minimum !== undefined && { minimum }),
  ...(maximum !== undefined && { maximum }),
  ...(defaultValue !== undefined && { default: defaultValue }),
});
export const bool = (description: string, defaultValue?: boolean): JsonSchema => ({
  type: "boolean",
  description,
  ...(defaultValue !== undefined && { default: defaultValue }),
});
export const str = (description: string, defaultValue?: string): JsonSchema => ({
  type: "string",
  description,
  ...(defaultValue !== undefined && { default: defaultValue }),
});
export const oneOf = <T extends string | number>(
  values: readonly T[],
  description: string,
  defaultValue?: T,
): JsonSchema => ({
  type: typeof values[0] === "number" ? "integer" : "string",
  enum: [...values],
  description,
  ...(defaultValue !== undefined && { default: defaultValue }),
});

export const LAYER = str(
  'Target layer: id (e.g. "L2"), name, or 0-based index as a string. Defaults to the active layer.',
);
export const COLOR = str(
  'Color: "#rrggbb", any CSS color, a palette index or char from get_canvas_info, or "transparent" to erase. Default: the primary color.',
);
export const COLOR_LIST = (description: string, minItems?: number): JsonSchema => ({
  type: "array",
  items: { type: "string" },
  description,
  ...(minItems !== undefined && { minItems }),
});
export const RECT = {
  x: int("Left edge in pixels (0 = left)."),
  y: int("Top edge in pixels (0 = top)."),
  width: int("Width in pixels.", 1),
  height: int("Height in pixels.", 1),
};
export const REGION: JsonSchema = {
  type: "object",
  description:
    "Rectangle in pixel coordinates. If omitted, the current selection is used, else the whole canvas.",
  properties: RECT,
  required: ["x", "y", "width", "height"],
};
export const DITHER = oneOf(
  ["none", "bayer2", "bayer4", "bayer8"],
  "Ordered (Bayer) dithering matrix used to blend between color stops.",
  "bayer4",
);
export const DIRECTION = oneOf(
  ["vertical", "horizontal", "diagonal", "diagonal-up", "radial"],
  "Gradient direction. vertical = first color at top.",
  "vertical",
);
export const FILLED = bool("Fill the shape (true) or draw only its outline (false).", true);
export const ROWS: JsonSchema = {
  type: "array",
  items: { type: "string" },
  description:
    'One string per pixel row, top to bottom, all the same length. Each char is a palette char or a legend char; "." = unchanged, "~" = erase.',
};
export const LEGEND: JsonSchema = {
  type: "object",
  additionalProperties: { type: "string" },
  description:
    'Optional extra char → color map (e.g. {"P":"#ff77a8"}) overriding palette chars for this call.',
};
export const STEPS = int("How many steps.", 1, 50, 1);

export const ERROR_RESULT: JsonSchema = {
  type: "object",
  properties: {
    ok: { type: "boolean", const: false },
    error: { type: "string", description: "Error message explaining why the tool call failed." },
  },
  required: ["ok", "error"],
  additionalProperties: false,
};

/** Wrap a tool's success output schema with the runtime's `{ ok: false, error }` failure shape. */
export const withError = (success: JsonSchema): JsonSchema => ({
  oneOf: [success, ERROR_RESULT],
});

/** Schema for a standard `{ ok: true, ... }` tool response, including runtime error fallback. */
export const okResult = (
  properties: Record<string, JsonSchema> = {},
  required: string[] = [],
): JsonSchema =>
  withError({
    type: "object",
    properties: {
      ok: { type: "boolean", const: true },
      ...properties,
    },
    required: ["ok", ...required],
    additionalProperties: false,
  });

export const CHANGED_RESULT = okResult(
  { changed: { type: "integer", minimum: 0, description: "Number of pixels modified." } },
  ["changed"],
);

export const PALETTE_LIST: JsonSchema = {
  type: "array",
  description: "Palette entries in order; index maps to paint char.",
  items: {
    type: "object",
    properties: {
      index: { type: "integer", minimum: 0 },
      char: { type: "string" },
      hex: { type: "string" },
    },
    required: ["index", "char", "hex"],
    additionalProperties: false,
  },
};

export const LAYERS_LIST: JsonSchema = {
  type: "array",
  description: "Layers from bottom (index 0) to top.",
  items: {
    type: "object",
    properties: {
      index: { type: "integer", minimum: 0 },
      id: { type: "string" },
      name: { type: "string" },
      visible: { type: "boolean" },
      opacity: { type: "number", minimum: 0, maximum: 1 },
      active: { type: "boolean" },
      filled_pixels: { type: "integer", minimum: 0 },
    },
    required: ["index", "id", "name", "visible", "opacity", "active", "filled_pixels"],
    additionalProperties: false,
  },
};

export const SELECTION_INFO: JsonSchema = {
  type: ["object", "null"],
  description: "Active rectangular or lasso selection, or null when nothing is selected.",
  properties: {
    kind: { type: "string", enum: ["rect", "lasso"] },
    x: { type: "integer" },
    y: { type: "integer" },
    width: { type: "integer", minimum: 0 },
    height: { type: "integer", minimum: 0 },
    pixel_count: { type: "integer", minimum: 0 },
    mask_rows: {
      type: "array",
      items: { type: "string" },
      description: 'Present for lasso selections: "#" = inside selection, "." = outside.',
    },
    mask_legend: {
      type: "string",
      description: "Legend for mask_rows (present for lasso selections).",
    },
  },
  required: ["kind", "x", "y", "width", "height", "pixel_count"],
  additionalProperties: false,
};

/** Throws a descriptive, agent-actionable error when integer params are missing. */
export function requireInts(input: ToolInput, keys: string[]): void {
  const bad = keys.filter(
    (k) => input[k] === null || input[k] === "" || !Number.isFinite(Number(input[k])),
  );
  if (bad.length) throw new Error(`Missing or non-numeric parameter(s): ${bad.join(", ")}`);
}

/**
 * Chrome does not check the agent's input against `inputSchema`, so an unknown enum value would
 * reach the tool and quietly fall back to something else. Reject it and list the allowed values.
 */
export function checkEnums(inputSchema: JsonSchema | undefined, input: ToolInput): void {
  const properties = (inputSchema?.properties ?? {}) as Record<string, JsonSchema>;
  for (const [key, property] of Object.entries(properties)) {
    const allowed = property.enum as unknown[] | undefined;
    if (allowed && input[key] !== undefined && !allowed.includes(input[key]))
      throw new Error(
        `Unknown ${key} ${JSON.stringify(input[key])}. Use one of: ${allowed.join(", ")}.`,
      );
  }
}
