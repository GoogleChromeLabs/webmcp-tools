# Advanced Matchers & Local Eval Features Example

This example demonstrates the argument matchers, trajectory controls, context injection, case-level mocks, and tool annotations supported by `webmcp-evals`.

## What's Covered

- **Argument matchers**:
  - `$contains` on strings and arrays (including nested matchers like `{"$contains": {"$pattern": "(?i)family"}}`)
  - `$gt`, `$gte`, `$lt`, `$lte` on both numbers and ISO date strings (`YYYY-MM-DD`)
  - `$eq` for strict scalar and object equality (rejects extra keys)
  - `$oneOf` matching any listed literal or nested matcher
  - `$not` negating a value or constraint
  - `$exists` asserting property presence (`true`) or absence (`false`)
- **Case-level controls**:
  - `context` (`today` and `page`)
  - `systemPrompt` per-case override
  - `forbiddenTools` safety boundaries (including prompt-injection resistance on `untrustedContentHint` mock output)
  - `matchMode: "prefix"`, `optional: true`, and `maxCalls`
  - `mocks` per-tool fallback responses and per-step `mockOutput` for multi-step `local` trajectories
- **Tool schema annotations**:
  - `readOnlyHint`, `consequentialHint`, and `untrustedContentHint` in `schema.json`

## Running

```bash
# Run all 6 cases concurrently with Gemini via the default multi-step Vercel backend
npx webmcp-evals local \
  -m google:gemini-3.5-flash-lite \
  -t examples/advanced-matchers/schema.json \
  -e examples/advanced-matchers/evals.json \
  -c 3

# Run a single case with --filter
npx webmcp-evals local \
  -m google:gemini-3.5-flash-lite \
  -t examples/advanced-matchers/schema.json \
  -e examples/advanced-matchers/evals.json \
  --filter "Multi-Step Rome"

# Single-turn cases also work with the direct Gemini SDK backend
npx webmcp-evals local \
  -b gemini \
  -m gemini-3.5-flash-lite \
  -t examples/advanced-matchers/schema.json \
  -e examples/advanced-matchers/evals.json \
  --filter "Search Tokyo"
```
