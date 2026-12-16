/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/** Reads the A1 references, columns and colors agents pass, and describes cells in results. */
import {
  cellName,
  columnIndex,
  columnName,
  MAX_COLS,
  MAX_ROWS,
  parseRef,
  qualifiedName,
  rangeCols,
  rangeName,
  rangeRows,
  refRange,
  type Range,
} from "../engine/address.ts";
import { formatValue, type CellFormat } from "../engine/format.ts";
import { NUMBER_FORMATS } from "../engine/input.ts";
import { isError, type Scalar } from "../engine/values.ts";
import {
  CHART_TYPES,
  RULE_CONDITIONS,
  SpreadsheetError,
  type Chart,
  type ConditionalRule,
  type Sheet,
  type Workbook,
} from "../model/workbook.ts";
import type { Target } from "../ui/activity.ts";

/** A cell or range like "B2:D9" or "Sales!B2:D9"; without a sheet name it is on `sheet`. */
export function readRange(wb: Workbook, text: string, sheet: Sheet = wb.active): Target {
  const ref = parseRef(text);
  if (!ref)
    throw new SpreadsheetError(
      `"${text}" isn't a cell or range. Use A1 notation, like B2, B2:D9, A:C or Sales!B2:D9.`,
    );
  const on = ref.sheet === null ? sheet : wb.sheet(ref.sheet);
  const range = refRange(ref, on.rows, on.cols);
  if (range.r2 >= MAX_ROWS || range.c2 >= MAX_COLS)
    throw new SpreadsheetError(
      `"${text}" is outside the sheet. Sheets go up to row ${MAX_ROWS} and column ${columnName(MAX_COLS - 1)}.`,
    );
  return { sheet: on, range };
}

/** Columns like "C", "B:E" or "Sales!B:E". */
export function readColumns(wb: Workbook, text: string): Target {
  const single = /^(.*!)?\$?([A-Za-z]{1,3})$/.exec(text.trim());
  return readRange(wb, single ? `${single[1] ?? ""}${single[2]}:${single[2]}` : text);
}

/** A column letter like "C" as a 0-based index. */
export function readColumn(text: string): number {
  const letters = text.trim();
  if (!/^[A-Za-z]{1,3}$/.test(letters))
    throw new SpreadsheetError(`"${text}" isn't a column. Use letters, like C or AB.`);
  const col = columnIndex(letters);
  if (col >= MAX_COLS)
    throw new SpreadsheetError(
      `Column ${letters.toUpperCase()} is outside the sheet. Columns go up to ${columnName(MAX_COLS - 1)}.`,
    );
  return col;
}

/** A CSS color, or null for "none". */
export function readColor(text: string): string | null {
  const color = text.trim();
  if (color.toLowerCase() === "none") return null;
  if (!CSS.supports("color", color) || /^(inherit|initial|unset|revert|revert-layer)$/i.test(color))
    throw new SpreadsheetError(`"${text}" isn't a color. Use a CSS color, like #4d48d8 or red.`);
  return color;
}

export const where = ({ sheet, range }: Target): string => qualifiedName(sheet.name, range);
export const plural = (n: number, one: string, many = `${one}s`): string =>
  `${n} ${n === 1 ? one : many}`;

/** The most characters a result should take as JSON, about 400 tokens (tool-design.md §1). */
export const OUTPUT_BUDGET = 1500;
export const jsonLength = (value: object): number => JSON.stringify(value).length;

/**
 * For tools whose results can hold text that people typed, pasted or imported: cell values, chart
 * titles, rule criteria, and sheet names, which people also choose (or an imported file's name
 * sets). Every tool except undo_spreadsheet_action and redo_spreadsheet_action can return a sheet name, so every other tool sets it.
 */
export const RETURNS_CONTENT: WebMCP.ToolAnnotations = { untrustedContentHint: true };

/** A chart with the same names add_chart takes. */
export const chartInfo = (chart: Chart) => ({
  id: chart.id,
  type: chart.type,
  title: chart.title,
  range: rangeName(chart.range),
  position: cellName(chart.anchor.row, chart.anchor.col),
  width: chart.width,
  height: chart.height,
  header_row: chart.headerRow,
  label_column: chart.labelColumn,
});

