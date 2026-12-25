import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  VERSION,
  auditToolsSchema,
  benchmarkMcpServer,
  classifyBlockedSsrfHost,
  computePercentile,
  computeSlaScore,
  createMockMcpServer,
  estimateTokens,
  evaluateBrowserOriginBlocked,
  evaluateBuriedNormativeConstraint,
  evaluateGates,
  evaluateHttpsDowngradeRedirect,
  formatReportJson,
  formatReportMarkdown,
  formatReportText,
  parseSseJsonRpc,
  parseWwwAuthenticate,
  runSelfTest,
  selectReadOnlyTool,
  summarizeLatencies,
  validateBenchmarkTargetUrl,
} from '../src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '../bin/mcp-server-benchmark.mjs');

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 20000,
  });
}

test('computePercentile handles empty and nearest-rank percentiles', () => {
  assert.equal(computePercentile([], 50), 0);
  const vals = [5, 10, 15, 20, 25, 30, 35, 40, 45, 50];
  assert.equal(computePercentile(vals, 0), 5);
  assert.equal(computePercentile(vals, 50), 25);
  assert.equal(computePercentile(vals, 95), 50);
  assert.equal(computePercentile(vals, 99), 50);
});

test('summarizeLatencies computes min, mean, p50, p95, p99, max', () => {
  const empty = summarizeLatencies([]);
  assert.equal(empty.count, 0);
  assert.equal(empty.p95Ms, 0);

  const stats = summarizeLatencies([40, 10, 30, 20, 50, -1, Number.NaN]);
  assert.equal(stats.count, 5);
  assert.equal(stats.minMs, 10);
  assert.equal(stats.meanMs, 30);
  assert.equal(stats.p50Ms, 30);
  assert.equal(stats.p95Ms, 50);
  assert.equal(stats.maxMs, 50);
});

test('estimateTokens scales monotonically with JSON schema size', () => {
  assert.equal(estimateTokens(''), 0);
  const small = estimateTokens({ name: 'ping', description: 'Check health' });
  const large = estimateTokens({
    name: 'workflow',
    description: 'Runs a complex enterprise pipeline. '.repeat(20),
  });
  assert.ok(small > 0);
  assert.ok(large > small * 5);
});

test('parseSseJsonRpc parses plain JSON and SSE event streams', () => {
  const jsonRes = parseSseJsonRpc('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}', 'application/json');
  assert.equal(jsonRes.transport, 'json');
  assert.equal(jsonRes.payload.result.ok, true);

  const sseBody = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"step":1}}\n\ndata: {"jsonrpc":"2.0","id":1,"result":{"step":2}}\n\n';
  const sseRes = parseSseJsonRpc(sseBody, 'text/event-stream');
  assert.equal(sseRes.transport, 'sse');
  assert.equal(sseRes.events, 2);
  assert.equal(sseRes.payload.result.step, 2);

  const invalid = parseSseJsonRpc('not-json', 'application/json');
  assert.equal(invalid.transport, 'invalid');
  assert.equal(invalid.payload, null);
});

test('parseWwwAuthenticate extracts RFC 9728 resource_metadata parameter', () => {
  const empty = parseWwwAuthenticate('');
  assert.equal(empty.present, false);
  assert.equal(empty.resourceMetadataUrl, null);

  const rfc = parseWwwAuthenticate(
    'Bearer realm="mcp", resource_metadata="https://api.example.com/.well-known/oauth-protected-resource", scope="mcp:read"'
  );
  assert.equal(rfc.present, true);
  assert.equal(rfc.scheme, 'Bearer');
  assert.equal(rfc.params.realm, 'mcp');
  assert.equal(rfc.resourceMetadataUrl, 'https://api.example.com/.well-known/oauth-protected-resource');
});

test('selectReadOnlyTool picks only zero-required-arg readOnlyHint tools', () => {
  assert.equal(selectReadOnlyTool([]), null);
  assert.equal(
    selectReadOnlyTool([
      { name: 'delete_item', annotations: { readOnlyHint: false }, inputSchema: { required: [] } },
      { name: 'search', annotations: { readOnlyHint: true }, inputSchema: { required: ['q'] } },
    ]),
    null
  );
  assert.equal(
    selectReadOnlyTool([
      { name: 'delete_item', annotations: { readOnlyHint: false }, inputSchema: { required: [] } },
      { name: 'health_check', annotations: { readOnlyHint: true }, inputSchema: { required: [] } },
    ]),
    'health_check'
  );
});

test('computeSlaScore awards 100/A for ideal metrics', () => {
  const sla = computeSlaScore({
    initialize: {
      authRequired: false,
      cold: { count: 3, succeeded: 3, failed: 0, latency: { p50Ms: 80, p95Ms: 120, p99Ms: 120 } },
      warm: { count: 10, succeeded: 10, failed: 0, latency: { p50Ms: 30, p95Ms: 50, p99Ms: 55 } },
      coldWarmRatio: 2.67,
    },
    toolsList: { evaluated: true, toolCount: 3, rawBytes: 900, schemaTokens: 250 },
    toolsCall: { evaluated: true, toolName: 'health_check', totalRequests: 20, succeeded: 20, failed: 0, throughputRps: 150 },
    rfc9728: { evaluated: true, mode: 'rfc9728-compliant', metadataStatus: 200, totalAuthChallengeOverheadMs: 40 },
    cors: { evaluated: true, passed: true, wildcardWithCredentials: false, exposesSessionId: true, preflightLatencyMs: 5, issues: [] },
  });
  assert.equal(sla.score, 100);
  assert.equal(sla.grade, 'A');
  assert.equal(sla.findings.length, 0);
});

test('computeSlaScore normalizes skipped tools/call gracefully', () => {
  const sla = computeSlaScore({
    initialize: {
      authRequired: false,
      cold: { count: 2, succeeded: 2, failed: 0, latency: { p50Ms: 40, p95Ms: 50 } },
      warm: { count: 4, succeeded: 4, failed: 0, latency: { p50Ms: 10, p95Ms: 15 } },
      coldWarmRatio: 4,
    },
    toolsList: { evaluated: true, toolCount: 2, rawBytes: 600, schemaTokens: 160 },
    toolsCall: { evaluated: false, reason: 'Skipped' },
    rfc9728: { evaluated: true, mode: 'rfc9728-compliant', metadataStatus: 200, totalAuthChallengeOverheadMs: 25 },
    cors: { evaluated: true, passed: true, wildcardWithCredentials: false, exposesSessionId: true, preflightLatencyMs: 4, issues: [] },
  });
  assert.equal(sla.evaluatedWeight, 80);
  assert.equal(sla.score, 100);
  assert.equal(sla.grade, 'A');
});

test('computeSlaScore penalizes slow latency, bloated payload, plain 401, and insecure CORS', () => {
  const sla = computeSlaScore({
    initialize: {
      authRequired: false,
      cold: { count: 2, succeeded: 2, failed: 0, latency: { p50Ms: 2500, p95Ms: 2900 } },
      warm: { count: 4, succeeded: 4, failed: 0, latency: { p50Ms: 1100, p95Ms: 1400 } },
      coldWarmRatio: 2.27,
    },
    toolsList: { evaluated: true, toolCount: 20, rawBytes: 40000, schemaTokens: 11000 },
    toolsCall: { evaluated: true, toolName: 'op', totalRequests: 10, succeeded: 7, failed: 3, throughputRps: 3 },
    rfc9728: { evaluated: true, mode: 'bearer-no-metadata', metadataStatus: null, totalAuthChallengeOverheadMs: 400 },
    cors: { evaluated: true, passed: false, wildcardWithCredentials: true, exposesSessionId: false, preflightLatencyMs: 8, issues: ['wildcard'] },
  });
  assert.ok(sla.score < 30, `Expected low score, got ${sla.score}`);
  assert.equal(sla.grade, 'F');
  assert.ok(sla.findings.some((f) => f.severity === 'high' && f.category === 'cors'));
  assert.ok(sla.findings.some((f) => f.category === 'rfc9728'));
});

