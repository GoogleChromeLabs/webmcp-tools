/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// Opening the side panel on toolbar click lets webmcp-evals attach to a real
// side panel through Puppeteer's Extension.triggerAction().
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((error) => console.error("WebMCP Evals Test Agent: setPanelBehavior failed", error));
