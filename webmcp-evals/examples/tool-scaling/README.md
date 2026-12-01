# Tool-Count Scaling Dataset (`#422`)

Near-duplicate retail tool schemas at $N \in \{10, 25, 50, 100\}$ (`schema-n10.json`, `schema-n25.json`, `schema-n50.json`, `schema-n100.json`) paired with `evals.json` (10 positive selection cases + 5 `expectedCall: null` abstention cases), with no skip-hint descriptions.

Run any scale with `webmcp-evals local`:

```bash
node dist/bin/webmcp-evals.js local \
  -t examples/tool-scaling/schema-n25.json \
  -e examples/tool-scaling/evals.json \
  -m google:gemini-3.5-flash-lite
```

See [`docs/tool-scaling-422.md`](../../docs/tool-scaling-422.md) for multi-model results.
