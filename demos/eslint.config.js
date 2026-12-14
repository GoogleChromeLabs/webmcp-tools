/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import webmcp from "@swissspidy/eslint-plugin-webmcp";
import html from "eslint-plugin-html";

const STATIC_DEMOS = [
  "coffee-shop",
  "doors",
  "explainer",
  "french-bistro",
  "order-tracking",
  "page-agent",
  "pizza-maker",
  "real-estate-map",
  "ticket-booking",
];

const STATIC_FILES = STATIC_DEMOS.flatMap((demo) => [
  `${demo}/**/*.js`,
  `${demo}/**/*.html`,
]);

export default [
  {
    ignores: [
      "**/node_modules/**",
      "analytics-dashboard/**",
      "hotel-chain/**",
      "leather-bag/**",
      "pixel-art-studio/**",
      "proxx-lite/**",
      "react-flightsearch/**",
      "shared/**",
      "smart-home/**",
      "sport-shop-angular/**",
      "spreadsheet/**",
      "webmcp-maze/**",
    ],
  },
  {
    ...webmcp.configs.recommended,
    files: STATIC_FILES,
    plugins: {
      ...webmcp.configs.recommended.plugins,
      html,
    },
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
    },
    rules: {
      ...webmcp.configs.recommended.rules,
      // Routine view/catalog navigation and URL query updates intentionally omit
      // consequentialHint per webmcp-skills annotations guidance (and doors/magic.html
      // hits a false positive from nested registerTool callbacks inside cast()).
      "webmcp/navigation-consequential": "off",
    },
  },
];
