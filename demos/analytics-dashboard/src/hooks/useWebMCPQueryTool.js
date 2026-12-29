/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { useWebMCP } from "use-webmcp-tool";

/**
 * Registers the WebMCP query tool for server logs filtering and visualisation.
 * @param {React.RefObject<function>} executeQueryRef - A ref object holding the latest executeQuery callback.
 */
export default function useWebMCPQueryTool(executeQueryRef) {
  useWebMCP({
    name: "query",
    description:
      "Query the server logs, applying all filters and visualization in one atomic call so no stale state carries over from a previous query. Omit optional filter parameters to leave them unfiltered; resolve relative dates (e.g. 'last week', 'yesterday') to YYYY-MM-DD before calling.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["200", "201", "301", "304", "401", "403", "404", "500"],
          description: "HTTP status filter. Omit for no filter.",
        },
        method: {
          type: "string",
          enum: ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"],
          description: "HTTP method filter. Omit for no filter.",
        },
        pathSearch: {
          type: "string",
          description: "URL path substring filter. Omit for no filter.",
        },
        dateFrom: {
          type: "string",
          description: "Start date YYYY-MM-DD. Omit for no lower bound.",
        },
        dateTo: {
          type: "string",
          description: "End date YYYY-MM-DD. Omit for no upper bound.",
        },
        groupBy: {
          type: "string",
          enum: [
            "date",
            "status",
            "method",
            "path",
            "country",
            "user_agent",
          ],
          description: "Dimension to group results by.",
        },
        measure: {
          type: "string",
          enum: ["count", "bytes", "unique_ips"],
          description:
            "Metric to compute: count (requests), bytes (bandwidth), or unique_ips.",
        },
        chartType: {
          type: "string",
          enum: ["line", "bar_vertical", "bar_horizontal", "table"],
          description:
            "Chart type. Use line for trends over time (best with groupBy=date). Use table for raw rows (groupBy/measure ignored).",
        },
      },
      required: ["groupBy", "measure", "chartType"],
    },
    outputSchema: {
      type: "object",
      properties: {
        content: {
          type: "array",
          items: {
            type: "object",
            properties: {
              type: { type: "string", enum: ["text"] },
              text: { type: "string" },
            },
            required: ["type", "text"],
          },
        },
      },
      required: ["content"],
    },
    execute: (params) => executeQueryRef.current(params),
  });
}
