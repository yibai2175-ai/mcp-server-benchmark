#!/usr/bin/env node
import fs from 'node:fs';
import {
  DEFAULTS,
  MOCK_PROFILES,
  VERSION,
  benchmarkMcpServer,
  createMockMcpServer,
  formatReportJson,
  formatReportMarkdown,
  formatReportText,
  runSelfTest,
} from '../src/index.mjs';

const VALID_FORMATS = new Set(['text', 'json', 'md', 'markdown']);

function printHelp() {
  const text = `mcp-server-benchmark v${VERSION}
Zero-dependency Node 22 CLI to benchmark Streamable HTTP MCP servers.

Usage:
  mcp-server-benchmark <url> [options]
  mcp-server-benchmark --mock [profile] [options]
  mcp-server-benchmark --self-test

Options:
  --mock [profile]          Run against local ephemeral mock server (${MOCK_PROFILES.join('|')})
  --format <fmt>            Output format: text, json, md (default: text)
  --markdown, --md          Output GitHub PR-comment Markdown report (alias for --format md)
  --output <path>           Write formatted report to a file (also prints unless --quiet)
  --quiet                   Suppress stdout when --output is used
  --cold-runs <n>           Cold-start initialize samples (default: ${DEFAULTS.coldRuns})
  --warm-runs <n>           Warm keep-alive initialize samples (default: ${DEFAULTS.warmRuns})
  --call-runs <n>           tools/call requests for throughput test (default: ${DEFAULTS.callRuns})
  --concurrency <n>         Concurrent workers for tools/call (default: ${DEFAULTS.concurrency})
  --timeout-ms <n>          Per-request timeout in ms (default: ${DEFAULTS.timeoutMs})
  --tool <name>             Explicit tool name to call during throughput phase
  --tool-args <json>        JSON arguments for --tool (default: {})
  --skip-tool-call          Skip tools/call throughput phase
  --no-auto-readonly        Disable automatic readOnlyHint tool selection
  --token <bearer>          Bearer token for Authorization header
  --token-env <ENV_VAR>     Read Bearer token from an environment variable
  --header "Name: Value"    Extra HTTP header (repeatable)
  --origin <url>            Origin header for CORS preflight (default: ${DEFAULTS.origin})
  --min-score <0-100>       Minimum passing SLA score (default: ${DEFAULTS.minScore})
  --max-p95-ms <ms>         Fail if warm initialize p95 exceeds this value
  --max-tokens <n>          Token budget for scoring and gate check (default: ${DEFAULTS.maxTokens})
  --max-schema-tokens <n>   Fail if tools/list estimated schema tokens exceed this value (opt-in CI gate)
  --max-bytes <n>           tools/list byte budget for scoring (default: ${DEFAULTS.maxBytes})
  --target-rps <n>          Throughput target for SLA scoring (default: ${DEFAULTS.targetRps})
  --min-rps <n>             Fail if tools/call throughput is below this value
  --require-cors            Fail if CORS preflight verification fails
  --require-rfc9728         Fail if 401 WWW-Authenticate lacks RFC 9728 resource_metadata
  --allow-private           Allow private/IMDS/CGNAT/ULA/link-local targets (never allows non-http(s) or @)
  --strict                  Fail on any finding (including low notes)
  --self-test               Run offline self-test suite against local mock servers
  -v, --version             Print version and exit
  -h, --help                Show help and exit

Exit codes:
  0  PASS (all SLA gates satisfied)
  1  FAIL (SLA gate missed or self-test failure)
  2  Usage or runtime/network error
`;
  process.stdout.write(text);
}

function parsePositiveInt(flag, raw, min = 0) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min) {
    throw new Error(`Invalid value for ${flag}: "${raw}" (expected integer >= ${min})`);
  }
  return num;
}

function parsePositiveNumber(flag, raw, min = 0) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < min) {
    throw new Error(`Invalid value for ${flag}: "${raw}" (expected number >= ${min})`);
  }
  return num;
}

