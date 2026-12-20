/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { type Game } from "../../game/Game.ts";
import { Direction } from "../../types/index.ts";

/**
 * Creates the `look` MCP tool.
 * Inspects the player's surroundings — reports which directions are open,
 * the player's current position, and whether they are at the exit.
 *
 * @param game - The game orchestrator instance.
 * @returns A {@link WebMCP.ModelContextTool} for inspecting surroundings.
 */
export function createLookTool(game: Game): WebMCP.ModelContextTool {
  return {
    name: "look",
    description:
      "Look around the current cell. Returns the player's position, " +
      "which directions are open, any blockers or collectibles nearby, " +
      "your current inventory, and whether the exit is here.",
    outputSchema: {
      type: "object",
      properties: {
        position: {
          type: "object",
          properties: {
            row: { type: "integer", description: "Current row index." },
            col: { type: "integer", description: "Current column index." },
          },
          required: ["row", "col"],
          additionalProperties: false,
          description: "Player's current cell coordinates.",
        },
        openDirections: {
          type: "array",
          items: {
            type: "string",
            enum: ["north", "south", "east", "west"],
          },
          description:
            "Cardinal directions that are currently open to move into.",
        },
        blockedDirections: {
          type: "object",
          properties: {
            north: {
              type: "string",
              enum: ["door_red", "door_blue", "door_green", "rock"],
            },
            south: {
              type: "string",
              enum: ["door_red", "door_blue", "door_green", "rock"],
            },
            east: {
              type: "string",
              enum: ["door_red", "door_blue", "door_green", "rock"],
            },
            west: {
              type: "string",
              enum: ["door_red", "door_blue", "door_green", "rock"],
            },
          },
          additionalProperties: false,
          description:
            "Map of direction to blocker type for adjacent passages obstructed by a blocker. Omitted when no blockers are adjacent.",
        },
        collectibleHere: {
          oneOf: [
            {
              type: "string",
              enum: ["key_red", "key_blue", "key_green", "dynamite"],
            },
            { type: "null" },
          ],
          description:
            "Collectible item on the current cell, or null if none.",
        },
        inventory: {
          oneOf: [
            {
              type: "string",
              enum: ["key_red", "key_blue", "key_green", "dynamite"],
            },
            { type: "null" },
          ],
          description: "Item currently held by the player, or null if empty.",
        },
        atExit: {
          type: "boolean",
          description: "Whether the player is currently on the exit cell.",
        },
        exitPosition: {
          oneOf: [
            {
              type: "object",
              properties: {
                row: { type: "integer", description: "Exit row index." },
                col: { type: "integer", description: "Exit column index." },
              },
              required: ["row", "col"],
              additionalProperties: false,
            },
            { type: "string" },
          ],
          description:
            "Exit coordinates if revealed, or a message indicating it is still hidden by fog of war.",
        },
        mazeSize: {
          type: "object",
          properties: {
            rows: {
              type: "integer",
              description: "Number of rows in the maze.",
            },
            cols: {
              type: "integer",
              description: "Number of columns in the maze.",
            },
          },
          required: ["rows", "cols"],
          additionalProperties: false,
          description: "Dimensions of the maze.",
        },
        moveCount: {
          type: "integer",
          description: "Total number of moves taken so far.",
        },
      },
      required: [
        "position",
        "openDirections",
        "collectibleHere",
        "inventory",
        "atExit",
        "exitPosition",
        "mazeSize",
        "moveCount",
      ],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    async execute() {
      const pos = game.player.position;
      const openDirections = game.board.openDirections(pos);
      const atExit = game.board.isExit(pos);
      const exitRevealed = game.board.isRevealed(game.board.exit);

      // Check for collectible at current position
      const collectible = game.board.getCollectible(pos);

      // Check each direction for blockers (on passages without walls)
      const blockedDirections: Record<string, string> = {};
      for (const dir of Object.values(Direction)) {
        if (game.board.hasWall(pos, dir)) continue;
        const blocker = game.board.getBlocker(pos, dir);
        if (blocker) {
          blockedDirections[dir] = blocker.type;
        }
      }

      return {
        position: { row: pos.row, col: pos.col },
        openDirections,
        blockedDirections:
          Object.keys(blockedDirections).length > 0
            ? blockedDirections
            : undefined,
        collectibleHere: collectible?.type ?? null,
        inventory: game.player.inventory,
        atExit,
        exitPosition: exitRevealed
          ? { row: game.board.exit.row, col: game.board.exit.col }
          : "unknown — not yet visible through fog of war",
        mazeSize: { rows: game.board.rows, cols: game.board.cols },
        moveCount: game.player.moveCount,
      };
    },
  };
}