test('evaluateGates enforces min-score, max-p95-ms, max-tokens, min-rps, cors, rfc9728, strict', () => {
  const baseReport = {
    score: 88,
    findings: [{ severity: 'low', category: 'cors', message: 'minor' }],
    initialize: { warm: { succeeded: 5, latency: { p95Ms: 200 } } },
    toolsList: { evaluated: true, schemaTokens: 1500 },
    toolsCall: { evaluated: true, throughputRps: 12 },
    cors: { passed: false },
    rfc9728: { mode: 'open-no-auth' },
  };
  assert.equal(evaluateGates(baseReport, { minScore: 80 }).exitCode, 0);
  assert.equal(evaluateGates(baseReport, { minScore: 95 }).exitCode, 1);
  assert.equal(evaluateGates(baseReport, { maxP95Ms: 150 }).exitCode, 1);
  assert.equal(evaluateGates(baseReport, { maxTokensGate: 1000 }).exitCode, 1);
  assert.equal(evaluateGates(baseReport, { minRps: 20 }).exitCode, 1);
  assert.equal(evaluateGates(baseReport, { requireCors: true }).exitCode, 1);
  assert.equal(evaluateGates(baseReport, { requireRfc9728: true }).exitCode, 1);
  assert.equal(evaluateGates(baseReport, { strict: true }).exitCode, 1);
});

test('mock healthy server passes full benchmark with RFC 9728 and CORS', async () => {
  const mock = await createMockMcpServer('healthy');
  try {
    const report = await benchmarkMcpServer({
      url: mock.url,
      token: mock.token,
      coldRuns: 3,
      warmRuns: 6,
      callRuns: 12,
      concurrency: 3,
    });
    assert.equal(report.exitCode, 0);
    assert.equal(report.verdict, 'PASS');
    assert.ok(report.score >= 90, `Expected >=90, got ${report.score}`);
    assert.equal(report.initialize.transport, 'json');
    assert.equal(report.initialize.cold.succeeded, 3);
    assert.equal(report.initialize.warm.succeeded, 6);
    assert.equal(report.toolsList.toolCount, 3);
    assert.ok(report.toolsList.rawBytes > 200);
    assert.ok(report.toolsList.schemaTokens > 50);
    assert.equal(report.toolsCall.toolName, 'health_check');
    assert.equal(report.toolsCall.succeeded, 12);
    assert.ok(report.toolsCall.throughputRps > 0);
    assert.equal(report.rfc9728.mode, 'rfc9728-compliant');
    assert.equal(report.rfc9728.metadataStatus, 200);
    assert.equal(report.cors.passed, true);
    assert.equal(report.cors.exposesSessionId, true);
    assert.equal(report.cors.wildcardWithCredentials, false);
  } finally {
    await mock.close();
  }
});

test('mock sse server parses text/event-stream responses cleanly', async () => {
  const mock = await createMockMcpServer('sse');
  try {
    const report = await benchmarkMcpServer({
      url: mock.url,
      token: mock.token,
      coldRuns: 2,
      warmRuns: 3,
      callRuns: 6,
    });
    assert.equal(report.exitCode, 0);
    assert.equal(report.initialize.transport, 'sse');
    assert.equal(report.toolsList.toolCount, 3);
    assert.equal(report.toolsCall.succeeded, 6);
  } finally {
    await mock.close();
  }
});

test('mock slow server triggers latency penalty and max-p95-ms gate failure', async () => {
  const mock = await createMockMcpServer('slow');
  try {
    const report = await benchmarkMcpServer({
      url: mock.url,
      token: mock.token,
      coldRuns: 1,
      warmRuns: 2,
      callRuns: 4,
      concurrency: 2,
      maxP95Ms: 100,
    });
    assert.equal(report.exitCode, 1);
    assert.equal(report.verdict, 'FAIL');
    assert.ok(report.initialize.cold.latency.p95Ms >= 400);
    assert.ok(report.initialize.warm.latency.p95Ms >= 140);
  } finally {
    await mock.close();
  }
});

test('mock bloated server fails token budget gate', async () => {
  const mock = await createMockMcpServer('bloated');
  try {
    const report = await benchmarkMcpServer({
      url: mock.url,
      token: mock.token,
      coldRuns: 1,
      warmRuns: 2,
      callRuns: 4,
      maxTokens: 4000,
      maxTokensGate: 4000,
    });
    assert.equal(report.exitCode, 1);
    assert.ok(report.toolsList.schemaTokens > 4000);
    assert.ok(report.toolsList.rawBytes > 16384);
    assert.equal(report.toolsList.largestTools.length, 3);
  } finally {
    await mock.close();
  }
});

test('mock insecure-cors server flags wildcard+credentials and missing resource_metadata', async () => {
  const mock = await createMockMcpServer('insecure-cors');
  try {
    const report = await benchmarkMcpServer({
      url: mock.url,
      token: mock.token,
      coldRuns: 1,
      warmRuns: 2,
      callRuns: 4,
      requireCors: true,
      requireRfc9728: true,
    });
    assert.equal(report.exitCode, 1);
    assert.equal(report.cors.wildcardWithCredentials, true);
    assert.equal(report.cors.passed, false);
    assert.equal(report.rfc9728.mode, 'bearer-no-metadata');
  } finally {
    await mock.close();
  }
});

test('mock open server reports open-no-auth mode cleanly', async () => {
  const mock = await createMockMcpServer('open');
  try {
    const report = await benchmarkMcpServer({
      url: mock.url,
      coldRuns: 2,
      warmRuns: 3,
      callRuns: 6,
    });
    assert.equal(report.exitCode, 0);
    assert.equal(report.rfc9728.mode, 'open-no-auth');
  } finally {
    await mock.close();
  }
});

test('auth-gated server without token still completes RFC 9728 and CORS checks', async () => {
  const mock = await createMockMcpServer('healthy');
  try {
    const report = await benchmarkMcpServer({
      url: mock.url,
      coldRuns: 1,
      warmRuns: 2,
      callRuns: 4,
    });
    assert.equal(report.initialize.authRequired, true);
    assert.equal(report.toolsList.evaluated, false);
    assert.equal(report.toolsCall.evaluated, false);
    assert.equal(report.rfc9728.mode, 'rfc9728-compliant');
    assert.equal(report.cors.passed, true);
  } finally {
    await mock.close();
  }
});

test('skipToolCall and explicit tool override behave properly', async () => {
  const mock = await createMockMcpServer('healthy');
  try {
    const skipped = await benchmarkMcpServer({
      url: mock.url,
      token: mock.token,
      coldRuns: 1,
      warmRuns: 2,
      skipToolCall: true,
    });
    assert.equal(skipped.toolsCall.evaluated, false);
    assert.match(skipped.toolsCall.reason, /skip-tool-call/i);

    const explicit = await benchmarkMcpServer({
      url: mock.url,
      token: mock.token,
      coldRuns: 1,
      warmRuns: 2,
      callRuns: 5,
      tool: 'search_docs',
      toolArgs: { query: 'mcp', limit: 2 },
    });
    assert.equal(explicit.toolsCall.evaluated, true);
    assert.equal(explicit.toolsCall.toolName, 'search_docs');
    assert.equal(explicit.toolsCall.succeeded, 5);
  } finally {
    await mock.close();
  }
});

