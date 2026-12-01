# Tool-Count Scaling Evaluation (`#422`)

This document summarizes a multi-model tool-count scaling evaluation run using `webmcp-evals local` against the near-duplicate retail dataset in [`examples/tool-scaling/`](../examples/tool-scaling/).

## Setup

- **Schemas:** `schema-n10.json`, `schema-n25.json`, `schema-n50.json`, `schema-n100.json` ($N \in \{10, 25, 50, 100\}$), containing 100 distinct retail, fulfillment, and storefront tools with overlapping verbs and **no skip-hint descriptions**.
- **Eval suite (`evals.json`):** 15 cases per run (`--runs 1`), separated into:
  - **10 positive tool-selection cases** (natural phrasing without echoing tool names)
  - **5 abstention (`expectedCall: null`) cases** (out-of-scope requests: weather, translation, currency conversion, Python coding, geography)
- **Backends compared (note on comparability):**
  - `gemini-3.5-flash-lite` was run with `-b gemini` (**single-step** `generateContent`, paced via `WEBMCP_EVALS_CASE_DELAY_MS=4500` to stay under the free-tier 15 RPM limit).
  - `openai:openai/gpt-oss-120b` was run with `-b vercel` (**multi-step** agent loop via Groq's OpenAI-compatible endpoint). Because `-b vercel` continues after `{}` mock tool responses, it can emit extra follow-up tool calls; `-b gemini` and `-b vercel` numbers should not be compared as identical single-step setups.

## Results

| Model (Backend)                    |   N | Selection (Cases) | Extra Calls | Abstention (Cases) |   Errors | Total Duration | Total Tokens (In / Out) |
| ---------------------------------- | --: | ----------------- | ----------: | ------------------ | -------: | -------------: | ----------------------- |
| `gemini-3.5-flash-lite` (`gemini`) |  10 | 10/10 (100%)      |           0 | 5/5 (100%)         |        0 |      15,385 ms | 12,807 (12,115 / 692)   |
| `gemini-3.5-flash-lite` (`gemini`) |  25 | 10/10 (100%)      |           0 | 5/5 (100%)         |        0 |      17,665 ms | 27,109 (26,395 / 714)   |
| `gemini-3.5-flash-lite` (`gemini`) |  50 | 10/10 (100%)      |           0 | 5/5 (100%)         |        0 |      22,338 ms | 47,683 (46,930 / 753)   |
| `gemini-3.5-flash-lite` (`gemini`) | 100 | 10/10 (100%)      |           0 | 5/5 (100%)         |        0 |      25,287 ms | 89,905 (89,170 / 735)   |
| `openai/gpt-oss-120b` (`vercel`)   |  10 | 6/10 (60%)        |          11 | 5/5 (100%)         |        0 |      80,747 ms | 26,105 (22,053 / 4,052) |
| `openai/gpt-oss-120b` (`vercel`)   |  25 | 7/10 (70%)        |          11 | 5/5 (100%)         |        0 |     188,562 ms | 43,944 (39,711 / 4,233) |
| `openai/gpt-oss-120b` (`vercel`)   |  50 | 5/10 (50%)        |          15 | 4/4 (100%)         |  1 (TPM) |     270,134 ms | 76,542 (71,556 / 4,986) |
| `openai/gpt-oss-120b` (`vercel`)   | 100 | _excluded_        |           — | _excluded_         | 14 (TPD) |              — | —                       |

Notes:

- At $N=50$, `openai/gpt-oss-120b` hit 1 Groq TPM rate-limit error on the 5th abstention case (4/4 completed cases passed).
- At $N=100$, `openai/gpt-oss-120b` hit Groq's 200,000 tokens-per-day (TPD) cap on 14/15 cases, so that row is excluded.
- Results are from `--runs 1` (15 cases/run); small percentage shifts (e.g., 6/10 vs 7/10) reflect single-run variance.

## Key Takeaways

1. **Token cost scales ~7× from $N=10$ to $N=100$:** For `gemini-3.5-flash-lite`, total tokens grew from `12,807` at $N=10$ to `89,905` at $N=100$ (7.0×; input tokens `12,115` → `89,170`, 7.4×). On `openai/gpt-oss-120b` (`vercel`), multi-step follow-up turns already consumed `76,542` tokens by $N=50$.
2. **Clear non-retail abstention held at 100% across completed cases:** When out-of-scope requests have no plausible matching tool in the schema, both `gemini-3.5-flash-lite` ($N=10..100$) and `openai/gpt-oss-120b` ($N=10..50$) abstained on 100% of completed `expectedCall: null` cases.
3. **Why splitting selection, extra calls, and abstention matters:** In multi-step `vercel` runs, `openai/gpt-oss-120b` called the right initial tool but frequently emitted extra follow-up tool calls (11–15 extra calls per 10 positive cases) after `{}` mock responses. Tracking `caseKind` (`selection` vs. `abstention`) and `extraCalls` separately prevents extra positive-case calls from being reported as abstention failures.

## Limitations

- **Abstention is the easy case.** The 5 abstention prompts (weather, translation, currency, Python, geography) are clearly non-retail. They do not test near-miss requests that sound retail but have no matching tool (e.g. "cancel my order"), so 100% abstention here should not be read as robust abstention.
- **Selection checks tool name and a subset of arguments.** Expected `arguments` are partial (e.g. `size` is in the prompt but not asserted), so a pass means the right tool was chosen, not that every argument was extracted.
- **Single run.** `--runs 1` over 10 positive cases means one case moves a rate by 10 points; treat 6/10 vs 7/10 as noise.
- **Steps vs. cases.** The console summary reports "Pass count (steps)"; extra calls add failing steps. The table above reports cases and tracks extra calls separately.

## Reproducing with `webmcp-evals local`

```bash
npm run build
node dist/bin/webmcp-evals.js local \
  -t examples/tool-scaling/schema-n50.json \
  -e examples/tool-scaling/evals.json \
  -m google:gemini-3.5-flash-lite \
  --reporter json
```