/** A conditional format rule with the same names add_conditional_format takes. */
export const ruleInfo = (rule: ConditionalRule) => ({
  id: rule.id,
  range: rangeName(rule.range),
  condition: rule.condition,
  value: rule.value,
  value2: rule.value2,
  formula: rule.formula,
  text_color: rule.style?.color,
  fill_color: rule.style?.fill,
  bold: rule.style?.bold,
  italic: rule.style?.italic,
  strikethrough: rule.style?.strike,
  min_color: rule.scale?.min,
  max_color: rule.scale?.max,
});

/** A cell's value for agents: errors as their code, dates and times as the text they show, numbers to 15 digits. */
export function plainValue(wb: Workbook, sheet: Sheet, row: number, col: number): Scalar {
  const value = wb.value(sheet, row, col);
  if (isError(value)) return value.code;
  if (typeof value !== "number") return value;
  const fmt = wb.cell(sheet, row, col)?.fmt;
  const dated = fmt?.numFmt === "date" || fmt?.numFmt === "time" || fmt?.numFmt === "datetime";
  return dated ? formatValue(value, fmt) : Number(value.toPrecision(15));
}

/** A cell format with the same names format_cells takes. */
export function formatInfo(fmt: CellFormat): Record<string, unknown> {
  const { bold, italic, underline, strike, color, fill, align, numFmt, decimals, currency } = fmt;
  const info = {
    bold,
    italic,
    underline,
    strikethrough: strike,
    text_color: color,
    fill_color: fill,
    align,
    number_format: numFmt,
    decimals,
    currency,
  };
  return Object.fromEntries(Object.entries(info).filter(([, value]) => value !== undefined));
}

/** One row of a range: values left to right, plus formulas, formula errors and formats by cell. */
interface RowRead {
  values: Scalar[];
  formulas: [string, string][];
  errors: [string, string][];
  formats: [string, Record<string, unknown>][];
}

function readRow(wb: Workbook, sheet: Sheet, r: number, range: Range, withFormats: boolean) {
  const row: RowRead = { values: [], formulas: [], errors: [], formats: [] };
  for (let c = range.c1; c <= range.c2; c++) {
    const [cell, value, name] = [wb.cell(sheet, r, c), wb.value(sheet, r, c), cellName(r, c)];
    row.values.push(plainValue(wb, sheet, r, c));
    if (cell?.f) row.formulas.push([name, cell.f]);
    if (isError(value)) row.errors.push([name, value.message]);
    if (withFormats && cell?.fmt) row.formats.push([name, formatInfo(cell.fmt)]);
  }
  return row;
}

const byCell = <T>(entries: [string, T][]) =>
  entries.length ? Object.fromEntries(entries) : undefined;

const joinRows = (rows: readonly RowRead[]) => ({
  values: rows.map((row) => row.values),
  formulas: byCell(rows.flatMap((row) => row.formulas)),
  formula_errors: byCell(rows.flatMap((row) => row.errors)),
  formats: byCell(rows.flatMap((row) => row.formats)),
});

/** Values row by row, plus formulas, formula errors and (when asked) formats by cell. */
export function readCells(
  wb: Workbook,
  sheet: Sheet,
  range: Range,
  withFormats = false,
): Record<string, unknown> {
  const rows: RowRead[] = [];
  for (let r = range.r1; r <= range.r2; r++) rows.push(readRow(wb, sheet, r, range, withFormats));
  return joinRows(rows);
}

/** A read's result for the agent, and the cells it holds. */
export interface Page {
  result: Record<string, unknown>;
  read: Target;
}

/**
 * Reads whole rows from the top of a range, as many as fit in `budget` characters and at least
 * one. When rows are left, the result says `truncated: true` and gives `next_range` to read next.
 */
