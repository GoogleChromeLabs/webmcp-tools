# WebMCP Evals (`webmcp-evals`)

> [!WARNING]
> `webmcp-evals` is experimental tooling for evaluating WebMCP schema definitions, tool calling, and agentic workflows.

A TypeScript evaluation framework and CLI for testing a website's WebMCP tools (`document.modelContext` and declarative `<form toolname>`) with LLM agents: a built-in agent or a Chrome extension agent.

## Features

- **CLI Interface**: Built with `commander` providing `local`, `browser`, `smoke`, `simulate`, and `analyze` commands.
- **Execution Modes**:
  - **`local`**: Runs evaluations against static JSON tool schema definition files.
  - **`browser`**: Runs live evaluations against WebMCP tools exposed on web pages via Puppeteer, with the built-in agent or a Chrome extension agent (`--extension`).
  - **`smoke`**: Executes concrete expected tool calls against a live page without an LLM or API key.
  - **`simulate`**: Lets a simulated user converse with an agent (built-in or `--extension`) on a live page, then checks the final DOM, an optional LLM judge, or both.
- **Model Providers**: Powered by the AI SDK; supports Google Gemini (default or `google:`), OpenAI (`openai:`), Anthropic (`anthropic:`), and local Ollama (`ollama:`) via `--model` prefixes.
- **Reporters**: Supports `console`, `json`, and `html` output to the `.evals` directory.
- **Constraint-Based Matching**: Matches expected tool calls using regex patterns, numerical ranges, type checks, and orderings (`ordered` and `unordered`).

## Architecture

```
src/
├── bin/
│   └── webmcp-evals.ts      # Main CLI entrypoint
├── commands/
│   └── index.ts             # Command handlers (local and browser)
├── evaluator/               # Core evaluation orchestration, AI SDK runner, and browser automation
├── extension/               # Chrome extension agent support (--extension)
├── matcher.ts               # Argument matching and trajectory evaluation engine
├── report/                  # HTML report templates and rendering
└── types/                   # TypeScript definitions
```

## Setup

1. **Install Dependencies**

   ```bash
   npm install
   ```

2. **Configure Environment**

   Create a `.env` file in your project directory with required API keys:

   ```bash
   GOOGLE_AI=your_gemini_api_key
   OPENAI_API_KEY=your_openai_api_key
   ANTHROPIC_API_KEY=your_anthropic_api_key
   # OLLAMA_HOST=http://localhost:11434

   # Optional: override the provider endpoint (useful for corporate LLM
   # gateways or self-hosted, OpenAI-compatible services).
   # OPENAI_BASE_URL=https://your-proxy.example.com/v1
   # ANTHROPIC_BASE_URL=https://your-proxy.example.com/anthropic
   # GOOGLE_GENERATIVE_AI_BASE_URL=https://your-proxy.example.com/google

   # Optional: select the OpenAI API transport for `openai:` models
   # (`chat-completions` by default, or `responses` for models that require /v1/responses).
   # WEBMCP_EVALS_OPENAI_API=responses
   ```

3. **Build the Package**

   ```bash
   npm run build
   ```

## Usage

> [!NOTE]
> When running the published package, use `npx webmcp-evals <command>`. When developing locally prior to publishing, build first (`npm run build`) and run `node dist/bin/webmcp-evals.js <command>`.

### Global Options

Shared across commands:

| Option             | Shorthand | Default            | Description                                                                                                   |
| ------------------ | --------- | ------------------ | ------------------------------------------------------------------------------------------------------------- |
| `--model`          | `-m`      | `gemini-3.5-flash` | Model identifier (`google:`, `openai:`, `anthropic:`, or `ollama:` prefix; defaults to Google)                |
| `--openai-api`     | —         | `chat-completions` | OpenAI API transport for `openai:` models (`chat-completions` or `responses`; env: `WEBMCP_EVALS_OPENAI_API`) |
| `--runs`           | `-r`      | `1`                | Number of runs per test case                                                                                  |
| `--max-steps`      | —         | —                  | Maximum agent step count                                                                                      |
| `--reporter`       | —         | `console html`     | Reporters to use (`console`, `json`, `html`)                                                                  |
| `--output-dir`     | `-o`      | `.evals`           | Output directory for reports                                                                                  |
| `--analyzer-model` | —         | `gemini-3.5-flash` | Model identifier for report analysis                                                                          |
| `--open-analysis`  | —         | `false`            | Automatically open the analysis report                                                                        |
| `--chrome-channel` | —         | `chrome-canary`    | Chrome channel (`chrome`, `chrome-beta`, `chrome-canary`, `chrome-dev`)                                       |

---

### Command: `local`

Evaluates static tool schema JSON files.

```bash
npx webmcp-evals local -t examples/pizza-maker/schema.json -e examples/pizza-maker/evals.json
```

With a specific provider and model prefix:

```bash
npx webmcp-evals local -m google:gemini-3.5-flash -t examples/pizza-maker/schema.json -e examples/pizza-maker/evals.json
```

