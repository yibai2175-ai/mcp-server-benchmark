# AGENTS.md — mcp-server-benchmark

Zero-dependency Node 22 ESM CLI, library, and composite GitHub Action benchmarking Streamable HTTP MCP servers and computing a 0–100 SLA score.

## 1. Architecture & Key Paths
- `src/index.mjs` — HTTP/SSE benchmark harness, `0–100` SLA scorer, offline mock server, and non-scoring advisories (ESM export).
- `bin/mcp-server-benchmark.mjs` — CLI entrypoint (`--self-test`, `--mock`, `--format`, `--cold-runs`, `--warm-runs`, `--call-runs`).
- `test/selftest.mjs` — unit and integration test suite.
- `action.yml` & `.github/workflows/ci.yml` — composite GitHub Action and CI workflow.

## 2. Verification Commands
- `npm run check` — syntax-checks `src/index.mjs`, `bin/mcp-server-benchmark.mjs`, and `test/selftest.mjs`.
- `npm test` — runs `node test/selftest.mjs`.
- `npm run self-test` — runs `node bin/mcp-server-benchmark.mjs --self-test`.
- Offline smoke: `node bin/mcp-server-benchmark.mjs --mock healthy --format json --cold-runs 1 --warm-runs 2 --call-runs 2`.

## 3. Non-Negotiable Invariants
- **Zero dependencies & Node >= 22**: use Node 22 built-ins only; never add runtime packages.
- **Deterministic mocks & non-scoring advisories**: additive `advisories` must never alter the `0–100` SLA score, existing JSON fields, or exit codes.
- **No retired subscription copy**: never introduce retired monthly subscription wording in docs, CLI output, or mocks.
- **Public OPSEC hygiene**: never commit internal Drive IDs, private emails/drafts, local filesystem paths, secrets, or personal identifying info.
