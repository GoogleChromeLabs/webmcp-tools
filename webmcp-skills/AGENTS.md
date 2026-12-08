<!--
Copyright 2026 Google LLC
SPDX-License-Identifier: Apache-2.0
-->

# webmcp-skills — Domain Guidelines

- **Client-Side Boundary**: WebMCP runs client-side in the browser tab on `document.modelContext` (never `navigator.modelContext`, never backend stdio/SSE MCP).
- **Tool-Author Persona Only**: Skills target a web developer's coding assistant authoring page tools (`document.modelContext` / `<form toolname>`), never the consuming in-browser agent's runtime behavior or conditions a page cannot observe.
- **Natural Developer Eval Prompts**: Write eval `prompt` fields like real developer requests—do not inject skill jargon (e.g. `"client-side WebMCP"`, `"consequentialHint"`) into prompts to coach the baseline. Each new eval case should individually demonstrate positive `with_skill > without_skill` lift (avoid cases where `without_skill` already passes at 100%).
- **Single Canonical Home & Concrete Cues**: State each rule once in its owning `references/*.md` rather than repeating caveats across guides. Preserve concrete code/schema tokens in `SKILL.md` unless replaced by equally concrete cues.
- **PR Benchmark Transparency**: For PRs modifying `skills/`, include the full comparative benchmark table (`npm test` / `npm run eval:full`) and re-verify noisy single-trial failures with `--runs 3`.
