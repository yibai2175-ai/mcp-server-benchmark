# mcp-server-benchmark

[![CI](https://github.com/yibai2175-ai/mcp-server-benchmark/actions/workflows/ci.yml/badge.svg)](https://github.com/yibai2175-ai/mcp-server-benchmark/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Zero-dependency **Node 22** CLI, ESM library, and composite **GitHub Action** to benchmark Streamable HTTP Model Context Protocol (`/mcp`) servers across cold-start vs warm `initialize` latency (`p50`/`p95`/`p99` ms), `tools/list` payload byte size & schema token estimate, `tools/call` throughput (`req/s`), RFC 9728 `401 WWW-Authenticate` overhead, CORS preflight headers, and an actionable **0–100 SLA score**.

- **Interactive Estimator:** [MCP Latency & SLA Estimator](https://yibai2175-ai.github.io/tools/mcp-latency-and-sla-estimator/) ([JP](https://yibai2175-ai.github.io/jp/tools/mcp-latency-and-sla-estimator/)) · [`30/30` EN/JP Browser Tools](https://yibai2175-ai.github.io/tools/)
- **Live Reference Server:** ActionBridge MCP `v2.2.0` — live revision `actionbridge-mcp-00077-zzk` (`ec59d9c`, `608/608` tests, `53` suites) vs GitHub `main` `624a175` (`632/632` tests, `55` suites, CI `51841799372`); `22` live read-only `/mcp` tools, `5,883 tok / 95/100 PASS` / `BURIED_NORMATIVE_CONSTRAINT` self-audit, 5-tab [`/playground`](https://actionbridge-mcp-hf3mflzhvq-de.a.run.app/playground) w/ `44` presets + 1-click Markdown Audit Report, 24-model `/lab v6.5`, [Glama MCP Connector](https://glama.ai/mcp/connectors/io.github.yibai2175-ai/actionbridge-mcp) — `https://actionbridge-mcp-hf3mflzhvq-de.a.run.app/mcp`
- **Companion Compliance Probe (`57e4675`):** [`mcp-rfc9728-probe`](https://github.com/yibai2175-ai/mcp-rfc9728-probe) (`10` core RFC 9728 / OAuth 2.1 checks + `3` advisory checks: `HTTPS_DOWNGRADE_REDIRECT`, `BROWSER_ORIGIN_BLOCKED`, `SSRF_METADATA_TARGET`)
- **License:** MIT (`Yibai Studio / ActionBridge Labs`)

## Visual Preview & Case Study

![Benchmarking Streamable HTTP MCP Server Latency, Cold Starts, and Payload Overhead](https://yibai2175-ai.github.io/assets/devto/fig_5333232.png)

> **See how these checks ship in production:** [48h Stripe Custom GPT to OAuth 2.1 MCP Migration Case Study](https://yibai2175-ai.github.io/case-studies/stripe-gpt-to-mcp-48h/)

## What It Measures

| Dimension | Weight | Metric & Behavior |
| :--- | :---: | :--- |
| Warm `initialize` latency | 25 pts | Persistent keep-alive socket `p50`/`p95`/`p99` ms & error rate |
| Cold-start `initialize` latency | 15 pts | Fresh TCP/TLS connection (`agent: false`, `Connection: close`) `p95` ms & cold/warm ratio |
| `tools/list` payload & tokens | 20 pts | Raw UTF-8 bytes, serialized schema bytes, heuristic token estimate (`~4 chars/token` + JSON structure weight), top 3 largest tools |
| `tools/call` throughput | 20 pts | Concurrent `req/s` & error rate. Auto-selects a zero-required-arg `readOnlyHint: true` tool unless `--tool` is passed |
| RFC 9728 `401` challenge overhead | 10 pts | Unauthenticated probe latency, `WWW-Authenticate` `resource_metadata="..."` parsing, and metadata fetch latency |
| CORS preflight & MCP headers | 10 pts | `OPTIONS` preflight check for `Origin`, `POST`, `content-type`, `authorization`, `mcp-session-id`, `Access-Control-Expose-Headers`, and insecure `*` + `Allow-Credentials: true` |

Supports both `application/json` and `text/event-stream` (SSE) Streamable HTTP responses, plus automatic `301`/`302`/`303`/`307`/`308` redirect handling.

When a category is safely skipped (for example, an auth-gated server benchmarked without `--token`, or a server with no safe zero-arg `readOnlyHint` tool), the SLA score normalizes transparently across the evaluated weight.

### Additive Advisory Checks (Non-Scoring)

Each benchmark report also includes an additive `advisories` array (and optional terminal/Markdown section) that surfaces runtime and schema pitfalls without altering the 0–100 SLA score, existing JSON fields, or exit-code gates:

| Advisory ID | Parity Source | What It Detects |
| :--- | :--- | :--- |
| `HTTPS_DOWNGRADE_REDIRECT` | `actionbridge-mcp` / `mcp-rfc9728-probe` | HTTPS trailing-slash endpoint issuing a `301`/`302`/`303`/`307`/`308` redirect to plaintext `http://` (non-loopback) |
| `BROWSER_ORIGIN_BLOCKED` | `actionbridge-mcp` / `mcp-rfc9728-probe` | No-Origin `POST` returns `200`/`204`/`401` while `POST` with the configured `Origin` header is rejected with HTTP `403` |
| `BURIED_NORMATIVE_CONSTRAINT` | `actionbridge-mcp` / `mcp-token-budget-guard` / `mcp-schema-diff` | Tool description (`>=320` chars) buries normative/safety clauses past char `160–180` (`40%` of length), risking loss under context compression |

Each `tools/list` evaluation also attaches additive, non-scoring schema audit fields (`totalSchemaChars`, `estimatedTokens`, `missingDestructiveHintCount`, and `schemaAudit`) computed via `auditToolsSchema(tools)`, while `computePercentile` handles `n=0,1,2` and unsorted inputs without mutating caller arrays, and `formatReportJson` deep-sorts object keys for byte-for-byte deterministic serialization.

## Quick Start

Requires Node.js `>=22.0.0`. Zero `npm install` dependencies.

```bash
# Run offline against the built-in ephemeral mock server
node bin/mcp-server-benchmark.mjs --mock healthy

# Benchmark a live Streamable HTTP MCP server with a Bearer token from env
export MCP_TOKEN="your-token"
node bin/mcp-server-benchmark.mjs https://your-server.example/mcp \
  --token-env MCP_TOKEN \
  --cold-runs 3 \
  --warm-runs 10 \
  --call-runs 20 \
  --concurrency 4 \
  --min-score 80 \
  --max-p95-ms 250 \
  --require-cors \
  --require-rfc9728

# Emit JSON or GitHub PR-comment Markdown report (with shields.io badge)
node bin/mcp-server-benchmark.mjs --mock healthy --markdown --output benchmark-report.md

# Built-in offline self-test suite
node bin/mcp-server-benchmark.mjs --self-test
```

### Sample `--markdown` Output (Executed Verbatim)

````markdown
$ node bin/mcp-server-benchmark.mjs --mock healthy --markdown
## MCP Server Benchmark — PASS (100/100, Grade A)

![MCP SLA: PASS](https://img.shields.io/badge/MCP_SLA-PASS-brightgreen) ![Score: 100/100](https://img.shields.io/badge/Score-100%2F100_Grade_A-brightgreen)

- **Target:** `http://127.0.0.1:39253/mcp`
- **Transport:** `json` | **Protocol:** `2025-06-18` | **Cold/Warm Ratio:** `2.66x`

### Metrics Summary

| Phase | p50 | p95 | p99 | RPS | Error Rate |
| :--- | :---: | :---: | :---: | :---: | :---: |
| Cold `initialize` | 2.95ms | 17.6ms | 17.6ms | - | 0.0% (0/3) |
| Warm `initialize` | 1.11ms | 2.54ms | 2.54ms | - | 0.0% (0/10) |
| `tools/call` (`health_check`) | 3.23ms | 5.2ms | 7.1ms | 1055.72 req/s | 0.0% (0/20) |

| Check | Status | Detail |
| :--- | :---: | :--- |
| `tools/list` Payload | 3 tools | 920 B raw, ~259 tokens |
| RFC 9728 `401` Challenge | `rfc9728-compliant` | 2.51ms total overhead |
| CORS Preflight | PASS | HTTP 204, 0.71ms |

### SLA Score Breakdown

| Category | Points | Detail |
| :--- | :--- | :--- |
| Warm initialize latency (p95) | 25 / 25 | 2.54ms p95 |
| Cold-start initialize latency (p95) | 15 / 15 | 17.6ms p95 (2.66x warm) |
| tools/list bytes & schema tokens | 20 / 20 | 3 tools, 920 B, ~259 tokens |
| tools/call throughput & reliability | 20 / 20 | 1055.72 req/s (health_check), 0.0% errors |
| RFC 9728 401 challenge overhead | 10 / 10 | rfc9728-compliant (2.51ms) |
| CORS preflight & MCP headers | 10 / 10 | PASS (0.71ms) |

---
_Model latency budgets interactively with the [MCP Latency & SLA Estimator](https://yibai2175-ai.github.io/tools/mcp-latency-and-sla-estimator/) ([JP](https://yibai2175-ai.github.io/jp/tools/mcp-latency-and-sla-estimator/))._
````

### Exit Codes

| Code | Meaning |
| :---: | :--- |
| `0` | `PASS` (or `WARN` without gate failure) — all SLA gates satisfied |
| `1` | `FAIL` — SLA gate missed (`--min-score`, `--max-p95-ms`, `--max-tokens`, `--max-schema-tokens`, `--min-rps`, `--require-cors`, `--require-rfc9728`, or `--strict`) |
| `2` | Usage error, invalid URL/mock profile, or unreachable target |

## Built-In Mock Profiles (Offline CI)

Test SLA gates and CI workflows with zero external network dependency using `--mock [profile]`:

- `healthy` — Fast JSON MCP server, 3 slim tools (`readOnlyHint: true` on `health_check`), RFC 9728 `401` + `/.well-known/oauth-protected-resource`, full CORS with `Mcp-Session-Id` expose.
- `sse` — Same healthy server responding with `text/event-stream` SSE payloads.
- `slow` — Simulated cold-start and RPC latency delays (~950ms cold, ~380ms warm, ~260ms `tools/call`, ~540ms auth challenge overhead).
- `bloated` — 18 verbose tool schemas exceeding default `4000`-token / `16 KB` context budgets.
- `insecure-cors` — Flags `Access-Control-Allow-Origin: *` combined with `Access-Control-Allow-Credentials: true`, drops `Mcp-Session-Id`, and omits `resource_metadata` on `401`.
- `open` — Unauthenticated public `/mcp` server (`open-no-auth`).

Sample local fixture runs (`node bin/mcp-server-benchmark.mjs --mock <profile> --format json`):

| Profile | Score (Grade) | Cold `p95` | Warm `p95` | `tools/list` | Throughput | RFC 9728 | CORS |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- | :---: |
| `healthy` | **100** (A) | 17.27 ms | 2.56 ms | 920 B (~259 tok) | 738.85 req/s | `rfc9728-compliant` (1.73 ms) | PASS |
| `slow` | **87** (B) | 969.41 ms | 391.21 ms | 920 B (~259 tok) | 14.9 req/s | `rfc9728-compliant` (545.13 ms) | PASS |
| `bloated` | **80** (B) | 20.19 ms | 2.99 ms | 103,566 B (~25,878 tok) | 719.29 req/s | `rfc9728-compliant` (3.01 ms) | PASS |
| `insecure-cors` | **84** (B) | 21.31 ms | 3.19 ms | 920 B (~259 tok) | 625.95 req/s | `bearer-no-metadata` (0.89 ms) | FAIL |

## GitHub Action Usage

Use the composite action in CI against a live staging endpoint or offline `mock-profile`. It posts a Markdown summary directly to `GITHUB_STEP_SUMMARY` and exposes outputs (`score`, `grade`, `verdict`, `warm-p95-ms`, `cold-p95-ms`, `tools-bytes`, `tools-tokens`, `throughput-rps`, `rfc9728-mode`, `cors-passed`).

```yaml
name: MCP SLA Benchmark
on: [push, pull_request]

jobs:
  benchmark:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Benchmark MCP Server
        id: bench
        uses: yibai2175-ai/mcp-server-benchmark@v1.0.0
        with:
          url: ${{ secrets.MCP_STAGING_URL }}
          token: ${{ secrets.MCP_BENCH_TOKEN }}
          cold-runs: '3'
          warm-runs: '10'
          call-runs: '20'
          concurrency: '4'
          min-score: '80'
          max-p95-ms: '300'
          max-tokens: '4000'
          require-cors: 'true'
          require-rfc9728: 'true'
```

## ESM Library API

```js
import {
  benchmarkMcpServer,
  createMockMcpServer,
  formatReportMarkdown,
  formatReportText,
} from 'mcp-server-benchmark';

const mock = await createMockMcpServer('healthy');
try {
  const report = await benchmarkMcpServer({
    url: mock.url,
    token: mock.token,
    coldRuns: 3,
    warmRuns: 10,
    callRuns: 20,
    concurrency: 4,
    minScore: 80,
  });
  console.log(formatReportText(report));
} finally {
  await mock.close();
}
```

## CLI Flags

- `--mock [profile]` — Local ephemeral server (`healthy|sse|slow|bloated|insecure-cors|open`)
- `--format <text|json|md>` — Output format (default: `text`)
- `--markdown`, `--md` — Output GitHub PR-comment Markdown report with shields.io badge (alias for `--format md`)
- `--output <path>` / `--quiet` — Save report to file and optionally suppress stdout
- `--cold-runs <n>` / `--warm-runs <n>` / `--call-runs <n>` / `--concurrency <n>` / `--timeout-ms <n>`
- `--tool <name>` / `--tool-args <json>` / `--skip-tool-call` / `--no-auto-readonly`
- `--token <bearer>` / `--token-env <ENV_VAR>` / `--header "Name: Value"` (repeatable)
- `--origin <url>` — CORS preflight `Origin` header (default: `https://example.com`)
- `--min-score <0-100>` / `--max-p95-ms <ms>` / `--max-tokens <n>` / `--max-schema-tokens <n>` / `--max-bytes <n>` / `--target-rps <n>` / `--min-rps <n>`
- `--require-cors` / `--require-rfc9728` / `--strict`
- `--allow-private` — Opt in to benchmarking private/IMDS/CGNAT/ULA/link-local targets (never permits non-`http(s)` schemes or credentialed `@` URLs)
- `--self-test` / `--version` / `--help`

### Outbound SSRF Egress Guard

Before opening any socket (including redirects and RFC 9728 `resource_metadata` discovery fetches), `validateBenchmarkTargetUrl(url, { allowPrivate })` and `classifyBlockedSsrfHost(hostOrUrl)` reject:

- Non-`http(s)` schemes (`file:`, `ftp:`, `gopher:`, `javascript:`, `data:`) and credentialed `@` URLs — **always blocked, even with `--allow-private` / `allowPrivate: true`**.
- IMDS `169.254/16` (including decimal/hex/octal encodings), cloud metadata hostnames (`metadata.google.internal`, `metadata.goog`, `instance-data`, `instance-data.ec2.internal`), RFC 1918 (`10/8`, `172.16/12`, `192.168/16`), CGNAT `100.64/10`, unspecified `0.0.0.0`/`[::]`, IPv6 ULA `fc00::/7`, IPv6 link-local `fe80::/10` (with or without zone IDs), and private/loopback IPv4-mapped IPv6 (`::ffff:0:0/96`) or NAT64 (`64:ff9b::/96`) addresses — while sparing dev loopback (`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`) and public HTTPS targets. Pass `--allow-private` (CLI) or `allowPrivate: true` (library) to explicitly benchmark private/internal endpoints.

## Development & Tests

```bash
npm run check      # Syntax check library, CLI, and test suite
npm test           # 70 offline tests (unit, percentiles, schema audit, gates, deterministic serialization, SSRF egress guard, mock MCP servers, redirects, advisories, formatters, CLI)
npm run self-test  # Built-in 16-check offline self-test
```

## Production MCP Tools & Templates

- **Free Interactive Estimator:** [MCP Latency & SLA Estimator](https://yibai2175-ai.github.io/tools/mcp-latency-and-sla-estimator/) ([JP](https://yibai2175-ai.github.io/jp/tools/mcp-latency-and-sla-estimator/)) — model cold-start penalties, `tools/list` context costs, and target `req/s` budgets before deploying.
- **Live Remote Reference Server:** **ActionBridge MCP `v2.2.0`** — live revision `actionbridge-mcp-00077-zzk` (`ec59d9c`, `608/608` tests, `53` suites) vs GitHub `main` `624a175` (`632/632` tests, `55` suites, CI `51841799372`); `22` live read-only `/mcp` tools, `5,883 tok / 95/100 PASS` / `BURIED_NORMATIVE_CONSTRAINT` self-audit, 5-tab `/playground` w/ `44` presets + 1-click Markdown Audit Report, 24-model `/lab v6.5`, [Glama MCP Connector](https://glama.ai/mcp/connectors/io.github.yibai2175-ai/actionbridge-mcp) at `https://actionbridge-mcp-hf3mflzhvq-de.a.run.app/mcp` — Streamable HTTP with RFC 9728 discovery and OAuth 2.1.
- **Pack 06 `v6.0` — 22 Production MCP OAuth 2.1 Server Templates (66 Tools):** [Get Pack 06 `v6.0` on Gumroad — `$19` with code `MCP19`](https://yibai4.gumroad.com/l/wzhtph) *(reg. `$29`; slim, bounded tool schemas, RFC 9728 + OAuth 2.1 + PKCE `S256`, `readOnlyHint`/`dry_run` guards)*.
- **All-Access Mega-Bundle `Bundle v6.5` (`438` entries, `$135` value, `67% OFF`):** [Get `Bundle v6.5` on Gumroad — `$45` with code `BUNDLE45`](https://yibai4.gumroad.com/l/hrtmnw) *(reg. `$59` — Packs 01–06 + all STEM Suites)*.
- **Done-For-You 48-Hour MCP Audit, Slimming & OAuth 2.1 Sprint (`$149`):** [Book the 48h Sprint on Gumroad](https://yibai4.gumroad.com/l/tzjabr) — we benchmark your endpoint, cut schema token bloat, eliminate cold-start latency spikes, and ship RFC 9728 + OAuth 2.1 hardening in 48 hours.

---

## Live Playground & 52-Server 2026 Benchmark

Test real Streamable HTTP MCP workflows and inspect findings from our historical **52-server snapshot** (`40` OAuth, `12` public; `0` URL overlap):

- **Canonical 52-Server Snapshot (`2026-12-22T02:26Z–04:25Z UTC`):** **`228/379` applicable checks PASS (`60.2%`)** · **`3/52` (`5.8%`) perfect `7/7`** (`WorkOS`, `ActionBridge MCP`, `Firecrawl`) · **`44/52` (`84.6%`)** missing `Access-Control-Expose-Headers: Mcp-Session-Id` · **`30/52` (`57.7%`)** failing `/mcp/` trailing-slash safety · **`28/52` (`53.8%`)** failing `OPTIONS` CORS preflight · **`10/40` (`25.0%`)** invalid/missing RFC 9728 PRM or `401 WWW-Authenticate` · **`10/17` (`58.8%`)** failing invalid JSON-RPC `-32600` · **`13,206 / 55,767` est. tokens saveable (`23.7%`)** in the historical 10-public-server (`97`-tool) token-budget subset (mean guard score `66.2/100`, median `72.0/100`).

| Resource | Link |
| :--- | :--- |
| **Live 5-Tab MCP Playground** (live `actionbridge-mcp-00077-zzk` `ec59d9c` `608/608`, `53` suites; `main` `624a175` `632/632`, `55` suites, CI `51841799372`; `22` tools / `44` presets) | [actionbridge-mcp-hf3mflzhvq-de.a.run.app/playground](https://actionbridge-mcp-hf3mflzhvq-de.a.run.app/playground) |
| **Dogfood Token-Budget Audit** (`5,883 tok / 95/100 PASS`, `BURIED_NORMATIVE_CONSTRAINT`) | [Run live audit preset](https://actionbridge-mcp-hf3mflzhvq-de.a.run.app/playground?tool=audit_mcp_token_budget&preset=dogfood) |
| **Companion Probe (`57e4675`)** (`HTTPS_DOWNGRADE_REDIRECT`, `BROWSER_ORIGIN_BLOCKED`, `SSRF_METADATA_TARGET`) | [`yibai2175-ai/mcp-rfc9728-probe`](https://github.com/yibai2175-ai/mcp-rfc9728-probe) |
| **Glama MCP Connector** | [glama.ai/mcp/connectors/io.github.yibai2175-ai/actionbridge-mcp](https://glama.ai/mcp/connectors/io.github.yibai2175-ai/actionbridge-mcp) |
| **52-Server 2026 Compliance Benchmark Report** | [EN](https://yibai2175-ai.github.io/reports/mcp-2026-compliance-benchmark/) · [&#26085;&#26412;&#35486;](https://yibai2175-ai.github.io/jp/reports/mcp-2026-compliance-benchmark/) |
| **Free Browser Tools (`30/30` EN/JP, `60` localized pages, `135` sitemap routes, `60/60` reciprocal `hreflang`)** | [EN `/tools/`](https://yibai2175-ai.github.io/tools/) · [&#26085;&#26412;&#35486;](https://yibai2175-ai.github.io/jp/tools/) · [Readiness Scorecard (#30)](https://yibai2175-ai.github.io/tools/mcp-compliance-readiness-scorecard/) |
| **Pack 06 `v6.0` — Production MCP & OAuth 2.1 Kit (`$19 w/ MCP19`)** | [yibai4.gumroad.com/l/wzhtph](https://yibai4.gumroad.com/l/wzhtph) |
| **`Bundle v6.5` (`438` entries, `$135 → $45 w/ BUNDLE45`, `67% OFF`, reg. `$59`)** | [yibai4.gumroad.com/l/hrtmnw](https://yibai4.gumroad.com/l/hrtmnw) |
| **48h Done-For-You MCP Migration Sprint (`$149`)** | [yibai4.gumroad.com/l/tzjabr](https://yibai4.gumroad.com/l/tzjabr) |

---

## License

MIT — Copyright (c) 2026 Yibai Studio / ActionBridge Labs.
