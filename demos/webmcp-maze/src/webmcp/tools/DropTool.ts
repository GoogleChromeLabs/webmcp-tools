/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { type Game } from "../../game/Game.ts";
import { collectibleDisplayName } from "../../types/index.ts";

/**
 * Creates the `drop` MCP tool.
 * Drops the currently held item at the player's current cell.
 *
 * @param game - The game orchestrator instance.
 * @returns A {@link WebMCP.ModelContextTool} for dropping items.
 */
export function createDropTool(game: Game): WebMCP.ModelContextTool {
  return {
    name: "drop",
    description:
      "Drop your currently held item at your current location. " +
      "The item will remain on this cell and can be picked up again later.",
    outputSchema: {
      type: "object",
      properties: {
        success: {
          type: "boolean",
          description: "Whether the held item was dropped.",
        },
        item: {
          type: "string",
          enum: ["key_red", "key_blue", "key_green", "dynamite"],
          description: "The item that was dropped on success.",
        },
        message: {
          type: "string",
          description: "Confirmation message on success.",
        },
        position: {
          type: "object",
          properties: {
            row: { type: "integer", description: "Row index where dropped." },
            col: {
              type: "integer",
              description: "Column index where dropped.",
            },
          },
          required: ["row", "col"],
          additionalProperties: false,
          description: "Cell coordinates where the item was dropped.",
        },
        reason: {
          type: "string",
          description: "Explanation when dropping fails.",
        },
      },
      required: ["success"],
      additionalProperties: false,
    },
    async execute() {
      if (game.player.inventory === null) {
        return {
          success: false,
          reason: "You are not carrying any item.",
        };
      }

      const pos = game.player.position;
      if (game.board.getCollectible(pos)) {
        return {
          success: false,
          reason:
            "There is already an item on this cell. Move to an empty cell first.",
        };
      }

      const item = game.player.drop()!;
      game.board.addCollectible({
        type: item,
        position: { ...pos },
      });
      game.renderer.updateCollectibles(game.board);
      game.gameplayState?.updateInventory();

      return {
        success: true,
        item,
        message: `Dropped: ${collectibleDisplayName(item)}`,
        position: { row: pos.row, col: pos.col },
      };
    },
  };
}
