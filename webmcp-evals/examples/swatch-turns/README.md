# Swatch turns example (`browser` + `turns`)

Runnable illustration of [issue #197](https://github.com/GoogleChromeLabs/webmcp-tools/issues/197):
one live user message per turn, matched with the existing trajectory matcher after that turn.

Serve any page that registers `prepare` / `apply` WebMCP tools (see the keyless HTML fixture in
`src/test/browserTurns.test.ts`), then:

```bash
npm run build
node dist/bin/webmcp-evals.js browser \
  -u http://127.0.0.1:PORT/ \
  -e examples/swatch-turns/evals.json \
  --chrome-channel chrome
```

`turns` is browser-only. `local` and `smoke` reject these cases with an actionable error.
Do not mix `turns` with legacy `messages` / `expectedCall` on the same case.