test('formatters emit valid text, JSON, and Markdown reports with funnel link', async () => {
  const mock = await createMockMcpServer('healthy');
  try {
    const report = await benchmarkMcpServer({
      url: mock.url,
      token: mock.token,
      coldRuns: 1,
      warmRuns: 2,
      callRuns: 4,
    });
    const text = formatReportText(report);
    assert.match(text, /SLA Score:/);
    assert.match(text, /RFC 9728/);
    assert.match(text, /CORS Preflight:/);

    const json = JSON.parse(formatReportJson(report));
    assert.equal(json.version, VERSION);
    assert.equal(json.score, report.score);

    const md = formatReportMarkdown(report);
    assert.match(md, /## MCP Server Benchmark/);
    assert.match(md, /img\.shields\.io\/badge\/MCP_SLA-PASS-brightgreen/);
    assert.match(md, /\| Phase \| p50 \| p95 \| p99 \| RPS \| Error Rate \|/);
    assert.match(md, /0\.0% \(0\//);
    assert.match(md, /https:\/\/yibai2175-ai\.github\.io\/tools\/mcp-latency-and-sla-estimator\//);
    assert.match(md, /https:\/\/yibai2175-ai\.github\.io\/jp\/tools\/mcp-latency-and-sla-estimator\//);
  } finally {
    await mock.close();
  }
});

test('formatReportMarkdown renders shields.io WARN/FAIL badges and error rates', () => {
  const base = {
    version: VERSION,
    target: 'https://example.com/mcp',
    protocolVersion: '2025-06-18',
    score: 62,
    grade: 'D',
    initialize: {
      transport: 'json',
      coldWarmRatio: 3.1,
      cold: { count: 2, succeeded: 2, failed: 0, latency: { p50Ms: 120, p95Ms: 180, p99Ms: 180 } },
      warm: { count: 4, succeeded: 3, failed: 1, latency: { p50Ms: 40, p95Ms: 90, p99Ms: 90 } },
    },
    toolsList: { evaluated: true, toolCount: 3, rawBytes: 900, schemaTokens: 250 },
    toolsCall: {
      evaluated: true,
      toolName: 'health_check',
      totalRequests: 10,
      succeeded: 8,
      failed: 2,
      throughputRps: 42.5,
      latency: { p50Ms: 10, p95Ms: 25, p99Ms: 30 },
    },
    rfc9728: { mode: 'rfc9728-compliant', totalAuthChallengeOverheadMs: 15 },
    cors: { passed: true, corsStatus: 204, preflightLatencyMs: 2 },
    breakdown: [],
    findings: [{ severity: 'high', category: 'tools_call', message: '20% error rate' }],
    gateFailures: [],
  };

  const warnMd = formatReportMarkdown({ ...base, verdict: 'WARN' });
  assert.match(warnMd, /img\.shields\.io\/badge\/MCP_SLA-WARN-yellow/);
  assert.match(warnMd, /25\.0% \(1\/4\)/);
  assert.match(warnMd, /20\.0% \(2\/10\)/);
  assert.match(warnMd, /42\.5 req\/s/);

  const failMd = formatReportMarkdown({
    ...base,
    verdict: 'FAIL',
    gateFailures: ['SLA score 62 is below --min-score 75.'],
  });
  assert.match(failMd, /img\.shields\.io\/badge\/MCP_SLA-FAIL-red/);
  assert.match(failMd, /### Gate Failures/);
});

test('handles 307 redirect cleanly against local ephemeral server', async () => {
  const mock = await createMockMcpServer('open');
  const redirector = http.createServer((req, res) => {
    res.writeHead(307, { Location: mock.url });
    res.end();
  });
  await new Promise((resolve) => redirector.listen(0, '127.0.0.1', resolve));
  const rPort = redirector.address().port;
  try {
    const report = await benchmarkMcpServer({
      url: `http://127.0.0.1:${rPort}/old-mcp`,
      coldRuns: 1,
      warmRuns: 2,
      callRuns: 4,
    });
    assert.equal(report.initialize.cold.succeeded, 1);
    assert.equal(report.initialize.warm.succeeded, 2);
  } finally {
    redirector.closeAllConnections?.();
    await new Promise((resolve) => redirector.close(resolve));
    await mock.close();
  }
});

test('runSelfTest library helper passes completely offline', async () => {
  const res = await runSelfTest();
  assert.equal(res.passed, true);
  assert.equal(res.failed, 0);
  assert.ok(res.total >= 10);
});

test('CLI --version and --help return exit code 0', () => {
  const v = runCli(['--version']);
  assert.equal(v.status, 0);
  assert.equal(v.stdout.trim(), VERSION);

  const h = runCli(['--help']);
  assert.equal(h.status, 0);
  assert.match(h.stdout, /mcp-server-benchmark/);
  assert.match(h.stdout, /--mock/);
  assert.match(h.stdout, /--markdown/);
});

test('CLI --self-test returns exit code 0', () => {
  const res = runCli(['--self-test']);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /Self-test: .* passed/);
});

test('CLI --mock healthy --markdown outputs PR-comment report with PASS badge and summary table', () => {
  const res = runCli(['--mock', 'healthy', '--cold-runs', '2', '--warm-runs', '4', '--call-runs', '8', '--markdown']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /img\.shields\.io\/badge\/MCP_SLA-PASS-brightgreen/);
  assert.match(res.stdout, /\| Phase \| p50 \| p95 \| p99 \| RPS \| Error Rate \|/);
  assert.match(res.stdout, /req\/s/);
  assert.match(res.stdout, /0\.0% \(0\/8\)/);
  assert.match(res.stdout, /\/tools\/mcp-latency-and-sla-estimator\//);
  assert.match(res.stdout, /\/jp\/tools\/mcp-latency-and-sla-estimator\//);

  const alias = runCli(['--mock', 'healthy', '--cold-runs', '1', '--warm-runs', '2', '--call-runs', '4', '--md']);
  assert.equal(alias.status, 0, alias.stderr);
  assert.match(alias.stdout, /img\.shields\.io\/badge\/MCP_SLA-PASS-brightgreen/);
});

test('CLI --mock slow --markdown emits FAIL badge when --max-p95-ms is exceeded', () => {
  const res = runCli(['--mock', 'slow', '--cold-runs', '1', '--warm-runs', '2', '--call-runs', '4', '--max-p95-ms', '80', '--markdown']);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /img\.shields\.io\/badge\/MCP_SLA-FAIL-red/);
  assert.match(res.stdout, /### Gate Failures/);
});

test('CLI --mock healthy --format json and --output --quiet work cleanly', () => {
  const tmpFile = path.join(os.tmpdir(), `mcp-bench-test-${Date.now()}.json`);
  try {
    const res = runCli(['--mock', 'healthy', '--cold-runs', '2', '--warm-runs', '4', '--call-runs', '8', '--format', 'json', '--output', tmpFile, '--quiet']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), '');
    const parsed = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
    assert.equal(parsed.verdict, 'PASS');
    assert.ok(parsed.score >= 90);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});

test('CLI --mock slow fails with exit code 1 when --max-p95-ms is tight', () => {
  const res = runCli(['--mock', 'slow', '--cold-runs', '1', '--warm-runs', '2', '--call-runs', '4', '--max-p95-ms', '80']);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /FAIL/);
});

test('CLI invalid flags, unknown mock profile, and unreachable target exit with code 2', () => {
  assert.equal(runCli([]).status, 2);
  assert.equal(runCli(['--unknown-flag']).status, 2);
  assert.equal(runCli(['--mock', 'does-not-exist']).status, 2);
  assert.equal(runCli(['http://127.0.0.1:1/mcp', '--timeout-ms', '600', '--cold-runs', '1']).status, 2);
});

test('advisory HTTPS_DOWNGRADE_REDIRECT detects plaintext downgrade and passes clean HTTPS/non-redirect', () => {
  const downgraded = evaluateHttpsDowngradeRedirect({
    targetProtocol: 'https:',
    status: 307,
    location: 'http://api.example.com/mcp',
    trailingSlashUrl: 'https://api.example.com/mcp/',
    canonicalUrl: 'https://api.example.com/mcp',
  });
  assert.equal(downgraded.id, 'HTTPS_DOWNGRADE_REDIRECT');
  assert.equal(downgraded.status, 'FAIL');
  assert.equal(downgraded.severity, 'warning');
  assert.match(downgraded.remediation, /X-Forwarded-Proto/);

  const cleanRedirect = evaluateHttpsDowngradeRedirect({
    targetProtocol: 'https:',
    status: 308,
    location: 'https://api.example.com/mcp',
    trailingSlashUrl: 'https://api.example.com/mcp/',
    canonicalUrl: 'https://api.example.com/mcp',
  });
  assert.equal(cleanRedirect.status, 'PASS');
  assert.equal(cleanRedirect.remediation, null);

  const clean404 = evaluateHttpsDowngradeRedirect({
    targetProtocol: 'https:',
    status: 404,
    location: null,
  });
  assert.equal(clean404.status, 'PASS');

  const localhostExempt = evaluateHttpsDowngradeRedirect({
    targetProtocol: 'https:',
    status: 307,
    location: 'http://127.0.0.1:8080/mcp',
  });
  assert.equal(localhostExempt.status, 'PASS');

  const httpSkipped = evaluateHttpsDowngradeRedirect({
    targetProtocol: 'http:',
    status: 307,
    location: 'http://127.0.0.1:8080/mcp',
  });
  assert.equal(httpSkipped.status, 'SKIP');

  const missingStatus = evaluateHttpsDowngradeRedirect({
    targetProtocol: 'https:',
    status: null,
    location: null,
  });
  assert.equal(missingStatus.status, 'SKIP');
});

test('advisory BROWSER_ORIGIN_BLOCKED detects 403 block on browser Origin and passes matching status', () => {
  const blocked = evaluateBrowserOriginBlocked({
    origin: 'https://claude.ai',
    noOriginStatus: 401,
    originStatus: 403,
  });
  assert.equal(blocked.id, 'BROWSER_ORIGIN_BLOCKED');
  assert.equal(blocked.status, 'FAIL');
  assert.equal(blocked.severity, 'warning');
  assert.match(blocked.remediation, /Access-Control-Allow-Origin/);

  const allowed401 = evaluateBrowserOriginBlocked({
    origin: 'https://claude.ai',
    noOriginStatus: 401,
    originStatus: 401,
  });
  assert.equal(allowed401.status, 'PASS');
  assert.equal(allowed401.remediation, null);

  const allowed200 = evaluateBrowserOriginBlocked({
    origin: 'https://chatgpt.com',
    noOriginStatus: 200,
    originStatus: 200,
  });
  assert.equal(allowed200.status, 'PASS');

  const skippedBaseline = evaluateBrowserOriginBlocked({
    origin: 'https://claude.ai',
    noOriginStatus: 500,
    originStatus: 403,
  });
  assert.equal(skippedBaseline.status, 'SKIP');

  const skippedError = evaluateBrowserOriginBlocked({
    origin: 'https://claude.ai',
    noOriginStatus: 401,
    originStatus: null,
    originError: 'timeout',
  });
  assert.equal(skippedError.status, 'SKIP');
});

test('advisory BURIED_NORMATIVE_CONSTRAINT distinguishes buried vs front-loaded and concise descriptions', () => {
  const filler = 'Detailed multi-tenant enterprise workflow orchestration documentation and parameter semantics. '.repeat(4);

  const buried = evaluateBuriedNormativeConstraint([
    {
      name: 'sync_records',
      description: `${filler}Must not overwrite existing production records without explicit user approval.`,
    },
  ]);
  assert.equal(buried.id, 'BURIED_NORMATIVE_CONSTRAINT');
  assert.equal(buried.status, 'FAIL');
  assert.equal(buried.severity, 'warning');
  assert.equal(buried.evidence.flaggedTools, 1);
  assert.ok(buried.evidence.buriedClauses >= 1);
  assert.equal(buried.evidence.details[0].tool, 'sync_records');

  const frontLoaded = evaluateBuriedNormativeConstraint([
    {
      name: 'sync_records',
      description: `Must not overwrite existing records without approval. ${filler}`,
    },
  ]);
  assert.equal(frontLoaded.status, 'PASS');
  assert.equal(frontLoaded.evidence.flaggedTools, 0);
  assert.equal(frontLoaded.evidence.buriedClauses, 0);
  assert.ok(frontLoaded.evidence.totalNormativeClauses >= 1);

  const concise = evaluateBuriedNormativeConstraint([
    {
      name: 'delete_item',
      description: 'Deletes an item by ID. Requires explicit user confirmation and is irreversible.',
    },
  ]);
  assert.equal(concise.status, 'PASS');
  assert.equal(concise.evidence.buriedClauses, 0);

  const skipped = evaluateBuriedNormativeConstraint(null);
  assert.equal(skipped.status, 'SKIP');
});

test('benchmarkMcpServer exposes additive advisories without altering SLA score math', async () => {
  const filler = 'Detailed multi-tenant enterprise workflow orchestration documentation and parameter semantics. '.repeat(4);
  const srv = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host}`);
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version');
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (rpc.method === 'initialize' && req.headers.origin) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'origin_blocked' }));
      return;
    }
    if (rpc.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 's1' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'adv-test', version: '1.0.0' } } }));
      return;
    }
    if (rpc.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          tools: [
            {
              name: 'risky_sync',
              description: `${filler}Never delete production rows without approval.`,
              annotations: { readOnlyHint: true },
              inputSchema: { type: 'object', properties: {}, required: [] },
            },
          ],
        },
      }));
      return;
    }
    if (rpc.method === 'tools/call') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'ok' }], isError: false } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  try {
    const report = await benchmarkMcpServer({
      url: `http://127.0.0.1:${port}/mcp`,
      origin: 'https://claude.ai',
      coldRuns: 1,
      warmRuns: 2,
      callRuns: 2,
    });
    assert.ok(Array.isArray(report.advisories));
    assert.deepEqual(
      report.advisories.map((a) => a.id),
      ['HTTPS_DOWNGRADE_REDIRECT', 'BROWSER_ORIGIN_BLOCKED', 'BURIED_NORMATIVE_CONSTRAINT']
    );
    const byId = new Map(report.advisories.map((a) => [a.id, a]));
    assert.equal(byId.get('HTTPS_DOWNGRADE_REDIRECT').status, 'SKIP');
    assert.equal(byId.get('BROWSER_ORIGIN_BLOCKED').status, 'FAIL');
    assert.equal(byId.get('BURIED_NORMATIVE_CONSTRAINT').status, 'FAIL');

    // Score math and exit gates remain strictly unchanged by non-scoring advisories.
    const expectedSla = computeSlaScore({
      initialize: report.initialize,
      toolsList: report.toolsList,
      toolsCall: report.toolsCall,
      rfc9728: report.rfc9728,
      cors: report.cors,
    });
    assert.equal(report.score, expectedSla.score);
    assert.equal(report.rawPoints, expectedSla.rawPoints);
    assert.equal(report.grade, expectedSla.grade);
    assert.equal(report.exitCode, 0);

    const text = formatReportText(report);
    assert.match(text, /Advisories \(non-scoring\):/);
    assert.match(text, /BROWSER_ORIGIN_BLOCKED/);
    assert.match(text, /BURIED_NORMATIVE_CONSTRAINT/);

    const md = formatReportMarkdown(report);
    assert.match(md, /### Advisories \(Non-Scoring\)/);
    assert.match(md, /`HTTPS_DOWNGRADE_REDIRECT`/);
    assert.match(md, /`BROWSER_ORIGIN_BLOCKED`/);
    assert.match(md, /`BURIED_NORMATIVE_CONSTRAINT`/);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('classifyBlockedSsrfHost blocks IMDS 169.254/16 and non-canonical IPv4 encodings', () => {
  assert.equal(classifyBlockedSsrfHost('169.254.169.254'), 'imds-link-local');
  assert.equal(classifyBlockedSsrfHost('http://169.254.169.254/latest/meta-data/'), 'imds-link-local');
  assert.equal(classifyBlockedSsrfHost('http://169.254.0.1./mcp'), 'imds-link-local');
  assert.equal(classifyBlockedSsrfHost('http://0xa9fea9fe/mcp'), 'imds-link-local');
  assert.equal(classifyBlockedSsrfHost('http://2852039166/mcp'), 'imds-link-local');
  assert.equal(classifyBlockedSsrfHost('http://0251.0376.0251.0376/mcp'), 'imds-link-local');
});

test('classifyBlockedSsrfHost blocks cloud metadata hostnames and subdomains', () => {
  assert.equal(classifyBlockedSsrfHost('metadata.google.internal'), 'cloud-metadata-host');
  assert.equal(classifyBlockedSsrfHost('http://foo.metadata.google.internal/computeMetadata/v1/'), 'cloud-metadata-host');
  assert.equal(classifyBlockedSsrfHost('metadata.goog'), 'cloud-metadata-host');
  assert.equal(classifyBlockedSsrfHost('instance-data'), 'cloud-metadata-host');
  assert.equal(classifyBlockedSsrfHost('instance-data.ec2.internal'), 'cloud-metadata-host');
  assert.equal(classifyBlockedSsrfHost('sub.instance-data.'), 'cloud-metadata-host');
});

test('classifyBlockedSsrfHost blocks RFC 1918 private ranges', () => {
  assert.equal(classifyBlockedSsrfHost('10.0.0.1'), 'rfc1918-private');
  assert.equal(classifyBlockedSsrfHost('http://10.1/mcp'), 'rfc1918-private');
  assert.equal(classifyBlockedSsrfHost('172.16.0.1'), 'rfc1918-private');
  assert.equal(classifyBlockedSsrfHost('172.31.255.254'), 'rfc1918-private');
  assert.equal(classifyBlockedSsrfHost('192.168.1.10'), 'rfc1918-private');
  assert.equal(classifyBlockedSsrfHost('172.15.255.254'), null);
  assert.equal(classifyBlockedSsrfHost('172.32.0.1'), null);
});

test('classifyBlockedSsrfHost blocks CGNAT 100.64/10 while sparing adjacent public IPs', () => {
  assert.equal(classifyBlockedSsrfHost('100.64.0.1'), 'cgnat-rfc6598');
  assert.equal(classifyBlockedSsrfHost('100.127.255.254'), 'cgnat-rfc6598');
  assert.equal(classifyBlockedSsrfHost('100.63.255.254'), null);
  assert.equal(classifyBlockedSsrfHost('100.128.0.1'), null);
});

test('classifyBlockedSsrfHost blocks dotted and hex IPv4-mapped IPv6 private/IMDS/loopback', () => {
  assert.equal(classifyBlockedSsrfHost('[::ffff:169.254.169.254]'), 'ipv4-mapped-ipv6:imds-link-local');
  assert.equal(classifyBlockedSsrfHost('http://[::ffff:a9fe:a9fe]/mcp'), 'ipv4-mapped-ipv6:imds-link-local');
  assert.equal(classifyBlockedSsrfHost('[::ffff:10.0.0.1]'), 'ipv4-mapped-ipv6:rfc1918-private');
  assert.equal(classifyBlockedSsrfHost('[::ffff:127.0.0.1]'), 'ipv4-mapped-ipv6:loopback-bypass');
  assert.equal(classifyBlockedSsrfHost('[::ffff:100.64.0.1]'), 'ipv4-mapped-ipv6:cgnat-rfc6598');
  assert.equal(classifyBlockedSsrfHost('[::ffff:1.1.1.1]'), null);
});

test('classifyBlockedSsrfHost blocks NAT64 64:ff9b::/96 private/IMDS/loopback while sparing public', () => {
  assert.equal(classifyBlockedSsrfHost('[64:ff9b::169.254.169.254]'), 'nat64-rfc6052:imds-link-local');
  assert.equal(classifyBlockedSsrfHost('http://[64:ff9b::a9fe:a9fe]/mcp'), 'nat64-rfc6052:imds-link-local');
  assert.equal(classifyBlockedSsrfHost('[64:ff9b::10.0.0.1]'), 'nat64-rfc6052:rfc1918-private');
  assert.equal(classifyBlockedSsrfHost('[64:ff9b::127.0.0.1]'), 'nat64-rfc6052:loopback-bypass');
  assert.equal(classifyBlockedSsrfHost('[64:ff9b::101:101]'), null);
});

test('classifyBlockedSsrfHost blocks IPv6 ULA fc00::/7 and link-local fe80::/10 with zone IDs', () => {
  assert.equal(classifyBlockedSsrfHost('[fc00::1]'), 'ipv6-ula');
  assert.equal(classifyBlockedSsrfHost('[fd12:3456:789a::1]'), 'ipv6-ula');
  assert.equal(classifyBlockedSsrfHost('[fe80::1]'), 'ipv6-link-local');
  assert.equal(classifyBlockedSsrfHost('fe80::1%eth0'), 'ipv6-link-local');
  assert.equal(classifyBlockedSsrfHost('http://[fe80::1%eth0]:8080/mcp'), 'ipv6-link-local');
  assert.equal(classifyBlockedSsrfHost('http://[fe80::1%25eth0]:8080/mcp'), 'ipv6-link-local');
});

test('classifyBlockedSsrfHost blocks unspecified addresses and spares dev loopback and public hosts', () => {
  assert.equal(classifyBlockedSsrfHost('0.0.0.0'), 'unspecified-ipv4');
  assert.equal(classifyBlockedSsrfHost('http://0.0.0.0:3000/mcp'), 'unspecified-ipv4');
  assert.equal(classifyBlockedSsrfHost('[::]'), 'unspecified-ipv6');
  assert.equal(classifyBlockedSsrfHost('http://localhost:3000/mcp'), null);
  assert.equal(classifyBlockedSsrfHost('http://dev.localhost:3000/mcp'), null);
  assert.equal(classifyBlockedSsrfHost('http://127.0.0.1:3000/mcp'), null);
  assert.equal(classifyBlockedSsrfHost('http://[::1]:3000/mcp'), null);
  assert.equal(classifyBlockedSsrfHost('https://mcp.example.com/mcp'), null);
});

test('validateBenchmarkTargetUrl always rejects non-http(s) schemes even with allowPrivate: true', () => {
  for (const bad of [
    'file:///etc/passwd',
    'ftp://example.com/mcp',
    'gopher://127.0.0.1:6379/',
    'javascript:alert(1)',
    'data:text/plain,hello',
  ]) {
    assert.throws(() => validateBenchmarkTargetUrl(bad), /Blocked unsafe URL scheme/);
    assert.throws(() => validateBenchmarkTargetUrl(bad, { allowPrivate: true }), /Blocked unsafe URL scheme/);
  }
});

test('validateBenchmarkTargetUrl always rejects credentialed @ URLs even with allowPrivate: true', () => {
  for (const bad of [
    'https://user:pass@example.com/mcp',
    'http://admin@127.0.0.1:3000/mcp',
    'http://127.0.0.1\\@169.254.169.254/mcp',
    'https://:secret@mcp.example.com/mcp',
  ]) {
    assert.throws(() => validateBenchmarkTargetUrl(bad), /Blocked credentialed URL/);
    assert.throws(() => validateBenchmarkTargetUrl(bad, { allowPrivate: true }), /Blocked credentialed URL/);
  }
  const ok = validateBenchmarkTargetUrl('https://mcp.example.com/mcp?contact=user@example.com');
  assert.equal(ok.hostname, 'mcp.example.com');
});

test('benchmarkMcpServer blocks SSRF targets before sending any HTTP request (fetchCount === 0)', async () => {
  const blockedUrls = [
    'http://169.254.169.254/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://10.0.0.1:3000/mcp',
    'http://172.16.0.1:3000/mcp',
    'http://192.168.1.50:3000/mcp',
    'http://100.64.0.1:3000/mcp',
    'http://[::ffff:169.254.169.254]/mcp',
    'http://[::ffff:a9fe:a9fe]/mcp',
    'http://[64:ff9b::169.254.169.254]/mcp',
    'http://[64:ff9b::127.0.0.1]/mcp',
    'http://[fc00::1]:3000/mcp',
    'http://[fe80::1%eth0]:3000/mcp',
    'http://[fe80::1%25eth0]:3000/mcp',
    'http://0.0.0.0:3000/mcp',
    'http://[::]:3000/mcp',
  ];

  let fetchCount = 0;
  const origHttpReq = http.request;
  const origHttpsReq = https.request;
  http.request = (...args) => {
    fetchCount += 1;
    return origHttpReq.apply(http, args);
  };
  https.request = (...args) => {
    fetchCount += 1;
    return origHttpsReq.apply(https, args);
  };
  try {
    for (const url of blockedUrls) {
      await assert.rejects(() => benchmarkMcpServer({ url, coldRuns: 1, warmRuns: 1, callRuns: 0 }), /Blocked SSRF egress target/);
    }
    assert.equal(fetchCount, 0);
  } finally {
    http.request = origHttpReq;
    https.request = origHttpsReq;
  }
});

test('benchmarkMcpServer blocks non-http(s) and credentialed URLs with fetchCount === 0', async () => {
  let fetchCount = 0;
  const origHttpReq = http.request;
  const origHttpsReq = https.request;
  http.request = (...args) => {
    fetchCount += 1;
    return origHttpReq.apply(http, args);
  };
  https.request = (...args) => {
    fetchCount += 1;
    return origHttpsReq.apply(https, args);
  };
  try {
    await assert.rejects(() => benchmarkMcpServer({ url: 'file:///etc/passwd', allowPrivate: true }), /Blocked unsafe URL scheme/);
    await assert.rejects(() => benchmarkMcpServer({ url: 'https://user:pass@example.com/mcp', allowPrivate: true }), /Blocked credentialed URL/);
    assert.equal(fetchCount, 0);
  } finally {
    http.request = origHttpReq;
    https.request = origHttpsReq;
  }
});

test('benchmarkMcpServer blocks redirects pointing to IMDS without issuing follow-up request', async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;

  let blockedAttemptCount = 0;
  const origHttpReq = http.request;
  http.request = (url, ...rest) => {
    const host = url instanceof URL ? url.hostname : String(url);
    if (host.includes('169.254.169.254')) {
      blockedAttemptCount += 1;
      throw new Error('Should never dial IMDS');
    }
    return origHttpReq.call(http, url, ...rest);
  };
  try {
    await assert.rejects(
      () => benchmarkMcpServer({ url: `http://127.0.0.1:${port}/mcp`, coldRuns: 1, warmRuns: 1, callRuns: 0 }),
      /Blocked SSRF egress target/
    );
    assert.equal(blockedAttemptCount, 0);
  } finally {
    http.request = origHttpReq;
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('benchmarkMcpServer blocks RFC 9728 resource_metadata pointing to IMDS without dialing it', async () => {
  const srv = http.createServer((req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'content-type, authorization, mcp-session-id',
      });
      res.end();
      return;
    }
    res.writeHead(401, {
      'Content-Type': 'application/json',
      'WWW-Authenticate': 'Bearer resource_metadata="http://169.254.169.254/latest/meta-data/"',
    });
    res.end(JSON.stringify({ error: 'unauthorized' }));
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;

  let blockedAttemptCount = 0;
  const origHttpReq = http.request;
  http.request = (url, ...rest) => {
    const host = url instanceof URL ? url.hostname : String(url);
    if (host.includes('169.254.169.254')) {
      blockedAttemptCount += 1;
      throw new Error('Should never dial IMDS metadata');
    }
    return origHttpReq.call(http, url, ...rest);
  };
  try {
    const report = await benchmarkMcpServer({
      url: `http://127.0.0.1:${port}/mcp`,
      coldRuns: 1,
      warmRuns: 1,
      callRuns: 0,
    });
    assert.equal(report.rfc9728.metadataStatus, 0);
    assert.equal(blockedAttemptCount, 0);
  } finally {
    http.request = origHttpReq;
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('benchmarkMcpServer allows private IP when allowPrivate: true is explicitly passed', async () => {
  const validated = validateBenchmarkTargetUrl('http://10.0.0.1:3000/mcp', { allowPrivate: true });
  assert.equal(validated.hostname, '10.0.0.1');

  let reachedTransport = 0;
  const origHttpReq = http.request;
  http.request = (url, opts, cb) => {
    reachedTransport += 1;
    const req = new http.ClientRequest({ ...opts, hostname: '127.0.0.1', port: 1 });
    process.nextTick(() => req.destroy(new Error('SENTINEL_TRANSPORT_REACHED')));
    return req;
  };
  try {
    await assert.rejects(
      () => benchmarkMcpServer({ url: 'http://10.0.0.1:3000/mcp', allowPrivate: true, coldRuns: 1, warmRuns: 1, callRuns: 0 }),
      /SENTINEL_TRANSPORT_REACHED/
    );
    assert.equal(reachedTransport, 1);
  } finally {
    http.request = origHttpReq;
  }
});

test('CLI blocks SSRF targets by default (exit 2) and supports --allow-private opt-in', () => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--allow-private/);

  const blocked = runCli(['http://169.254.169.254/latest/meta-data/']);
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /Blocked SSRF egress target/);

  const badScheme = runCli(['file:///etc/passwd', '--allow-private']);
  assert.equal(badScheme.status, 2);
  assert.match(badScheme.stderr, /Blocked unsafe URL scheme/);

  const credUrl = runCli(['https://user:pass@127.0.0.1/mcp', '--allow-private']);
  assert.equal(credUrl.status, 2);
  assert.match(credUrl.stderr, /Blocked credentialed URL/);

  const optIn = runCli(['http://10.0.0.1:1/mcp', '--allow-private', '--cold-runs', '1', '--warm-runs', '1', '--call-runs', '0', '--timeout-ms', '500']);
  assert.equal(optIn.status, 2);
  assert.doesNotMatch(optIn.stderr, /Blocked SSRF egress target/);
});

test('computePercentile handles n=0, n=1, n=2, and non-finite entries', () => {
  assert.equal(computePercentile(null, 50), 0);
  assert.equal(computePercentile([], 95), 0);
  assert.equal(computePercentile([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY], 95), 0);
  assert.equal(computePercentile([42.126], 0), 42.13);
  assert.equal(computePercentile([42.126], 50), 42.13);
  assert.equal(computePercentile([42.126], 99), 42.13);
  assert.equal(computePercentile([90, 10], 0), 10);
  assert.equal(computePercentile([90, 10], 50), 10);
  assert.equal(computePercentile([90, 10], 51), 90);
  assert.equal(computePercentile([90, 10], 95), 90);
  assert.equal(computePercentile([90, 10], 100), 90);
});

test('computePercentile sorts unsorted input without mutating caller array', () => {
  const unsorted = [50, 10, 40, 20, 30];
  const snapshot = [...unsorted];
  assert.equal(computePercentile(unsorted, 20), 10);
  assert.equal(computePercentile(unsorted, 50), 30);
  assert.equal(computePercentile(unsorted, 95), 50);
  assert.deepEqual(unsorted, snapshot);
});

test('computePercentile clamps out-of-range and NaN percentiles deterministically', () => {
  const vals = [30, 10, 20];
  assert.equal(computePercentile(vals, -25), 10);
  assert.equal(computePercentile(vals, Number.NaN), 10);
  assert.equal(computePercentile(vals, 150), 30);
  assert.equal(computePercentile(vals, Number.POSITIVE_INFINITY), 10);
});

test('summarizeLatencies handles n=1 and n=2 unsorted samples deterministically without mutation', () => {
  const single = [12.345];
  assert.deepEqual(summarizeLatencies(single), {
    count: 1,
    minMs: 12.35,
    meanMs: 12.35,
    p50Ms: 12.35,
    p95Ms: 12.35,
    p99Ms: 12.35,
    maxMs: 12.35,
  });

  const pair = [50, 10];
  assert.deepEqual(summarizeLatencies(pair), {
    count: 2,
    minMs: 10,
    meanMs: 30,
    p50Ms: 10,
    p95Ms: 50,
    p99Ms: 50,
    maxMs: 50,
  });
  assert.deepEqual(pair, [50, 10]);
});

test('summarizeLatencies ignores Infinity, -Infinity, strings, and null entries', () => {
  const res = summarizeLatencies([25, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '10', null, undefined, -5, 15]);
  assert.deepEqual(res, {
    count: 2,
    minMs: 15,
    meanMs: 20,
    p50Ms: 15,
    p95Ms: 25,
    p99Ms: 25,
    maxMs: 25,
  });
});

test('auditToolsSchema handles empty and non-array inputs deterministically', () => {
  const expected = {
    toolCount: 0,
    totalSchemaChars: 0,
    estimatedTokens: 0,
    missingDestructiveHintCount: 0,
    missingDestructiveHintTools: [],
    missingReadOnlyHintCount: 0,
    missingAnnotationsCount: 0,
    invalidToolEntries: 0,
  };
  assert.deepEqual(auditToolsSchema([]), expected);
  assert.deepEqual(auditToolsSchema(null), expected);
  assert.deepEqual(auditToolsSchema(undefined), expected);
});

test('auditToolsSchema computes totalSchemaChars, estimatedTokens, and missing destructiveHint count', () => {
  const tools = [
    { name: 'alpha', description: 'Read status.', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } },
    { name: 'beta', description: 'Delete row.', annotations: { readOnlyHint: false, destructiveHint: true }, inputSchema: { type: 'object', properties: {} } },
    { name: 'gamma', description: 'Update row.', annotations: { readOnlyHint: false, destructiveHint: false }, inputSchema: { type: 'object', properties: {} } },
  ];
  const audit = auditToolsSchema(tools);
  const expectedChars = tools.reduce((acc, t) => acc + JSON.stringify(t).length, 0);
  assert.equal(audit.toolCount, 3);
  assert.equal(audit.totalSchemaChars, expectedChars);
  assert.equal(audit.estimatedTokens, estimateTokens(JSON.stringify(tools)));
  assert.equal(audit.missingDestructiveHintCount, 1);
  assert.deepEqual(audit.missingDestructiveHintTools, ['alpha']);
  assert.equal(audit.missingReadOnlyHintCount, 0);
  assert.equal(audit.missingAnnotationsCount, 0);
  assert.equal(audit.invalidToolEntries, 0);
});

test('auditToolsSchema sorts missingDestructiveHintTools deterministically regardless of input order', () => {
  const toolsA = [
    { name: 'zeta_tool', annotations: { readOnlyHint: true } },
    { name: 'alpha_tool', annotations: { readOnlyHint: true } },
    { name: 'mid_tool', annotations: { readOnlyHint: false, destructiveHint: false } },
  ];
  const toolsB = [...toolsA].reverse();
  const auditA = auditToolsSchema(toolsA);
  const auditB = auditToolsSchema(toolsB);
  assert.deepEqual(auditA.missingDestructiveHintTools, ['alpha_tool', 'zeta_tool']);
  assert.deepEqual(auditB.missingDestructiveHintTools, ['alpha_tool', 'zeta_tool']);
  assert.equal(auditA.totalSchemaChars, auditB.totalSchemaChars);
  assert.equal(auditA.missingDestructiveHintCount, auditB.missingDestructiveHintCount);
});

test('auditToolsSchema flags missing annotations object and non-boolean destructiveHint values', () => {
  const audit = auditToolsSchema([
    { name: 'no_ann', description: 'Missing annotations.' },
    { name: 'array_ann', annotations: [] },
    { name: 'string_hint', annotations: { destructiveHint: 'false', readOnlyHint: 'true' } },
  ]);
  assert.equal(audit.toolCount, 3);
  assert.equal(audit.missingAnnotationsCount, 2);
  assert.equal(audit.missingDestructiveHintCount, 3);
  assert.equal(audit.missingReadOnlyHintCount, 3);
  assert.deepEqual(audit.missingDestructiveHintTools, ['array_ann', 'no_ann', 'string_hint']);
});

test('auditToolsSchema skips invalid non-object tool entries while recording invalidToolEntries', () => {
  const validTool = { name: 'ok_tool', annotations: { readOnlyHint: true, destructiveHint: false } };
  const audit = auditToolsSchema([null, 'bad', 123, [], validTool]);
  assert.equal(audit.toolCount, 5);
  assert.equal(audit.invalidToolEntries, 4);
  assert.equal(audit.totalSchemaChars, JSON.stringify(validTool).length);
  assert.equal(audit.estimatedTokens, estimateTokens(JSON.stringify([validTool])));
  assert.equal(audit.missingDestructiveHintCount, 0);
});

test('auditToolsSchema reports zero missing hints when all tools declare boolean annotations', () => {
  const audit = auditToolsSchema([
    { name: 'read_item', annotations: { readOnlyHint: true, destructiveHint: false } },
    { name: 'purge_item', annotations: { readOnlyHint: false, destructiveHint: true } },
  ]);
  assert.equal(audit.missingDestructiveHintCount, 0);
  assert.deepEqual(audit.missingDestructiveHintTools, []);
  assert.equal(audit.missingReadOnlyHintCount, 0);
  assert.equal(audit.missingAnnotationsCount, 0);
});

test('benchmarkMcpServer populates additive schemaAudit metrics without altering SLA score math', async () => {
  const mock = await createMockMcpServer('healthy');
  try {
    const report = await benchmarkMcpServer({
      url: mock.url,
      token: mock.token,
      coldRuns: 1,
      warmRuns: 2,
      callRuns: 4,
    });
    assert.ok(report.toolsList.totalSchemaChars > 0);
    assert.equal(report.toolsList.estimatedTokens, report.toolsList.schemaTokens);
    assert.equal(report.toolsList.missingDestructiveHintCount, 2);
    assert.deepEqual(report.toolsList.schemaAudit.missingDestructiveHintTools, ['health_check', 'search_docs']);

    const expectedSla = computeSlaScore({
      initialize: report.initialize,
      toolsList: report.toolsList,
      toolsCall: report.toolsCall,
      rfc9728: report.rfc9728,
      cors: report.cors,
    });
    assert.equal(report.score, expectedSla.score);
    assert.equal(report.rawPoints, expectedSla.rawPoints);
    assert.equal(report.grade, expectedSla.grade);
  } finally {
    await mock.close();
  }
});

test('benchmarkMcpServer populates zeroed schemaAudit on auth-gated 401 skip', async () => {
  const mock = await createMockMcpServer('healthy');
  try {
    const report = await benchmarkMcpServer({
      url: mock.url,
      coldRuns: 1,
      warmRuns: 1,
      callRuns: 0,
    });
    assert.equal(report.toolsList.evaluated, false);
    assert.equal(report.toolsList.totalSchemaChars, 0);
    assert.equal(report.toolsList.estimatedTokens, 0);
    assert.equal(report.toolsList.missingDestructiveHintCount, 0);
    assert.deepEqual(report.toolsList.schemaAudit.missingDestructiveHintTools, []);
  } finally {
    await mock.close();
  }
});

test('evaluateGates enforces maxSchemaTokens using estimatedTokens and falls back to schemaTokens', () => {
  const withEstimated = {
    score: 95,
    findings: [],
    initialize: { warm: { succeeded: 2, latency: { p95Ms: 10 } } },
    toolsList: { evaluated: true, schemaTokens: 200, estimatedTokens: 350 },
    toolsCall: { evaluated: false },
    cors: { passed: true },
    rfc9728: { mode: 'rfc9728-compliant' },
  };
  assert.equal(evaluateGates(withEstimated, { maxSchemaTokens: 400 }).exitCode, 0);
  const failedEst = evaluateGates(withEstimated, { maxSchemaTokens: 300 });
  assert.equal(failedEst.exitCode, 1);
  assert.match(failedEst.gateFailures[0], /--max-schema-tokens 300/);

  const legacyFallback = {
    ...withEstimated,
    toolsList: { evaluated: true, schemaTokens: 250 },
  };
  assert.equal(evaluateGates(legacyFallback, { maxSchemaTokens: 250 }).exitCode, 0);
  assert.equal(evaluateGates(legacyFallback, { maxSchemaTokens: 249 }).exitCode, 1);
});

test('evaluateGates ignores empty string, null, undefined, and NaN optional thresholds', () => {
  const report = {
    score: 95,
    findings: [],
    initialize: { warm: { succeeded: 2, latency: { p95Ms: 50 } } },
    toolsList: { evaluated: true, schemaTokens: 300, estimatedTokens: 300 },
    toolsCall: { evaluated: true, throughputRps: 100 },
    cors: { passed: true },
    rfc9728: { mode: 'rfc9728-compliant' },
  };
  for (const blank of ['', null, undefined, Number.NaN]) {
    const res = evaluateGates(report, {
      maxP95Ms: blank,
      maxTokensGate: blank,
      maxSchemaTokens: blank,
      minRps: blank,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.gateFailures.length, 0);
  }
});

test('evaluateGates handles maxP95Ms=0 and maxSchemaTokens=0 boundary checks', () => {
  const report = {
    score: 95,
    findings: [],
    initialize: { warm: { succeeded: 2, latency: { p95Ms: 0.5 } } },
    toolsList: { evaluated: true, schemaTokens: 1, estimatedTokens: 1 },
    toolsCall: { evaluated: false },
    cors: { passed: true },
    rfc9728: { mode: 'rfc9728-compliant' },
  };
  const res = evaluateGates(report, { maxP95Ms: 0, maxSchemaTokens: 0 });
  assert.equal(res.exitCode, 1);
  assert.equal(res.gateFailures.length, 2);
});

test('evaluateGates skips maxSchemaTokens when toolsList is not evaluated', () => {
  const report = {
    score: 90,
    findings: [],
    initialize: { warm: { succeeded: 0, latency: { p95Ms: 0 } } },
    toolsList: { evaluated: false, schemaTokens: 9999, estimatedTokens: 9999 },
    toolsCall: { evaluated: false },
    cors: { passed: true },
    rfc9728: { mode: 'rfc9728-compliant' },
  };
  const res = evaluateGates(report, { maxSchemaTokens: 10 });
  assert.equal(res.exitCode, 0);
});

test('formatReportJson produces byte-for-byte identical output regardless of object key insertion order', () => {
  const reportA = {
    verdict: 'PASS',
    score: 100,
    nested: { z: 1, a: 2, deep: { b: true, a: false } },
    arr: [{ y: 2, x: 1 }, { b: 4, a: 3 }],
  };
  const reportB = {
    arr: [{ x: 1, y: 2 }, { a: 3, b: 4 }],
    nested: { deep: { a: false, b: true }, a: 2, z: 1 },
    score: 100,
    verdict: 'PASS',
  };
  const jsonA = formatReportJson(reportA);
  const jsonB = formatReportJson(reportB);
  assert.equal(jsonA, jsonB);
  assert.deepEqual(JSON.parse(jsonA), reportA);
  assert.ok(jsonA.indexOf('"arr"') < jsonA.indexOf('"nested"'));
  assert.ok(jsonA.indexOf('"nested"') < jsonA.indexOf('"score"'));
});

test('formatReportMarkdown and formatReportText produce deterministic output with schema audit metrics', async () => {
  const mock = await createMockMcpServer('healthy');
  try {
    const report = await benchmarkMcpServer({
      url: mock.url,
      token: mock.token,
      coldRuns: 1,
      warmRuns: 2,
      callRuns: 2,
    });
    const text1 = formatReportText(report);
    const text2 = formatReportText(report);
    assert.equal(text1, text2);
    assert.match(text1, /schema chars/);
    assert.match(text1, /2 missing destructiveHint/);

    const md1 = formatReportMarkdown(report);
    const md2 = formatReportMarkdown(report);
    assert.equal(md1, md2);
    assert.match(md1, /schema chars/);
    assert.match(md1, /2 missing destructiveHint/);
  } finally {
    await mock.close();
  }
});

test('CLI --max-schema-tokens passes within budget and fails (exit 1) when exceeded without altering SLA score', () => {
  const pass = runCli(['--mock', 'healthy', '--cold-runs', '1', '--warm-runs', '2', '--call-runs', '2', '--max-schema-tokens', '500', '--format', 'json']);
  assert.equal(pass.status, 0, pass.stderr);
  const passJson = JSON.parse(pass.stdout);

  const fail = runCli(['--mock', 'healthy', '--cold-runs', '1', '--warm-runs', '2', '--call-runs', '2', '--max-schema-tokens', '100', '--format', 'json']);
  assert.equal(fail.status, 1, fail.stderr);
  const failJson = JSON.parse(fail.stdout);

  assert.equal(failJson.verdict, 'FAIL');
  assert.ok(failJson.gateFailures.some((f) => f.includes('--max-schema-tokens 100')));
  // Opt-in gate does not lower the 0-100 SLA score itself.
  assert.equal(failJson.score, passJson.score);
});

test('CLI --max-schema-tokens rejects invalid values with exit 2 and --help documents the flag', () => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--max-schema-tokens/);

  assert.equal(runCli(['--mock', 'healthy', '--max-schema-tokens', '-1']).status, 2);
  assert.equal(runCli(['--mock', 'healthy', '--max-schema-tokens', 'abc']).status, 2);
  assert.equal(runCli(['--mock', 'healthy', '--max-schema-tokens', '12.5']).status, 2);
});

