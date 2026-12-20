/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { type Game } from "../../game/Game.ts";
import { Direction, blockerDisplayName } from "../../types/index.ts";

/** Valid direction strings accepted by the move tool input. */
const VALID_DIRECTIONS = new Set(Object.values(Direction));

/**
 * Creates the `move` MCP tool.
 * Moves the player one cell in a cardinal direction if the path is clear.
 *
 * @param game - The game orchestrator instance.
 * @returns A {@link WebMCP.ModelContextTool} for player movement.
 */
export function createMoveTool(game: Game) {
  const inputSchema = {
    type: "object",
    properties: {
      direction: {
        type: "string",
        enum: ["north", "south", "east", "west"],
        description: "The direction to move.",
      },
    },
    required: ["direction"],
  } as const;

  const outputSchema = {
    type: "object",
    properties: {
      success: {
        type: "boolean",
        description: "Whether the player moved successfully.",
      },
      position: {
        type: "object",
        properties: {
          row: { type: "integer", description: "New row index." },
          col: { type: "integer", description: "New column index." },
        },
        required: ["row", "col"],
        additionalProperties: false,
        description: "Player's new coordinates when the move succeeds.",
      },
      atExit: {
        type: "boolean",
        description: "Whether the player reached the exit cell.",
      },
      moveCount: {
        type: "integer",
        description: "Total number of moves taken so far.",
      },
      reason: {
        type: "string",
        description: "Explanation when the move fails.",
      },
      blocker: {
        type: "string",
        enum: ["door_red", "door_blue", "door_green", "rock"],
        description: "Type of blocker obstructing the passage, if applicable.",
      },
    },
    required: ["success"],
    additionalProperties: false,
  } as const;

  return {
    name: "move",
    description:
      "Move the player one cell in a cardinal direction (north, south, east, west). " +
      "Returns success or failure with a reason.",
    inputSchema,
    outputSchema,
    async execute(input) {
      const dir = input.direction;

      if (!VALID_DIRECTIONS.has(dir as Direction)) {
        return {
          success: false,
          reason: `Invalid direction: "${dir}". Use north, south, east, or west.`,
        };
      }

      const moved = game.player.move(dir as Direction, game.board);

      if (moved) {
        await game.renderer.animatePlayerMove(game.player.position);
        game.board.revealFrom(game.player.position);
        game.renderer.updateFog(game.board);
        game.gameplayState?.updateMoveCount(game.player.moveCount);
        game.gameplayState?.updateExploredCount();

        const atExit = game.board.isExit(game.player.position);
        return {
          success: true,
          position: {
            row: game.player.position.row,
            col: game.player.position.col,
          },
          atExit,
          moveCount: game.player.moveCount,
        };
      }

      // Check if blocked by a blocker (not a wall)
      const blocker = game.board.getBlocker(
        game.player.position,
        dir as Direction,
      );
      if (blocker) {
        return {
          success: false,
          reason: `A ${blockerDisplayName(blocker.type)} blocks the ${dir} direction. Use an item to clear it.`,
          blocker: blocker.type,
        };
      }

      return {
        success: false,
        reason: `There is a wall blocking the ${dir} direction.`,
      };
    },
  } satisfies WebMCP.ModelContextToolFromSchema<typeof inputSchema>;
}