export function readPage(
  wb: Workbook,
  { sheet, range }: Target,
  withFormats = false,
  budget = OUTPUT_BUDGET,
): Page {
  const rows: RowRead[] = [];
  /** The page of the rows read so far, which end at row r2. */
  const page = (r2: number): Page => {
    const read = { sheet, range: { ...range, r2 } };
    const more = r2 < range.r2 && {
      truncated: true,
      next_range: where({ sheet, range: { ...range, r1: r2 + 1 } }),
    };
    return { result: { range: where(read), ...joinRows(rows), ...more }, read };
  };
  rows.push(readRow(wb, sheet, range.r1, range, withFormats));
  let fits = page(range.r1);
  for (let r = range.r1 + 1; r <= range.r2; r++) {
    rows.push(readRow(wb, sheet, r, range, withFormats));
    const next = page(r);
    if (jsonLength(next.result) > budget) break;
    fits = next;
  }
  return fits;
}

/** What a write returns: where it landed, the values when there are few, and any formula errors. */
export function written(wb: Workbook, target: Target): Record<string, unknown> {
  const { values, formula_errors } = readCells(wb, target.sheet, target.range);
  const small = rangeRows(target.range) * rangeCols(target.range) <= 100;
  return { range: where(target), values: small ? values : undefined, formula_errors };
}

// ---------- shared output schemas ----------

export const SCALAR_SCHEMA = { type: ["string", "number", "boolean", "null"] } as const;

export const VALUES_SCHEMA = {
  type: "array",
  description: "Cell values row by row; null is an empty cell.",
  items: { type: "array", items: SCALAR_SCHEMA },
} as const;

export const STRING_MAP_SCHEMA = {
  type: "object",
  additionalProperties: { type: "string" },
} as const;

export const FORMAT_INFO_SCHEMA = {
  type: "object",
  properties: {
    bold: { type: "boolean" },
    italic: { type: "boolean" },
    underline: { type: "boolean" },
    strikethrough: { type: "boolean" },
    text_color: { type: "string" },
    fill_color: { type: "string" },
    align: { type: "string", enum: ["left", "center", "right"] },
    number_format: { type: "string", enum: NUMBER_FORMATS },
    decimals: { type: "integer" },
    currency: { type: "string" },
  },
} as const;

export const CHART_INFO_PROPERTIES = {
  id: { type: "string" },
  type: { type: "string", enum: CHART_TYPES },
  title: { type: "string" },
  range: { type: "string" },
  position: { type: "string" },
  width: { type: "integer" },
  height: { type: "integer" },
  header_row: { type: "boolean" },
  label_column: { type: "boolean" },
} as const;

export const CHART_INFO_REQUIRED = [
  "id",
  "type",
  "title",
  "range",
  "position",
  "width",
  "height",
  "header_row",
  "label_column",
] as const;

export const CHART_INFO_SCHEMA = {
  type: "object",
  properties: CHART_INFO_PROPERTIES,
  required: CHART_INFO_REQUIRED,
} as const;

export const RULE_INFO_PROPERTIES = {
  id: { type: "string" },
  range: { type: "string" },
  condition: { type: "string", enum: RULE_CONDITIONS },
  value: { type: ["number", "string"] },
  value2: { type: "number" },
  formula: { type: "string" },
  text_color: { type: "string" },
  fill_color: { type: "string" },
  bold: { type: "boolean" },
  italic: { type: "boolean" },
  strikethrough: { type: "boolean" },
  min_color: { type: "string" },
  max_color: { type: "string" },
} as const;

export const RULE_INFO_REQUIRED = ["id", "range", "condition"] as const;

export const RULE_INFO_SCHEMA = {
  type: "object",
  properties: RULE_INFO_PROPERTIES,
  required: RULE_INFO_REQUIRED,
} as const;

export const WRITTEN_SCHEMA = {
  type: "object",
  properties: {
    range: { type: "string" },
    values: VALUES_SCHEMA,
    formula_errors: STRING_MAP_SCHEMA,
  },
  required: ["range"],
} as const;

export const SHEET_ERROR_DETAILS = {
  sheets: { type: "array", items: { type: "string" } },
} as const;

export const outputWithError = (
  success: object,
  extraErrorProperties?: Record<string, object>,
): object => ({
  oneOf: [
    success,
    {
      type: "object",
      properties: {
        error: { type: "string" },
        ...extraErrorProperties,
      },
      required: ["error"],
    },
  ],
});