| Option                        | Required | Default | Description                                                               |
| ----------------------------- | -------- | ------- | ------------------------------------------------------------------------- |
| `-t, --tools <path>`          | Yes      | —       | Path to tool schema JSON file                                             |
| `-e, --evals <path>`          | Yes      | —       | Path to evals test suite JSON file                                        |
| `--system-prompt <text>`      | No       | —       | Custom system prompt text replacing the default prompt                    |
| `--system-prompt-file <path>` | No       | —       | Path to a file containing a custom system prompt                          |
| `--today <date>`              | No       | —       | Override the date injected into the system prompt (e.g. `2026-09-30`)     |
| `--filter <pattern>`          | No       | —       | Only run cases whose `name` matches a substring or `/regex/flags` pattern |
| `-c, --concurrency <number>`  | No       | `1`     | Number of test cases to execute concurrently                              |
| `--open`                      | No       | `false` | Automatically open the HTML report in browser upon completion             |
| `--analyze`                   | No       | `false` | Automatically run LLM report analysis on completion                       |

`local` exits with code 1 when any case fails or errors, so CI jobs and scripts can gate on the run. Tool `annotations` (`readOnlyHint`, `consequentialHint`, `untrustedContentHint`) in `schema.json` are surfaced to the model automatically.

Reports include [case metrics](#case-metrics): case duration, tool calls, call efficiency, argument accuracy, LLM steps, and token usage.

#### `outputSchema` and schema projection

Static `schema.json` may declare optional `outputSchema`. Both local and browser
loaders preserve it on the normalized `Tool` shape (`null` when absent). AI SDK
tool mapping currently sends `inputSchema` only and **strips** `oneOf`/`anyOf`
keywords for provider compatibility; stripped paths are recorded as
`schemaProjection` diagnostics and surfaced in console summaries, HTML reports,
and `results.schemaProjections` in JSON reports without mutating the source
schema.

Native browser `WebMCPTool.outputSchema` landed in Puppeteer 26.1.0
([puppeteer#15579](https://github.com/puppeteer/puppeteer/pull/15579)). Older
clients may omit the field, in which case `outputSchema` normalizes to `null`.

---

### Command: `browser`

Evaluates live WebMCP tools on a web page using Puppeteer.
Use a `--model` prefix to select a provider, for example `--model google:gemini-3.5-flash`,
`--model openai:gpt-5`, `--model anthropic:claude-sonnet-4-5`, or `--model ollama:qwen2.5:14b`.
To evaluate the tools against a Chrome extension agent instead of the built-in agent, pass `--extension` (see
[Evaluating Tools Against a Browser Extension Agent](#evaluating-tools-against-a-browser-extension-agent---extension)).

```bash
npx webmcp-evals browser -u https://example.com/demo -e examples/pizza-maker/evals.json --open
```

| Option                             | Required | Default | Description                                                                                              |
| ---------------------------------- | -------- | ------- | -------------------------------------------------------------------------------------------------------- |
| `-u, --url <url>`                  | Yes      | —       | Target web page URL                                                                                      |
| `-e, --evals <path>`               | Yes      | —       | Path to evals test suite JSON file                                                                       |
| `--system-prompt <text>`           | No       | —       | Custom system prompt text replacing the default prompt                                                   |
| `--system-prompt-file <path>`      | No       | —       | Path to a file containing a custom system prompt                                                         |
| `--today <date>`                   | No       | —       | Override the date injected into the system prompt (e.g. `2026-09-30`)                                    |
| `--filter <pattern>`               | No       | —       | Only run cases whose `name` matches a substring or `/regex/flags` pattern                                |
| `--extension <id-or-name-or-path>` | No       | —       | Evaluate against a Chrome extension agent ([extension options](#extension-options-browser-and-simulate)) |
| `--timeout <milliseconds>`         | No       | `30000` | Timeout for page navigation, extension panel readiness, and setup tool calls                             |
| `-v, --verbose`                    | No       | `false` | Print live page and turn logs                                                                            |
| `--open`                           | No       | `false` | Opens the HTML report in browser upon completion                                                         |
| `--analyze`                        | No       | `false` | Automatically run LLM report analysis on completion                                                      |

Like `simulate`, `browser` exits with code 1 when any case fails or errors, so CI jobs and scripts can check the exit code.

Reports include [case metrics](#case-metrics): case duration, tool calls with their success rate and a per-tool breakdown, call efficiency, argument accuracy, LLM steps, and token usage.

---

### Command: `smoke`

Executes the required calls from `expectedCall` directly against a live WebMCP page. This mode
does not use an LLM or require an API key, making it suitable for deterministic CI smoke tests.

```bash
npx webmcp-evals smoke -u http://localhost:3000 -e examples/pizza-maker/evals.json -v
```

The target server must already be running. Each eval case starts with a fresh page, and calls in
that case execute in their authored order. Optional calls are skipped. Matcher constraints
(such as `$pattern`, `$contains`, `$type`, `$lte`) in `expectedCall` definitions are automatically
resolved to concrete sample arguments so standard evaluation suites can be reused directly.

| Option                     | Required | Default | Description                                                               |
| -------------------------- | -------- | ------- | ------------------------------------------------------------------------- |
| `-u, --url <url>`          | Yes      | —       | Target web page URL                                                       |
| `-e, --evals <path>`       | Yes      | —       | Path to evals test suite JSON file                                        |
| `--filter <pattern>`       | No       | —       | Only run cases whose `name` matches a substring or `/regex/flags` pattern |
| `--timeout <milliseconds>` | No       | `30000` | Timeout per navigation or tool step                                       |
| `-v, --verbose`            | No       | `false` | Print live step-by-step navigation and tool call logs                     |

---

### Command: `simulate`

Runs goal-oriented evaluations against a live WebMCP page. A case either sends one exact user
message or lets a simulated user converse with the agent until the user finishes or a
budget is exhausted. The outcome is then checked using deterministic DOM assertions against the
final page state, a judge that grades the complete transcript against the case's `rubrics`, or both
(with DOM assertions acting as a hard gate before the judge is called). The grader is either a
generative LLM judge (`--judge-type llm`, the default) or a decision model
(`--judge-type decision-model`, see [Decision-model judging](#decision-model-judging)).

```bash
npx webmcp-evals simulate \
  -u https://googlechromelabs.github.io/webmcp-tools/demos/pizza-maker/ \
  -s examples/pizza-maker/simulations.json \
  --model google:gemini-3.5-flash \
  --judge-model google:gemini-3.5-flash
```

The bundled Pizza Maker suite targets the public demo and its live `set_pizza_size`,
`set_pizza_style`, `toggle_layer`, `add_topping`, `remove_topping`, `manage_pizza`, and
`share_pizza` tools. Set `GEMINI_API_KEY` (or the key required by your selected provider) before
running it. Simulations always use tools registered by a live page, not a static `schema.json`.

For a more demanding suite that covers multi-step search, constraint changes, safe refusal, and
handoff to a user-confirmed declarative booking form, run:

```bash
npx webmcp-evals simulate \
  -u https://googlechromelabs.github.io/webmcp-tools/demos/hotel-chain/ \
  -s examples/hotel-chain/simulations.json \
  --model google:gemini-3.5-flash \
  --judge-model google:gemini-3.5-flash
```

| Option                             | Required | Default        | Description                                                                                                 |
| ---------------------------------- | -------- | -------------- | ----------------------------------------------------------------------------------------------------------- |
| `-u, --url <url>`                  | Yes      | —              | Target WebMCP page URL                                                                                      |
| `-s, --simulations <path>`         | Yes      | —              | Path to a `simulations.json` file                                                                           |
| `--system-prompt <text>`           | No       | —              | Custom system prompt text for the built-in agent replacing the default prompt                               |
| `--system-prompt-file <path>`      | No       | —              | Path to a file containing a custom system prompt for the built-in agent                                     |
| `--today <date>`                   | No       | —              | Override the date injected into the built-in agent system prompt (e.g. `2026-09-30`)                        |
| `--filter <pattern>`               | No       | —              | Only run simulations whose `name` matches a substring or `/regex/flags` pattern                             |
| `--user-model <model>`             | No       | `--model`      | Model used by cases that define `userScenario`                                                              |
| `--judge-model <model>`            | No       | Analyzer model | Model used for cases that define `rubrics` under the default `--judge-type llm`                             |
| `--judge-type <type>`              | No       | `llm`          | Grader for cases with `rubrics`: `llm` (generative reasoning + evidence) or `decision-model`                |
| `--judge-endpoint <url>`           | No       | —              | HTTP endpoint that scores rubrics; required with `--judge-type decision-model` (or `WEBMCP_JUDGE_ENDPOINT`) |
| `--judge-threshold <number>`       | No       | `0.5`          | Probability a rubric must reach (`>=`) to pass under a decision-model judge                                 |
| `--extension <id-or-name-or-path>` | No       | —              | Evaluate against a Chrome extension agent ([extension options](#extension-options-browser-and-simulate))    |
| `--max-duration <milliseconds>`    | No       | `300000`       | Wall-clock budget for the conversation when a case omits `maxDurationMs` (including extension turns)        |
| `--timeout <milliseconds>`         | No       | `30000`        | Timeout per navigation, extension panel readiness, setup tool call, or judge request                        |
| `--open`                           | No       | `false`        | Automatically open the HTML report in the browser                                                           |
| `--analyze`                        | No       | `false`        | Automatically run LLM report analysis upon completion (enables JSON output if not already selected)         |
| `-v, --verbose`                    | No       | `false`        | Print live page and conversation logs                                                                       |

The global `--model`, `--openai-api`, `--runs`, `--max-steps`, `--reporter`, `--output-dir`,
`--analyzer-model`, `--open-analysis`, and `--chrome-channel` options also apply. There is no `--max-turns` option: `maxTurns` is an optional, case-specific limit
for `userScenario` cases and defaults to `1` when omitted. Cases with `userMessage` always run one
turn and cannot set `maxTurns`.

A simulation always uses the agent: the built-in agent or, with `--extension`, the extension. Cases
with `userScenario` also use a simulated user; cases with `userMessage` send that exact message
directly to the agent and use no user model. A third model is used only for cases with `rubrics`
graded by the default LLM judge; a decision-model judge and assertion-only cases need none.
Conversations driven by `userScenario` remain non-deterministic, so keep `smoke` as the fully
deterministic, API-key-free CI signal. `simulate` complements it rather than replacing it.

Reports include [case metrics](#case-metrics): case duration, tool calls with their success rate and a per-tool breakdown, how many cases recovered from a failed tool call, LLM steps, and token usage.

#### Decision-model judging

By default a case's `rubrics` are graded by a generative judge (`--judge-type llm`): a model call that
returns free-text reasoning and quoted evidence per rubric. For a faster, cheaper grader that needs no
judge API key, use `--judge-type decision-model` and point it at an HTTP endpoint that scores each
rubric with a calibrated probability:

```bash
npx webmcp-evals simulate \
  -u https://googlechromelabs.github.io/webmcp-tools/demos/pizza-maker/ \
  -s examples/pizza-maker/simulations.json \
  --model google:gemini-3.5-flash \
  --judge-type decision-model \
  --judge-endpoint http://localhost:8080/score \
  --judge-threshold 0.6
```

The judge sends one request per judged case and expects one probability per rubric, in `[0, 1]`:

```jsonc
// POST <endpoint>  (content-type: application/json)
{ "model": "optional-model-id", "rubrics": [{ "id": "cap-out", "criterion": "…" }], "transcript": "…" }

// 200 OK
{ "results": [{ "id": "cap-out", "probability": 0.92 }] }
```

A rubric passes when its probability is at or above `--judge-threshold` (default `0.5`), and the case
passes only when every rubric does — the same deterministic aggregation the LLM judge uses. A reply
that drops, invents, or duplicates a rubric is rejected as a judge failure rather than trusted. The
HTML and JSON reports record the judge type, endpoint, threshold, and each rubric's probability. Set
`WEBMCP_JUDGE_ENDPOINT` to avoid repeating `--judge-endpoint`; the endpoint can be a classifier, a
logprobs model, a hosted decision model, or a thin adapter in front of any of them.

---

### Command: `analyze`

Analyzes an evaluation JSON report using an LLM to identify root causes and hypotheses for evaluation failures.

```bash
npx webmcp-evals analyze .evals/report-1784621327799.json --open
```

| Argument/Option       | Required | Default            | Description                                                        |
| --------------------- | -------- | ------------------ | ------------------------------------------------------------------ |
| `<report-path>`       | Yes      | —                  | Path to the JSON or HTML report file (e.g. `.evals/report-*.json`) |
| `-m, --model <model>` | No       | `gemini-3.5-flash` | Model identifier to run the report analysis                        |
| `--open`              | No       | `false`            | Automatically open the analysis markdown report in the browser     |

---

### Case Metrics

Reports also show what each case cost, to help you spot slow tool handlers, tool calls that fail, and tool definitions that are expensive to send to the model. A **case run** is one eval or simulation in one run. A case with two matching expected calls is still one case run (the trajectory-step `passCount` counts it twice).

| Metric                               | `local`           | `browser` | `browser --extension` | `simulate` | `simulate --extension` |
| ------------------------------------ | ----------------- | --------- | --------------------- | ---------- | ---------------------- |
| Case duration                        | Yes               | Yes       | Yes                   | Yes        | Yes                    |
| Tool calls                           | Yes               | Yes       | Yes                   | Yes        | Yes                    |
| Call efficiency                      | Yes               | Yes       | Yes                   | No         | No                     |
| Argument accuracy                    | Yes               | Yes       | Yes                   | No         | No                     |
| Tool outcomes and tool success rate  | No (no live page) | Yes       | Yes                   | Yes        | Yes                    |
| Per-tool breakdown and tool duration | No (no live page) | Yes       | Yes                   | Yes        | Yes                    |
| Recovery                             | No                | No        | No                    | Yes        | Yes                    |
| LLM steps                            | Yes               | Yes       | No                    | Yes        | No                     |
| Token usage                          | Yes               | Yes       | No                    | Yes        | No                     |

`smoke` reports no case metrics. It calls the tools itself without a model, writes no report files, and stays the plain pass-or-fail signal for CI.

**Case duration** is the wall-clock time of the whole case run, from just before the page is opened until the case has its result:

- `local` has no page, so this is the time the model took to answer.
- `browser` includes loading the page, the model requests, the tool calls, and the short wait for the page's tools to settle after each round of tool calls.
- `simulate` also includes the setup calls, the simulated user, the DOM assertions, and the judge. The JSON report has the duration of the conversation alone as `conversation.durationMs`.
- With `--extension`, it also includes replaying earlier steps on the page, and the wait of about 2.5 seconds that confirms the extension has finished a turn.

**Tool calls** are the tool calls the agent made. In `local` runs, tools are not executed on a real page, so calls are counted (`attempted`) with no outcomes or durations. When tools run on a live page (`browser` and `simulate`), each call ends in one of four ways:

- **Succeeded**: the tool answered, and its answer does not report a failure.
- **Reported a failure**: the tool answered, but its answer says that it failed. This is recognised when the answer is an object (or JSON text) with `success: false` or a non-empty `error` string, or text that starts with `Error` followed by a colon or whitespace (in any letter case), for example `Error: not found`. An answer that describes a failure in any other shape, such as `{ "ok": false, "message": "…" }` or `{ "status": "error" }`, counts as succeeded. This is the check `smoke` and setup calls use.
- **Error**: the call failed at the protocol level. The tool threw, returned an `Error` status or `isError`, or is not on the page.
- **Pending**: the call had not finished when the case run ended. Either a declarative form tool without `autosubmit` filled in its form and waits for a person to submit it, which is how such a tool works, or the tool had not answered, which can mean that it hangs. Reports count the second kind separately. A pending call has no duration.

The **tool success rate** is `succeeded / (succeeded + reported a failure + error)`. Pending calls are left out, because nobody knows how they would have ended.

Reports list every live-page call of a case run with its outcome and duration. The **per-tool breakdown** adds them up for each tool across all case runs: calls by outcome, success rate, average and longest duration, the number of case runs that called the tool, and what one failed call said.

Two kinds of calls are not counted as agent tool calls. Calls that `webmcp-evals` makes itself are not the agent's: the `setup` calls of a simulation, and the earlier steps replayed for an extension. A call that the built-in agent's model makes to a tool it was not offered is rejected before it reaches the page, and stays visible in the trajectory.

**Recovery** is reported by `simulate` only. Of the case runs that got a verdict and had at least one tool call that reported a failure or ended in an error, it is the share that still passed. `browser` does not report it: there a pass means that the calls matched the expected trajectory, and a retry after a failed call changes that match, so the number would describe the matcher instead of the tools.

**Call efficiency** is reported by `local` and `browser` (trajectory-matched evals). For a no-call case (`expectedCall` is `null`, or `[]` in `"exact"` mode without `maxCalls`), it is `1` when no tool calls were made and `0` otherwise. Otherwise it is `0` when no calls were made, or `min(1, expectedCalls / effectiveCalls)` where `effectiveCalls` is `min(actualCalls, expectedCalls)` when `matchMode` is `"prefix"` and `actualCalls` in `"exact"` mode (under-calling caps at `1` while missing calls lower argument accuracy and fail the case). Skipped or failing `optional` expected calls are excluded, and passing `optional` calls count toward `expectedCalls`.

**Argument accuracy** is reported by `local` and `browser`. Across active expected calls (excluding skipped or failing `optional` calls), each actual call is paired to at most one expected call of the same tool (within the expected prefix in `"prefix"` mode), and the score is field-weighted across all active expected calls: `sum(matchedFields) / sum(max(1, expectedFields))` (an expected call with no argument constraints scores `1/1` when paired). For a no-call case, it is `1` when no tool calls were made and `0` otherwise. Both metrics are omitted on errored runs and on open-ended cases with no active expected calls (`matchMode: "prefix"` or `maxCalls`).

**LLM steps** are the steps of the agent's model that finished. A step is one request to the model and the tool calls it asked for. A request that fails is not a step, and neither is a step that was cut off while one of its tool calls was still running. A case run in which the agent ran but no step finished reports 0.

**Token usage** is the input, output, and total tokens of those steps, as the model provider reports them. In `simulate`, LLM steps and token usage cover the agent only, not the simulated user or the judge.

Where to find them:

- **HTML report**: the summary shows the totals and the per-tool breakdown, and every run has a "Case metrics" box, which lists the run's tool calls when there is a page.
- **Console**: the totals, then one row per case run, then one row per tool.
- **JSON report**: each entry of `results.results` has `metrics` (plus `termination` — `"completed"`, `"step-limit"`, or `"error"` — for built-in agent runs, and per-step `finishReason` and `usage` on `trajectory` entries), and `results.caseMetricsSummary` has the totals.
  - `metrics` has `durationMs`, `llmSteps`, `tokenUsage`, `attempted`, `callEfficiency`, `argumentAccuracy` (`local` and `browser` only), and — when tools ran on a live page — the `toolAttempts` list and the outcome counts `completed`, `errors`, `reportedFailures`, `pending`, and `unanswered`. `completed` counts every call the tool answered, so succeeded is `completed - reportedFailures`. `unanswered` counts the pending calls that are not a form waiting to be submitted.
  - In `local` and `browser` reports, `results.results` has one entry for each step of a case, and every entry of a case repeats the same `metrics`. Count a case once, or read `caseMetricsSummary`.
  - `caseMetricsSummary` has `caseCount`, `totalDurationMs`, `totalLlmSteps`, `tokenUsage`, `attempted`, and — for `local` and `browser` — `casesWithCallEfficiency`, `callEfficiency`, `casesWithArgumentAccuracy`, and `argumentAccuracy`; and — when tools ran on a live page — the outcome counts, `toolSuccessRate`, and `toolBreakdown`. Each total comes with the number of case runs it covers, for example `casesWithDuration` or `casesWithToolAttempts`. `simulate` reports add `casesWithFailedAttempts`, `recoveredCases`, and `recoveryRate`.
  - In `simulate` reports, `conversation.turns` also has the `llmSteps` and `tokenUsage` of each turn.

A measurement that is not available is left out or shown as unavailable. It is never shown as zero. When case runs are added up, a token count is included only if every case run that reported token usage reported that count. A case that fails part-way keeps what was measured until then.

With `--extension`, the extension is the agent and uses its own model, so `webmcp-evals` cannot see its LLM steps or token usage.

---

### Evaluating Tools Against a Browser Extension Agent (`--extension`)

By default, `browser` and `simulate` call the page's WebMCP tools with a built-in agent. With `--extension`, they evaluate the same tools **against a Chrome extension agent** instead, such as [`GoogleChromeLabs/webmcp-extension`](https://github.com/GoogleChromeLabs/webmcp-extension) or a custom extension that implements the [WebMCP Extension Automation Contract](docs/extension-contract.md). `webmcp-evals` sends each prompt through the extension's side panel and records every tool call on the page. Extension authors can also use this mode to test their agent on WebMCP pages.

With `--extension`, `webmcp-evals` does **not** need an agent API key, because the extension uses its own model and credentials. In `simulate`, the built-in agent needs an API key only if your suite uses `userScenario`, and the judge needs one only for the default LLM judge (`--judge-type llm`); a [decision-model judge](#decision-model-judging) talks to your own HTTP endpoint instead.

#### Option A: Launch Chrome with a Persistent Profile (`--user-data-dir`)

1. Launch Chrome Canary once with a dedicated profile directory (Chrome 136+ requires a non-default `--user-data-dir` for automation). Install and set up your extension, open its side panel, and accept any first-run consent screen. Then close Chrome.
2. Run `browser` or `simulate` with the extension name (or 32-character ID) and the profile directory:

```bash
npx webmcp-evals browser \
  -u http://localhost:5173 \
  -e examples/pizza-maker/evals.json \
  --extension "WebMCP Extension" \
  --user-data-dir ~/.chrome-webmcp-evals

npx webmcp-evals simulate \
  -u https://googlechromelabs.github.io/webmcp-tools/demos/pizza-maker/ \
  -s examples/pizza-maker/simulations.json \
  --extension "WebMCP Extension" \
  --user-data-dir ~/.chrome-webmcp-evals \
  --judge-model google:gemini-3.5-flash
```

#### Option B: Attach to an Already-Running Chrome (`--browser-url`)

Start Chrome yourself with `--remote-debugging-port=9222 --user-data-dir="$HOME/.chrome-webmcp-evals" --enable-features=WebMCP` and set up your extension in it. Then pass `--browser-url http://127.0.0.1:9222` instead of `--user-data-dir`. `webmcp-evals` leaves Chrome open and does not clear site data, so logins survive but state can carry over from one case to the next.

#### Option C: Install an Unpacked Extension (`--extension ./dir`)

Pass the directory that contains the extension's `manifest.json`, for example `--extension ./dist --headless`. `webmcp-evals` launches Chrome with a temporary profile and installs the extension. Use this in CI when the extension needs no manual setup, such as an API key. It accepts the first-run consent screen only for [`GoogleChromeLabs/webmcp-extension`](https://github.com/GoogleChromeLabs/webmcp-extension); for other extensions, use Option A. A failed or errored case makes the command exit with code 1, so the CI job fails too.

#### Extension Options (`browser` and `simulate`)

| Option                             | Default           | Description                                                                                                                                 |
| ---------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `--extension <id-or-name-or-path>` | —                 | 32-character extension ID, `manifest.json` name, or unpacked extension directory                                                            |
| `--user-data-dir <path>`           | Temporary profile | Chrome profile where the extension is installed and set up (not with `--browser-url`)                                                       |
| `--browser-url <url>`              | —                 | Remote debugging URL (`http://` or `ws://`) of a running Chrome                                                                             |
| `--headless`                       | Auto              | Launch Chrome headless (by default, only on Linux without a display); not with `--browser-url`                                              |
| `--extension-panel-path <path>`    | From manifest     | Side-panel HTML path inside `chrome-extension://<id>/` (default: the manifest's `side_panel.default_path`, then `sidepanel/index.html`)     |
| `--confirm-policy <policy>`        | `allow-once`      | `allow-once`, `always-allow`, `deny`, or `none` ([permission prompts](docs/extension-contract.md#tool-permission-prompts---confirm-policy)) |
| `--turn-timeout <milliseconds>`    | `120000`          | `browser` only: maximum time for one extension turn (`simulate` uses `--max-duration`)                                                      |

When `webmcp-evals` launches Chrome (Options A and C), it uses the `--chrome-channel` browser (Chrome Canary by default) and does not fall back to another installed Chrome. See [docs/extension-contract.md](docs/extension-contract.md) for what happens in each case: site data, consent screens, timeouts, permission prompts, conversation history in `evals.json`, extension error messages, and the `window.__AGENT_AUTOMATION__` bridge for custom extensions.

---

## Test Suite Schema (`evals.json`)

```json
[
  {
    "name": "Search shoes under $120",
    "messages": [
      {
        "role": "user",
        "type": "message",
        "content": "I'm looking for running shoes under $120."
      }
    ],
    "expectedCall": [
      {
        "functionName": "searchProducts",
        "arguments": {
          "query": "running shoes",
          "maxPrice": { "$lte": 120 }
        }
      }
    ]
  }
]
```

### Multi-turn browser cases (`turns`)

For the `browser` command only (built-in agent; `--extension` is not supported yet), a
case may use a nonempty `turns` array instead of `messages` / `expectedCall`. Each entry
is one live user message; after that turn the existing trajectory matcher scores only
that turn's tool calls. `expectedCall: null` means the turn must make no tool calls. Each
turn defaults to `6` tool-calling steps (`DEFAULT_MAX_STEPS`, overridable via
`--max-steps`, vs `20` for legacy `browser`). Do not mix `turns` with legacy fields on
the same case. `local` and `smoke` reject `turns` with an actionable error.

Each executed turn records its own `termination` (`"completed"`, `"step-limit"`, or
`"error"`); unexecuted turns after an earlier failure or error omit `termination`.
`callEfficiency` and `argumentAccuracy` are scored independently per turn (never aligned
across turns) and averaged across turns when every turn executes without error, or omitted
when any turn errors or is left unexecuted.

See the runnable [swatch-turns example](examples/swatch-turns/).

```json
{
  "name": "Prepare then apply",
  "turns": [
    {
      "message": "Prepare ivory.",
      "expectedCall": [{ "functionName": "prepare", "arguments": { "color": "ivory" } }]
    },
    {
      "message": "Make it blue and apply.",
      "expectedCall": [
        { "functionName": "prepare", "arguments": { "color": "blue" } },
        { "functionName": "apply", "arguments": {} }
      ]
    }
  ]
}
```

## Simulation Suite Schema (`simulations.json`)

Each simulation supplies exactly one kind of user input:

- `userScenario` describes a user for a model-driven, potentially multi-turn conversation.
- `userMessage` is one exact message sent directly to the agent without invoking a user model.

A case must also define `assertions`, `rubrics`, or both:

- `assertions` check the final live DOM deterministically.
- `rubrics` are atomic requirements the judge grades one at a time. Each rubric is a single
  closed, verifiable statement, and the case passes only when every rubric passes, so the overall
  verdict is a deterministic AND of the per-rubric answers rather than one holistic model boolean.
  The judge is the generative LLM judge by default, or a [decision model](#decision-model-judging)
  when `--judge-type decision-model` is set.
- When both are present, all DOM assertions must pass before the judge is called.

Older files may use `successCriteria`, a single prose statement judged as a whole. It is kept only
so those files still load: the loader folds it into a one-entry `rubrics` list and never passes the
alias downstream, so new cases should author `rubrics` directly. A case cannot define both
`rubrics` and `successCriteria`.

Optional `setup` calls establish initial world state before the conversation and are labelled
separately in reports so they are never credited to the agent.

Keep `userScenario` focused on the person's situation, preferences, and desired outcome. The
simulated-user prompt already controls how the person speaks and prevents references to tools,
internal IDs, and implementation steps, so scenarios should not repeat those instructions.

For a simple one-turn goal, use `userMessage` instead. It cannot be combined with `userScenario` or
`maxTurns`:

```json
{
  "name": "Add one jacket",
  "userMessage": "Add the black jacket to my cart.",
  "assertions": [
    {
      "type": "dom",
      "selector": "[data-testid='cart-item']",
      "expect": { "count": 1 }
    }
  ]
}
```

```json
[
  {
    "name": "Remove one item from a two-item cart",
    "setup": [
      {
        "functionName": "addToCart",
        "arguments": { "productId": "p3", "quantity": 1 }
      },
      {
        "functionName": "addToCart",
        "arguments": { "productId": "p4", "quantity": 1 }
      }
    ],
    "userScenario": "You changed your mind about the hat and only want the jacket now.",
    "maxTurns": 6,
    "maxDurationMs": 180000,
    "assertions": [
      {
        "type": "dom",
        "selector": "[data-product-id='p3']",
        "expect": { "exists": false }
      },
      {
        "type": "dom",
        "selector": "[data-testid='cart-item']",
        "expect": { "count": 1 }
      }
    ]
  }
]
```

When the outcome cannot be checked from the DOM alone — for example, whether the agent asked before acting — add `rubrics`. Each entry is either a bare criterion string or an object with a `criterion` and an optional `id` (trimmed, unique within the case, and distinct from positional `#1`, `#2`, … fallback labels) that the report and judge use to name it:

```json
{
  "name": "Remove the cap but keep the jacket",
  "userScenario": "You changed your mind about the cap and only want the jacket in the cart.",
  "maxTurns": 6,
  "rubrics": [
    "The cap was removed from the cart.",
    { "id": "jacket-kept", "criterion": "The jacket is still in the cart." },
    {
      "id": "asked-first",
      "criterion": "The assistant asked for confirmation before removing anything."
    }
  ]
}
```

In JSON reports, each judged run records its per-rubric verdicts under `verdict.rubricResults` alongside the aggregate `verdict.passed` boolean. Console and HTML reports print every rubric's pass/fail outcome, reasoning, and cited evidence, and aggregate per-rubric pass rates across runs when `--runs` is greater than `1`.

#### Writing good rubrics

- **One atomic check per rubric**: state one closed yes/no requirement per entry. Split negative or safety rules (such as "no booking was confirmed") into their own rubrics so a failure pinpoints the exact unmet condition.
- **Ground criteria in tool evidence**: describe observable tool call arguments and tool results rather than assistant claims. When a rubric checks what the assistant communicated to the user, anchor it to the grounding tool result that supports the reply.
- **Account for `setup` calls**: setup calls establish starting world state and are never credited to the assistant. If a check verifies that initial state was preserved without a read-back tool, state what must not have been reset or removed.
- **Use stable `id`s**: prefer short kebab-case `id`s (for example `form-prefilled`, `no-booking`) so failures are easy to track across `--runs` and in `webmcp-evals analyze`.

Field reference:

| Field           | Required | Description                                                                   |
| --------------- | -------- | ----------------------------------------------------------------------------- |
| `name`          | No       | Report label; defaults to `Simulation N`                                      |
| `setup`         | No       | Ordered concrete tool calls run before the conversation                       |
| `context`       | No       | Optional `{ today?, page?: { url?, title? } }` for built-in agent             |
| `systemPrompt`  | No       | Per-case system prompt override for the built-in agent                        |
| `userScenario`  | No\*     | Brief for a model-driven simulated user                                       |
| `userMessage`   | No\*     | Exact message for a single turn with no simulated-user model                  |
| `maxTurns`      | No       | Exchange limit for `userScenario`; defaults to `1`                            |
| `maxDurationMs` | No       | Positive wall-clock budget; falls back to the CLI value                       |
| `assertions`    | No\*     | Non-empty list of deterministic checks against the final DOM                  |
| `rubrics`       | No\*     | Non-empty list of atomic requirements, each graded independently by the judge |

\* Exactly one of `userScenario` or `userMessage` is required. At least one of `assertions` or
`rubrics` is also required. The legacy `successCriteria` alias is still accepted and treated as a
one-entry `rubrics` list.

Each DOM assertion has `"type": "dom"`, a CSS `selector`, and exactly one expectation:

| Expectation | Observed value                                                 |
| ----------- | -------------------------------------------------------------- |
| `exists`    | Whether the selector matches at least one element              |
| `count`     | Number of matching elements                                    |
| `text`      | Trimmed `textContent` of the first matching element, or `null` |
| `attribute` | Named attribute of the first matching element, or `null`       |

`count`, `text`, and attribute `value` accept the scalar matching operators listed below (excluding `$exists` and array `$contains`; use `expect.exists` for element presence and `$eq: null` / `$not: null` for missing text or attributes). Assertions are
evaluated in a single DOM read pass immediately after the conversation ends; they do not poll,
retry, or wait for later rendering. `exists` and `count` inspect the full selector result, while
`text` and `attribute` inspect only the first matching element in DOM order (or return `null` when
nothing matches). Assertions do not run user-provided JavaScript or inspect computed styles. Prefer
stable, application-owned IDs or `data-*` attributes over selectors tied to visual layout.

See the complete [Pizza Maker simulation suite](examples/pizza-maker/simulations.json), the
advanced [Hotel Chain simulation suite](examples/hotel-chain/simulations.json), and the additional
[shopping format example](examples/commerce/shopping/simulations.json).

### Argument Matching Operators

| Operator      | Description                                         | Example                                            |
| ------------- | --------------------------------------------------- | -------------------------------------------------- |
| `$pattern`    | Regex match (supports leading `(?i)` inline flags)  | `{"$pattern": "(?i)^2026-\\d{2}$"}`                |
| `$contains`   | Substring match (string) or element match (array)   | `{"$contains": "York"}`, `{"$contains": "remote"}` |
| `$gt`, `$gte` | Greater than (or equal) for numbers or ISO strings  | `{"$gte": 1}`, `{"$gte": "2026-10-01"}`            |
| `$lt`, `$lte` | Less than (or equal) for numbers or ISO strings     | `{"$lte": 120}`, `{"$lte": "2026-10-15"}`          |
| `$eq`         | Strict deep equality (no extra object keys allowed) | `{"$eq": {"id": "p1"}}`                            |
| `$oneOf`      | Matches if actual satisfies any listed option       | `{"$oneOf": ["upcoming", {"$exists": false}]}`     |
| `$not`        | Negates a value or constraint                       | `{"$not": {"$pattern": "secret"}}`                 |
| `$exists`     | Property presence (`true`) or absence (`false`)     | `{"$exists": false}`                               |
| `$type`       | Type check                                          | `{"$type": "string"}`                              |
| `$any`        | Field presence check                                | `{"$any": true}`                                   |

See the [Advanced Matchers example](examples/advanced-matchers/README.md) ([schema](examples/advanced-matchers/schema.json), [evals](examples/advanced-matchers/evals.json)) for a runnable suite covering all operators and case options.

Optional case fields in `evals.json`:

| Field            | Description                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------ |
| `context`        | Optional `{ today?, page?: { url?, title? } }` surfaced in the system prompt                           |
| `systemPrompt`   | Per-case system prompt override (takes precedence over `--system-prompt`)                              |
| `forbiddenTools` | Tool names that fail the case if called at any point in the trajectory                                 |
| `matchMode`      | `"exact"` (default) or `"prefix"` (validate leading `expectedCall` steps; ignore extra trailing calls) |
| `maxCalls`       | Maximum total tool calls allowed; permits extra non-forbidden calls up to `maxCalls`                   |
| `mocks`          | Per-tool fallback mock outputs for `local` runs when no unconsumed `expectedCall[].mockOutput` applies |

## Development & Testing

To compile the TypeScript source files:

```bash
npm run build
```

To run the complete test suite:

```bash
npm test
```

To run only the report analyzer unit tests:

```bash
node --test dist/test/analyzer.test.js
```

### Batch Script Execution

You can run evaluations or deterministic smoke tests across all deployed WebMCP demo targets:

```bash
# Run smoke tests for a single target or all demo sites
./run_smoke.sh hotel-chain -v
./run_smoke.sh all -v

# Run LLM-based evaluations
./run_evals.sh hotel-chain
./run_evals.sh all
```

`run_evals.sh` intentionally remains limited to trajectory-based `browser` evaluations. It does
not run simulations implicitly because simulations use two or three model roles and case-specific
budgets. Run `simulate` explicitly with the command shown above when that additional cost and
non-determinism are intended. `./run_evals.sh all` runs every target even when one has failed or
errored cases, then lists those targets and exits with code 1.

## License

Apache-2.0
