# AGENTS.md

Subprojects: [demos/AGENTS.md](demos/AGENTS.md), [webmcp-evals/AGENTS.md](webmcp-evals/AGENTS.md), [webmcp-skills/AGENTS.md](webmcp-skills/AGENTS.md).

## Verification

- Demos: `./build-demos.sh`
- `webmcp-evals`: `cd webmcp-evals && npm run lint && npx oxfmt --check && npm test`
- `webmcp-skills`: `cd webmcp-skills && npm run lint && npx oxfmt --check && npm run typecheck && npm run test:unit && npm run skill:validate`

## Adding a New Demo

1. Add `demos/<name>/README.md` (see [demos/AGENTS.md](demos/AGENTS.md)).
2. Register build in [build-demos.sh](build-demos.sh) (if bundled) and deploy copy in [.github/workflows/deploy.yml](.github/workflows/deploy.yml).
3. Add evals under `webmcp-evals/examples/<name>/` and register in [webmcp-evals/run_smoke.sh](webmcp-evals/run_smoke.sh) and [.github/workflows/smoke-tests.yml](.github/workflows/smoke-tests.yml).
4. List in [README.md](README.md) and [AWESOME_WEBMCP.md](AWESOME_WEBMCP.md).