function parseArgs(argv) {
  const opts = {
    url: null,
    mock: null,
    format: 'text',
    output: null,
    quiet: false,
    selfTest: false,
    help: false,
    version: false,
    headers: {},
    maxTokensGate: null,
    maxSchemaTokens: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      opts.help = true;
      continue;
    }
    if (token === '-v' || token === '--version') {
      opts.version = true;
      continue;
    }
    if (token === '--self-test') {
      opts.selfTest = true;
      continue;
    }
    if (token === '--quiet') {
      opts.quiet = true;
      continue;
    }
    if (token === '--markdown' || token === '--md') {
      opts.format = 'md';
      continue;
    }
    if (token === '--skip-tool-call') {
      opts.skipToolCall = true;
      continue;
    }
    if (token === '--no-auto-readonly') {
      opts.autoSelectReadonly = false;
      continue;
    }
    if (token === '--require-cors') {
      opts.requireCors = true;
      continue;
    }
    if (token === '--require-rfc9728') {
      opts.requireRfc9728 = true;
      continue;
    }
    if (token === '--allow-private') {
      opts.allowPrivate = true;
      continue;
    }
    if (token === '--strict') {
      opts.strict = true;
      continue;
    }

    const eqIdx = token.startsWith('--') ? token.indexOf('=') : -1;
    const key = eqIdx !== -1 ? token.slice(0, eqIdx) : token;
    const inlineVal = eqIdx !== -1 ? token.slice(eqIdx + 1) : null;

    const takeValue = () => {
      if (inlineVal !== null) return inlineVal;
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for flag ${key}`);
      }
      i += 1;
      return argv[i];
    };

    if (key === '--mock') {
      if (inlineVal !== null) {
        opts.mock = inlineVal;
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
        i += 1;
        opts.mock = argv[i];
      } else {
        opts.mock = 'healthy';
      }
      continue;
    }

    switch (key) {
      case '--format': {
        const fmt = takeValue().toLowerCase();
        if (!VALID_FORMATS.has(fmt)) {
          throw new Error(`Unsupported --format "${fmt}". Expected: text, json, md`);
        }
        opts.format = fmt === 'markdown' ? 'md' : fmt;
        break;
      }
      case '--output':
        opts.output = takeValue();
        break;
      case '--cold-runs':
        opts.coldRuns = parsePositiveInt(key, takeValue(), 1);
        break;
      case '--warm-runs':
        opts.warmRuns = parsePositiveInt(key, takeValue(), 1);
        break;
      case '--call-runs':
        opts.callRuns = parsePositiveInt(key, takeValue(), 0);
        break;
      case '--concurrency':
        opts.concurrency = parsePositiveInt(key, takeValue(), 1);
        break;
      case '--timeout-ms':
        opts.timeoutMs = parsePositiveInt(key, takeValue(), 500);
        break;
      case '--tool':
        opts.tool = takeValue();
        break;
      case '--tool-args': {
        const raw = takeValue();
        try {
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('must be a JSON object');
          }
          opts.toolArgs = parsed;
        } catch (err) {
          throw new Error(`Invalid JSON for --tool-args: ${err.message}`);
        }
        break;
      }
      case '--token':
        opts.token = takeValue();
        break;
      case '--token-env': {
        const envName = takeValue();
        const envVal = process.env[envName];
        if (!envVal) {
          throw new Error(`Environment variable "${envName}" for --token-env is empty or unset.`);
        }
        opts.token = envVal;
        break;
      }
      case '--header': {
        const raw = takeValue();
        const colon = raw.indexOf(':');
        if (colon <= 0) {
          throw new Error(`Invalid --header "${raw}". Expected "Name: Value".`);
        }
        const hName = raw.slice(0, colon).trim();
        const hVal = raw.slice(colon + 1).trim();
        opts.headers[hName] = hVal;
        break;
      }
      case '--origin':
        opts.origin = takeValue();
        break;
      case '--min-score':
        opts.minScore = parsePositiveNumber(key, takeValue(), 0);
        if (opts.minScore > 100) {
          throw new Error('--min-score must be between 0 and 100.');
        }
        break;
      case '--max-p95-ms':
        opts.maxP95Ms = parsePositiveNumber(key, takeValue(), 0);
        break;
      case '--max-tokens': {
        const val = parsePositiveInt(key, takeValue(), 1);
        opts.maxTokens = val;
        opts.maxTokensGate = val;
        break;
      }
      case '--max-schema-tokens':
        opts.maxSchemaTokens = parsePositiveInt(key, takeValue(), 0);
        break;
      case '--max-bytes':
        opts.maxBytes = parsePositiveInt(key, takeValue(), 1);
        break;
      case '--target-rps':
        opts.targetRps = parsePositiveNumber(key, takeValue(), 1);
        break;
      case '--min-rps':
        opts.minRps = parsePositiveNumber(key, takeValue(), 0);
        break;
      default:
        if (token.startsWith('-')) {
          throw new Error(`Unknown option: ${token}`);
        }
        if (opts.url) {
          throw new Error(`Unexpected extra positional argument: ${token}`);
        }
        opts.url = token;
    }
  }

  return opts;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(2);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  if (opts.version) {
    process.stdout.write(`${VERSION}\n`);
    process.exit(0);
  }
  if (opts.selfTest) {
    try {
      const res = await runSelfTest();
      if (opts.format === 'json') {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        for (const r of res.results) {
          process.stdout.write(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ` (${r.detail})` : ''}\n`);
        }
        process.stdout.write(`\nSelf-test: ${res.total - res.failed}/${res.total} passed\n`);
      }
      process.exit(res.passed ? 0 : 1);
    } catch (err) {
      process.stderr.write(`Self-test error: ${err.message}\n`);
      process.exit(2);
    }
  }

  if (!opts.url && !opts.mock) {
    process.stderr.write('Error: Provide a target MCP URL or --mock [profile]. Run --help for usage.\n');
    process.exit(2);
  }
  if (opts.url && opts.mock) {
    process.stderr.write('Error: Specify either a target URL or --mock, not both.\n');
    process.exit(2);
  }

  let mockServer = null;
  try {
    if (opts.mock) {
      mockServer = await createMockMcpServer(opts.mock, { token: opts.token || undefined });
      opts.url = mockServer.url;
      if (!opts.token && opts.mock !== 'open') {
        opts.token = mockServer.token;
      }
    }

    const report = await benchmarkMcpServer(opts);
    const rendered =
      opts.format === 'json'
        ? formatReportJson(report)
        : opts.format === 'md'
          ? formatReportMarkdown(report)
          : formatReportText(report);

    if (opts.output) {
      fs.writeFileSync(opts.output, `${rendered}\n`, 'utf8');
    }
    if (!opts.quiet || !opts.output) {
      process.stdout.write(`${rendered}\n`);
    }

    process.exit(report.exitCode);
  } catch (err) {
    process.stderr.write(`Benchmark error: ${err.message}\n`);
    process.exit(2);
  } finally {
    if (mockServer) {
      await mockServer.close();
    }
  }
}

main();
