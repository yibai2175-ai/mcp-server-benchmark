import http from 'node:http';
import https from 'node:https';
import { performance } from 'node:perf_hooks';

export const VERSION = '1.0.0';
export const PROTOCOL_VERSION = '2025-06-18';

export const DEFAULTS = Object.freeze({
  coldRuns: 3,
  warmRuns: 10,
  callRuns: 20,
  concurrency: 4,
  timeoutMs: 10000,
  minScore: 75,
  maxTokens: 4000,
  maxBytes: 16384,
  targetRps: 20,
  origin: 'https://example.com',
  protocolVersion: PROTOCOL_VERSION,
  autoSelectReadonly: true,
  allowPrivate: false,
});

export const MOCK_PROFILES = Object.freeze([
  'healthy',
  'sse',
  'slow',
  'bloated',
  'insecure-cors',
  'open',
]);

function round2(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

/**
 * Nearest-rank percentile on an array of numbers (sorts a shallow copy defensively).
 * Handles n=0, n=1, n=2, unsorted inputs, and ignores non-finite values without mutating input.
 */
export function computePercentile(values, percentile) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = values
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const rawP = Number(percentile);
  const p = Math.min(100, Math.max(0, Number.isFinite(rawP) ? rawP : 0));
  if (sorted.length === 1 || p === 0) return round2(sorted[0]);
  const index = Math.ceil((p / 100) * sorted.length) - 1;
  const clamped = Math.min(sorted.length - 1, Math.max(0, index));
  return round2(sorted[clamped]);
}

/**
 * Summarize an array of millisecond latency samples.
 */
export function summarizeLatencies(samples) {
  const valid = (Array.isArray(samples) ? samples : [])
    .filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);

  if (valid.length === 0) {
    return { count: 0, minMs: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }

  const sum = valid.reduce((acc, v) => acc + v, 0);
  return {
    count: valid.length,
    minMs: round2(valid[0]),
    meanMs: round2(sum / valid.length),
    p50Ms: computePercentile(valid, 50),
    p95Ms: computePercentile(valid, 95),
    p99Ms: computePercentile(valid, 99),
    maxMs: round2(valid[valid.length - 1]),
  };
}

/**
 * Estimate LLM tokens for a JSON schema or response string.
 * Uses a deterministic zero-dependency heuristic (~4 chars/token with JSON structural weighting).
 */
export function estimateTokens(input) {
  const text = typeof input === 'string' ? input : JSON.stringify(input ?? '');
  if (!text) return 0;
  const charEstimate = Math.ceil(text.length / 4);
  // Count JSON structural delimiters/punctuation that often split into standalone tokens.
  const punctMatches = text.match(/[{}\[\]:,;"']/g);
  const punctCount = punctMatches ? punctMatches.length : 0;
  const adjusted = Math.ceil((charEstimate * 0.85) + (punctCount * 0.35));
  return Math.max(charEstimate, adjusted);
}

/**
 * Parse a JSON-RPC payload returned as either application/json or text/event-stream (SSE).
 */
export function parseSseJsonRpc(bodyText, contentType = '') {
  const trimmed = String(bodyText || '').trim();
  if (!trimmed) {
    return { transport: 'empty', payload: null, events: 0 };
  }

  const lowerCt = String(contentType || '').toLowerCase();
  const looksLikeSse =
    lowerCt.includes('text/event-stream') ||
    trimmed.startsWith('event:') ||
    trimmed.startsWith('data:');

  if (!looksLikeSse) {
    try {
      return { transport: 'json', payload: JSON.parse(trimmed), events: 1 };
    } catch {
      return { transport: 'invalid', payload: null, events: 0 };
    }
  }

  const lines = trimmed.split(/\r?\n/);
  const dataChunks = [];
  let current = [];

  for (const line of lines) {
    if (line.startsWith('data:')) {
      current.push(line.slice(5).trimStart());
    } else if (line.trim() === '' && current.length > 0) {
      dataChunks.push(current.join('\n'));
      current = [];
    }
  }
  if (current.length > 0) {
    dataChunks.push(current.join('\n'));
  }

  let lastPayload = null;
  let parsedEvents = 0;
  for (const chunk of dataChunks) {
    if (!chunk || chunk === '[DONE]') continue;
    try {
      lastPayload = JSON.parse(chunk);
      parsedEvents += 1;
    } catch {
      // Ignore non-JSON SSE control payloads
    }
  }

  return {
    transport: parsedEvents > 0 ? 'sse' : 'invalid',
    payload: lastPayload,
    events: parsedEvents,
  };
}

/**
 * Parse RFC 9728 WWW-Authenticate header parameters.
 */
export function parseWwwAuthenticate(headerValue) {
  const raw = Array.isArray(headerValue) ? headerValue.join(', ') : String(headerValue || '').trim();
  if (!raw) {
    return {
      present: false,
      scheme: null,
      params: {},
      resourceMetadataUrl: null,
      raw: '',
    };
  }

  const schemeMatch = raw.match(/^\s*([A-Za-z0-9!#$%&'*+.^_`|~-]+)/);
  const scheme = schemeMatch ? schemeMatch[1] : null;
  const params = {};

  const paramRegex = /([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|([^\s,]+))/g;
  let match;
  while ((match = paramRegex.exec(raw)) !== null) {
    const key = match[1].toLowerCase();
    params[key] = match[2] !== undefined ? match[2] : match[3];
  }

  return {
    present: true,
    scheme,
    params,
    resourceMetadataUrl: params.resource_metadata || null,
    raw,
  };
}

/**
 * Pick a safe read-only zero-required-arg tool from tools/list if available.
 */
export function selectReadOnlyTool(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return null;

  const isZeroArg = (tool) => {
    const req = tool?.inputSchema?.required;
    return !Array.isArray(req) || req.length === 0;
  };

  const explicitReadOnly = tools.find(
    (t) => t?.name && t?.annotations?.readOnlyHint === true && isZeroArg(t)
  );
  if (explicitReadOnly) return explicitReadOnly.name;

  return null;
}

/**
 * Audit tools/list schemas for total character count, estimated token budget,
 * and safety annotation coverage (missing annotations.destructiveHint / readOnlyHint).
 * Deterministic and additive: does not alter 0-100 SLA score weights.
 */
export function auditToolsSchema(tools) {
  if (!Array.isArray(tools) || tools.length === 0) {
    return {
      toolCount: 0,
      totalSchemaChars: 0,
      estimatedTokens: 0,
      missingDestructiveHintCount: 0,
      missingDestructiveHintTools: [],
      missingReadOnlyHintCount: 0,
      missingAnnotationsCount: 0,
      invalidToolEntries: 0,
    };
  }

  let totalSchemaChars = 0;
  let missingDestructiveHintCount = 0;
  const missingDestructiveHintTools = [];
  let missingReadOnlyHintCount = 0;
  let missingAnnotationsCount = 0;
  let invalidToolEntries = 0;
  const validTools = [];

  for (const tool of tools) {
    if (!tool || typeof tool !== 'object' || Array.isArray(tool)) {
      invalidToolEntries += 1;
      continue;
    }
    validTools.push(tool);
    totalSchemaChars += JSON.stringify(tool).length;
    const name = typeof tool.name === 'string' && tool.name.trim() ? tool.name.trim() : 'unnamed';
    const ann =
      tool.annotations && typeof tool.annotations === 'object' && !Array.isArray(tool.annotations)
        ? tool.annotations
        : null;

    if (!ann) {
      missingAnnotationsCount += 1;
      missingDestructiveHintCount += 1;
      missingDestructiveHintTools.push(name);
      missingReadOnlyHintCount += 1;
      continue;
    }

    if (typeof ann.destructiveHint !== 'boolean') {
      missingDestructiveHintCount += 1;
      missingDestructiveHintTools.push(name);
    }
    if (typeof ann.readOnlyHint !== 'boolean') {
      missingReadOnlyHintCount += 1;
    }
  }

  const estimatedTokens = validTools.length > 0 ? estimateTokens(JSON.stringify(validTools)) : 0;

  return {
    toolCount: tools.length,
    totalSchemaChars,
    estimatedTokens,
    missingDestructiveHintCount,
    missingDestructiveHintTools: [...missingDestructiveHintTools].sort((a, b) => a.localeCompare(b)),
    missingReadOnlyHintCount,
    missingAnnotationsCount,
    invalidToolEntries,
  };
}

function getHeader(headers, name) {
  if (!headers) return '';
  const target = name.toLowerCase();
  const value = headers[target];
  if (Array.isArray(value)) return value.join(', ');
  return value !== undefined && value !== null ? String(value) : '';
}

function parseHeaderList(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

const CLOUD_METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
]);

function parseDottedIpv4(value) {
  const m = value.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return octets;
}

function parseIpv6Hextets(value) {
  const noZone = value.split('%')[0];
  if (!noZone || !noZone.includes(':')) return null;

  const doubleColonParts = noZone.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side, allowIpv4Tail) => {
    if (!side) return [];
    const tokens = side.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes('.')) {
        if (!allowIpv4Tail || i !== tokens.length - 1) return null;
        const v4 = parseDottedIpv4(tok);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 2) {
    const left = parseSide(doubleColonParts[0], false);
    const right = parseSide(doubleColonParts[1], true);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    return [...left, ...new Array(missing).fill(0), ...right];
  }

  const all = parseSide(doubleColonParts[0], true);
  if (!all || all.length !== 8) return null;
  return all;
}

function classifyBlockedIpv4Octets(octets, { blockLoopback = false } = {}) {
  const [a, b] = octets;
  if (a === 0) return 'unspecified-ipv4';
  if (blockLoopback && a === 127) return 'loopback-bypass';
  if (a === 10) return 'rfc1918-private';
  if (a === 172 && b >= 16 && b <= 31) return 'rfc1918-private';
  if (a === 192 && b === 168) return 'rfc1918-private';
  if (a === 169 && b === 254) return 'imds-link-local';
  if (a === 100 && b >= 64 && b <= 127) return 'cgnat-rfc6598';
  return null;
}

function extractRawAuthority(urlStr) {
  if (typeof urlStr !== 'string') return null;
  const m = urlStr.trim().match(/^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i);
  if (!m) return null;
  const scheme = m[1].toLowerCase();
  const authority = m[2];
  const hasAt = authority.includes('@');
  const hostPort = hasAt ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
  let host;
  if (hostPort.startsWith('[')) {
    const endBracket = hostPort.indexOf(']');
    host = endBracket !== -1 ? hostPort.slice(1, endBracket) : hostPort.slice(1);
  } else {
    host = hostPort.replace(/:\d+$/, '');
  }
  return { scheme, authority, hasAt, host };
}

function normalizeSsrfHostInput(hostOrUrl) {
  if (typeof hostOrUrl !== 'string') return '';
  let raw = hostOrUrl.trim();
  if (!raw) return '';

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      raw = new URL(raw).hostname;
    } catch {
      const auth = extractRawAuthority(raw);
      raw = auth ? auth.host : '';
    }
    if (!raw) return '';
  } else if (!raw.startsWith('[') && /^[^:]+:\d+$/.test(raw)) {
    raw = raw.slice(0, raw.lastIndexOf(':'));
  }

  if (raw.startsWith('[') && raw.endsWith(']')) {
    raw = raw.slice(1, -1);
  }
  raw = raw.replace(/\.+$/, '').toLowerCase();

  // Keep IPv6 literals intact (URL() rejects zone IDs like fe80::1%eth0 / %25eth0).
  if (raw.includes(':')) {
    return raw;
  }

  // Normalize non-canonical IPv4 forms (decimal, hex, octal/leading-zero, shorthand like 10.1) via WHATWG URL.
  const isCanonicalIpv4 = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(raw);
  if (!isCanonicalIpv4) {
    try {
      const normalized = new URL(`http://${raw}/`).hostname.toLowerCase().replace(/\.+$/, '');
      if (normalized) return normalized;
    } catch {
      // Keep raw value for explicit cloud metadata name checks.
    }
  }

  return raw;
}

/**
 * Classify a hostname or URL as a blocked non-loopback SSRF target.
 *
 * Returns a canonical reason string when blocked, or null when allowed.
 * Explicitly spares dev loopback (localhost, *.localhost, 127.0.0.1, [::1])
 * and public hosts (e.g. mcp.example.com, 100.63.255.254, [64:ff9b::101:101]).
 *
 * @param {string} hostOrUrl
 * @returns {string | null}
 */
export function classifyBlockedSsrfHost(hostOrUrl) {
  const host = normalizeSsrfHostInput(hostOrUrl);
  if (!host) return null;

  // Explicit dev loopback allowlist
  if (host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1') {
    return null;
  }

  // Cloud metadata hostnames
  if (
    CLOUD_METADATA_HOSTS.has(host) ||
    host.endsWith('.metadata.google.internal') ||
    host.endsWith('.metadata.goog') ||
    host.endsWith('.instance-data')
  ) {
    return 'cloud-metadata-host';
  }

  // IPv4 literal checks
  const v4 = parseDottedIpv4(host);
  if (v4) {
    return classifyBlockedIpv4Octets(v4, { blockLoopback: false });
  }

  // IPv6 literal checks (handles both Node 22 hex and dotted forms, plus zone IDs)
  const h = parseIpv6Hextets(host);
  if (h) {
    const isAllZero = h.every((part) => part === 0);
    if (isAllZero) return 'unspecified-ipv6';

    const isLoopbackV6 =
      h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 &&
      h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1;
    if (isLoopbackV6) return null;

    // IPv4-mapped IPv6 ::ffff:0:0/96
    const isIpv4Mapped =
      h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 &&
      h[4] === 0 && h[5] === 0xffff;
    if (isIpv4Mapped) {
      const embedded = [(h[6] >> 8) & 0xff, h[6] & 0xff, (h[7] >> 8) & 0xff, h[7] & 0xff];
      const reason = classifyBlockedIpv4Octets(embedded, { blockLoopback: true });
      return reason ? `ipv4-mapped-ipv6:${reason}` : null;
    }

    // RFC 6052 well-known NAT64 prefix 64:ff9b::/96
    const isNat64 =
      h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 &&
      h[3] === 0 && h[4] === 0 && h[5] === 0;
    if (isNat64) {
      const embedded = [(h[6] >> 8) & 0xff, h[6] & 0xff, (h[7] >> 8) & 0xff, h[7] & 0xff];
      const reason = classifyBlockedIpv4Octets(embedded, { blockLoopback: true });
      return reason ? `nat64-rfc6052:${reason}` : null;
    }

    // IPv6 Unique Local Address fc00::/7
    if ((h[0] & 0xfe00) === 0xfc00) return 'ipv6-ula';

    // IPv6 Link-Local fe80::/10
    if ((h[0] & 0xffc0) === 0xfe80) return 'ipv6-link-local';
  }

  return null;
}

/**
 * Validate an outbound benchmark target URL before sending any HTTP request.
 * Always rejects non-http(s) schemes, malformed URLs, and credentialed (@) URLs,
 * even when allowPrivate is true. When allowPrivate is false (default), blocks
 * IMDS/cloud-metadata, RFC 1918, CGNAT 100.64/10, unspecified 0.0.0.0/[::],
 * IPv6 ULA fc00::/7, IPv6 link-local fe80::/10 (+ zone IDs), and private/loopback
 * IPv4-mapped IPv6 or NAT64 addresses while sparing dev loopback and public hosts.
 *
 * @param {string} rawUrl
 * @param {{ allowPrivate?: boolean }} [options]
 * @returns {URL}
 */
export function validateBenchmarkTargetUrl(rawUrl, { allowPrivate = false } = {}) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    throw new Error('Target MCP URL is required.');
  }

  const authorityInfo = extractRawAuthority(trimmed);
  if (!authorityInfo) {
    const schemeMatch = trimmed.match(/^([a-z][a-z0-9+.-]*):/i);
    if (schemeMatch) {
      const scheme = schemeMatch[1].toLowerCase();
      if (scheme !== 'http' && scheme !== 'https') {
        throw new Error(`Blocked unsafe URL scheme (${scheme}:): only http: and https: are allowed.`);
      }
    }
    throw new Error(`Invalid URL: ${trimmed}`);
  }

  if (authorityInfo.scheme !== 'http' && authorityInfo.scheme !== 'https') {
    throw new Error(
      `Blocked unsafe URL scheme (${authorityInfo.scheme}:): only http: and https: are allowed.`
    );
  }

  if (authorityInfo.hasAt) {
    throw new Error('Blocked credentialed URL containing userinfo (@): remove credentials from the target URL.');
  }

  if (!authorityInfo.host) {
    throw new Error(`Invalid URL (missing hostname): ${trimmed}`);
  }

  // Classify raw authority before new URL() so IPv6 zone IDs (e.g. fe80::1%eth0)
  // report a canonical SSRF reason instead of a generic URL parse error.
  if (!allowPrivate) {
    const rawReason = classifyBlockedSsrfHost(trimmed) || classifyBlockedSsrfHost(authorityInfo.host);
    if (rawReason) {
      throw new Error(
        `Blocked SSRF egress target "${authorityInfo.host}" (${rawReason}). Pass --allow-private (or allowPrivate: true) to override.`
      );
    }
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new Error(`Invalid URL: ${trimmed} (${err.message})`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked unsafe URL scheme (${parsed.protocol}): only http: and https: are allowed.`);
  }

  if (parsed.username || parsed.password) {
    throw new Error('Blocked credentialed URL containing userinfo (@): remove credentials from the target URL.');
  }

  if (!allowPrivate) {
    const parsedReason = classifyBlockedSsrfHost(parsed.hostname);
    if (parsedReason) {
      throw new Error(
        `Blocked SSRF egress target "${parsed.hostname}" (${parsedReason}). Pass --allow-private (or allowPrivate: true) to override.`
      );
    }
  }

  return parsed;
}

function sendHttpRequest({
  url,
  method = 'POST',
  headers = {},
  body = null,
  agent = false,
  timeoutMs = DEFAULTS.timeoutMs,
  redirectsLeft = 3,
  allowPrivate = false,
}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = validateBenchmarkTargetUrl(url, { allowPrivate });
    } catch (err) {
      reject(err);
      return;
    }

    const transport = parsed.protocol === 'https:' ? https : http;
    const payloadBuffer =
      body === null || body === undefined
        ? null
        : Buffer.isBuffer(body)
          ? body
          : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');

    const reqHeaders = { ...headers };
    if (payloadBuffer !== null && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(payloadBuffer.length);
    }

    const startedAt = performance.now();
    let settled = false;

    const finishError = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = transport.request(
      parsed,
      {
        method,
        headers: reqHeaders,
        agent,
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode || 0;
        const location = getHeader(res.headers, 'location');
        if (
          redirectsLeft > 0 &&
          [301, 302, 303, 307, 308].includes(status) &&
          location
        ) {
          res.resume();
          let nextUrl;
          try {
            nextUrl = new URL(location, parsed).toString();
          } catch (err) {
            settled = true;
            reject(new Error(`Invalid redirect URL: ${location} (${err.message})`));
            return;
          }
          settled = true;
          sendHttpRequest({
            url: nextUrl,
            method,
            headers,
            body,
            agent,
            timeoutMs,
            redirectsLeft: redirectsLeft - 1,
            allowPrivate,
          }).then(resolve, reject);
          return;
        }

        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const elapsedMs = performance.now() - startedAt;
          const rawBuffer = Buffer.concat(chunks);
          resolve({
            status,
            headers: res.headers,
            location: location || null,
            rawText: rawBuffer.toString('utf8'),
            rawBytes: rawBuffer.length,
            latencyMs: elapsedMs,
            url: parsed.toString(),
          });
        });
        res.on('error', finishError);
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms: ${method} ${parsed.toString()}`));
    });
    req.on('error', finishError);

    if (payloadBuffer !== null) {
      req.write(payloadBuffer);
    }
    req.end();
  });
}

function buildInitializeBody(id = 1, protocolVersion = PROTOCOL_VERSION) {
  return {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: {
        name: 'mcp-server-benchmark',
        version: VERSION,
      },
    },
  };
}

function buildBaseHeaders({ token, extraHeaders, protocolVersion, sessionId, cold }) {
  const headers = {
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
    'MCP-Protocol-Version': protocolVersion,
    'User-Agent': `mcp-server-benchmark/${VERSION}`,
  };
  if (cold) {
    headers.Connection = 'close';
    headers['Cache-Control'] = 'no-cache';
  }
  if (sessionId) {
    headers['Mcp-Session-Id'] = sessionId;
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (extraHeaders && typeof extraHeaders === 'object') {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers[k] = String(v);
    }
  }
  return headers;
}

function gradeFromScore(score) {
  if (score >= 90) return 'A';
  if (score >= 80) return 'B';
  if (score >= 70) return 'C';
  if (score >= 60) return 'D';
  return 'F';
}

function scoreLinearRange(value, fullAt, zeroAt) {
  if (value <= fullAt) return 1;
  if (value >= zeroAt) return 0;
  return 1 - (value - fullAt) / (zeroAt - fullAt);
}

/**
 * Compute transparent 0-100 SLA score across the 6 benchmark dimensions.
 */
export function computeSlaScore(metrics, options = {}) {
  const maxTokens = Number(options.maxTokens ?? DEFAULTS.maxTokens);
  const maxBytes = Number(options.maxBytes ?? DEFAULTS.maxBytes);
  const targetRps = Number(options.targetRps ?? DEFAULTS.targetRps);

  const findings = [];
  const breakdown = [];

  // 1. Warm initialize latency (p95) — 25 pts
  if (metrics.initialize?.warm?.count > 0 && metrics.initialize.warm.succeeded > 0) {
    const p95 = metrics.initialize.warm.latency.p95Ms;
    const errRate = metrics.initialize.warm.failed / metrics.initialize.warm.count;
    let ratio = scoreLinearRange(p95, 150, 1500);
    if (errRate > 0) ratio *= Math.max(0, 1 - errRate * 1.5);
    const points = round2(ratio * 25);
    breakdown.push({
      category: 'warm_initialize',
      label: 'Warm initialize latency (p95)',
      points,
      maxPoints: 25,
      evaluated: true,
      detail: `${p95}ms p95${errRate > 0 ? `, ${(errRate * 100).toFixed(1)}% errors` : ''}`,
    });
    if (p95 > 500) {
      findings.push({
        severity: p95 > 1000 ? 'high' : 'medium',
        category: 'warm_initialize',
        message: `Warm initialize p95 is ${p95}ms (target <=150ms for optimal SLA).`,
      });
    }
    if (errRate > 0) {
      findings.push({
        severity: 'high',
        category: 'warm_initialize',
        message: `${metrics.initialize.warm.failed}/${metrics.initialize.warm.count} warm initialize requests failed.`,
      });
    }
  } else {
    const detail = metrics.initialize?.authRequired
      ? 'Skipped (401 auth required; provide --token)'
      : 'Not evaluated';
    breakdown.push({
      category: 'warm_initialize',
      label: 'Warm initialize latency (p95)',
      points: 0,
      maxPoints: 25,
      evaluated: false,
      detail,
    });
    if (metrics.initialize?.authRequired) {
      findings.push({
        severity: 'low',
        category: 'warm_initialize',
        message: 'Server requires auth for initialize; pass --token to benchmark authenticated RPC phases.',
      });
    }
  }

  // 2. Cold-start initialize latency (p95) & cold/warm ratio — 15 pts
  if (metrics.initialize?.cold?.count > 0 && metrics.initialize.cold.succeeded > 0) {
    const coldP95 = metrics.initialize.cold.latency.p95Ms;
    const coldWarmRatio = metrics.initialize.coldWarmRatio || 1;
    let ratio = scoreLinearRange(coldP95, 400, 3000);
    if (coldWarmRatio > 5 && coldP95 > 200) {
      ratio *= 0.85;
      findings.push({
        severity: 'medium',
        category: 'cold_initialize',
        message: `Cold/warm initialize ratio is ${coldWarmRatio}x (cold p95 ${coldP95}ms). Consider min-instances=1 or connection warm-up.`,
      });
    } else if (coldP95 > 1000) {
      findings.push({
        severity: coldP95 > 2000 ? 'high' : 'medium',
        category: 'cold_initialize',
        message: `Cold-start initialize p95 is ${coldP95}ms (target <=400ms).`,
      });
    }
    const errRate = metrics.initialize.cold.failed / metrics.initialize.cold.count;
    if (errRate > 0) ratio *= Math.max(0, 1 - errRate * 1.5);
    const points = round2(ratio * 15);
    breakdown.push({
      category: 'cold_initialize',
      label: 'Cold-start initialize latency (p95)',
      points,
      maxPoints: 15,
      evaluated: true,
      detail: `${coldP95}ms p95 (${coldWarmRatio}x warm)`,
    });
  } else {
    breakdown.push({
      category: 'cold_initialize',
      label: 'Cold-start initialize latency (p95)',
      points: 0,
      maxPoints: 15,
      evaluated: false,
      detail: metrics.initialize?.authRequired
        ? 'Skipped (401 auth required; provide --token)'
        : 'Not evaluated',
    });
  }

  // 3. tools/list payload size & schema token estimate — 20 pts
  if (metrics.toolsList?.evaluated) {
    const tokens = metrics.toolsList.schemaTokens;
    const bytes = metrics.toolsList.rawBytes;
    const tokenRatio = scoreLinearRange(tokens, maxTokens, maxTokens * 3);
    const byteRatio = scoreLinearRange(bytes, maxBytes, maxBytes * 3);
    const ratio = (tokenRatio * 0.65) + (byteRatio * 0.35);
    const points = round2(ratio * 20);
    breakdown.push({
      category: 'tools_list',
      label: 'tools/list bytes & schema tokens',
      points,
      maxPoints: 20,
      evaluated: true,
      detail: `${metrics.toolsList.toolCount} tools, ${bytes} B, ~${tokens} tokens`,
    });
    if (tokens > maxTokens) {
      findings.push({
        severity: tokens > maxTokens * 2 ? 'high' : 'medium',
        category: 'tools_list',
        message: `tools/list schema estimate (~${tokens} tokens) exceeds budget (${maxTokens} tokens). Slim descriptions or split tools.`,
      });
    }
    if (bytes > maxBytes) {
      findings.push({
        severity: bytes > maxBytes * 2 ? 'high' : 'medium',
        category: 'tools_list',
        message: `tools/list payload (${bytes} bytes) exceeds byte budget (${maxBytes} bytes).`,
      });
    }
  } else {
    breakdown.push({
      category: 'tools_list',
      label: 'tools/list bytes & schema tokens',
      points: 0,
      maxPoints: 20,
      evaluated: false,
      detail: metrics.toolsList?.reason || 'Not evaluated',
    });
  }

  // 4. tools/call throughput (req/s) & error rate — 20 pts
  if (metrics.toolsCall?.evaluated && metrics.toolsCall.totalRequests > 0) {
    const rps = metrics.toolsCall.throughputRps;
    const errRate = metrics.toolsCall.failed / metrics.toolsCall.totalRequests;
    const rpsRatio = Math.min(1, rps / Math.max(1, targetRps));
    const reliabilityRatio = Math.max(0, 1 - errRate * 2);
    const ratio = (rpsRatio * 0.6 + 0.4 * reliabilityRatio) * reliabilityRatio;
    const points = round2(Math.min(1, Math.max(0, ratio)) * 20);
    breakdown.push({
      category: 'tools_call',
      label: 'tools/call throughput & reliability',
      points,
      maxPoints: 20,
      evaluated: true,
      detail: `${rps} req/s (${metrics.toolsCall.toolName}), ${(errRate * 100).toFixed(1)}% errors`,
    });
    if (errRate > 0) {
      findings.push({
        severity: errRate > 0.1 ? 'high' : 'medium',
        category: 'tools_call',
        message: `tools/call error rate is ${(errRate * 100).toFixed(1)}% (${metrics.toolsCall.failed}/${metrics.toolsCall.totalRequests}).`,
      });
    }
    if (rps < targetRps) {
      findings.push({
        severity: rps < targetRps * 0.4 ? 'high' : 'medium',
        category: 'tools_call',
        message: `tools/call throughput (${rps} req/s) is below target (${targetRps} req/s).`,
      });
    }
  } else {
    breakdown.push({
      category: 'tools_call',
      label: 'tools/call throughput & reliability',
      points: 0,
      maxPoints: 20,
      evaluated: false,
      detail: metrics.toolsCall?.reason || 'Skipped',
    });
  }

  // 5. RFC 9728 401 WWW-Authenticate overhead — 10 pts
  if (metrics.rfc9728?.evaluated) {
    const overheadMs = metrics.rfc9728.totalAuthChallengeOverheadMs;
    let ratio = 0.5;
    if (metrics.rfc9728.mode === 'rfc9728-compliant') {
      ratio = metrics.rfc9728.metadataStatus === 200 ? 1 : 0.75;
      if (overheadMs > 500) {
        ratio *= 0.8;
        findings.push({
          severity: 'medium',
          category: 'rfc9728',
          message: `RFC 9728 challenge + metadata discovery took ${overheadMs}ms (target <=500ms).`,
        });
      }
      if (metrics.rfc9728.metadataStatus !== 200) {
        findings.push({
          severity: 'medium',
          category: 'rfc9728',
          message: `resource_metadata URL returned HTTP ${metrics.rfc9728.metadataStatus || 'error'} instead of 200.`,
        });
      }
    } else if (metrics.rfc9728.mode === 'open-no-auth') {
      ratio = 0.8;
      findings.push({
        severity: 'low',
        category: 'rfc9728',
        message: 'Endpoint allows unauthenticated requests (open-no-auth). Fine for public demos; add RFC 9728 + OAuth 2.1 for protected tools.',
      });
    } else if (metrics.rfc9728.mode === 'bearer-no-metadata') {
      ratio = 0.4;
      findings.push({
        severity: 'medium',
        category: 'rfc9728',
        message: '401 WWW-Authenticate is missing RFC 9728 resource_metadata="..." parameter.',
      });
    } else {
      ratio = 0.2;
      findings.push({
        severity: 'high',
        category: 'rfc9728',
        message: `Unauthenticated probe returned HTTP ${metrics.rfc9728.unauthStatus} without valid RFC 9728 challenge.`,
      });
    }
    const points = round2(ratio * 10);
    breakdown.push({
      category: 'rfc9728',
      label: 'RFC 9728 401 challenge overhead',
      points,
      maxPoints: 10,
      evaluated: true,
      detail: `${metrics.rfc9728.mode} (${overheadMs}ms)`,
    });
  } else {
    breakdown.push({
      category: 'rfc9728',
      label: 'RFC 9728 401 challenge overhead',
      points: 0,
      maxPoints: 10,
      evaluated: false,
      detail: 'Not evaluated',
    });
  }

  // 6. CORS header verification — 10 pts
  if (metrics.cors?.evaluated) {
    let points = 0;
    if (metrics.cors.wildcardWithCredentials) {
      points = 0;
      findings.push({
        severity: 'high',
        category: 'cors',
        message: 'Insecure CORS: Access-Control-Allow-Origin: * combined with Access-Control-Allow-Credentials: true.',
      });
    } else if (metrics.cors.passed) {
      points = 10;
      if (!metrics.cors.exposesSessionId) {
        points = 9;
        findings.push({
          severity: 'low',
          category: 'cors',
          message: 'CORS does not expose Mcp-Session-Id in Access-Control-Expose-Headers (browser clients may not read session IDs).',
        });
      }
    } else {
      let partial = 0;
      if (metrics.cors.allowsOrigin) partial += 3;
      if (metrics.cors.allowsPost) partial += 2;
      if (metrics.cors.allowsContentType) partial += 1;
      if (metrics.cors.allowsAuthHeader) partial += 1;
      points = partial;
      findings.push({
        severity: 'medium',
        category: 'cors',
        message: `CORS preflight incomplete: ${metrics.cors.issues.join('; ') || 'missing required headers'}.`,
      });
    }
    breakdown.push({
      category: 'cors',
      label: 'CORS preflight & MCP headers',
      points: round2(points),
      maxPoints: 10,
      evaluated: true,
      detail: metrics.cors.wildcardWithCredentials
        ? 'INSECURE (* + credentials)'
        : metrics.cors.passed
          ? `PASS (${metrics.cors.preflightLatencyMs}ms)`
          : `WARN (${metrics.cors.issues.length} issue(s))`,
    });
  } else {
    breakdown.push({
      category: 'cors',
      label: 'CORS preflight & MCP headers',
      points: 0,
      maxPoints: 10,
      evaluated: false,
      detail: 'Not evaluated',
    });
  }

  const evaluatedWeight = breakdown
    .filter((b) => b.evaluated)
    .reduce((acc, b) => acc + b.maxPoints, 0);
  const rawPoints = breakdown
    .filter((b) => b.evaluated)
    .reduce((acc, b) => acc + b.points, 0);

  const score = evaluatedWeight > 0 ? Math.round((rawPoints / evaluatedWeight) * 100) : 0;
  const clampedScore = Math.max(0, Math.min(100, score));

  return {
    score: clampedScore,
    grade: gradeFromScore(clampedScore),
    evaluatedWeight,
    rawPoints: round2(rawPoints),
    maxPossibleWeight: 100,
    breakdown,
    findings,
  };
}

const ADVISORY_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ADVISORY_ALLOWED_NO_ORIGIN_STATUSES = new Set([200, 204, 401]);

/**
 * Exact normative/safety clause regex shared with actionbridge-mcp server.js,
 * mcp-token-budget-guard, and mcp-schema-diff for compression-survival checks.
 */
export const NORMATIVE_CLAUSE_RE =
  /\b(?:must not|mustn't|do not|don't|never|only when|requires?\s+(?:explicit\s+(?:user\s+)?|user\s+)?(?:approval|confirm(?:ation)?|consent|auth(?:orization|entication)?)|rate[- ]limit(?:ed|ing|s)?|destructive|irreversible|read[- ]only|delete[sd]?|overwrite[sd]?|forbidden|prohibited)\b/gi;

/**
 * Evaluate whether an HTTPS trailing-slash endpoint issued a plaintext http:// downgrade redirect.
 * Parity with actionbridge-mcp server.js and mcp-rfc9728-probe lib/probe.mjs.
 */
export function evaluateHttpsDowngradeRedirect({
  targetProtocol,
  status,
  location,
  trailingSlashUrl,
  canonicalUrl,
} = {}) {
  if (targetProtocol && targetProtocol !== 'https:') {
    return {
      id: 'HTTPS_DOWNGRADE_REDIRECT',
      title: 'HTTPS-to-HTTP downgrade redirect on trailing slash',
      status: 'SKIP',
      severity: 'warning',
      detail: `Skipped HTTPS downgrade check because target uses ${targetProtocol}.`,
      remediation: null,
      evidence: { sourceProtocol: targetProtocol, status: status ?? null, location: location || null },
    };
  }

  if (status === null || status === undefined) {
    return {
      id: 'HTTPS_DOWNGRADE_REDIRECT',
      title: 'HTTPS-to-HTTP downgrade redirect on trailing slash',
      status: 'SKIP',
      severity: 'warning',
      detail: 'No trailing-slash redirect response captured for HTTPS endpoint.',
      remediation: null,
      evidence: { sourceProtocol: targetProtocol || null, status: null, location: location || null },
    };
  }

  const trimmedLocation = typeof location === 'string' ? location.trim() : '';
  const isRedirect = ADVISORY_REDIRECT_STATUSES.has(status);
  const isHttpDowngrade =
    isRedirect &&
    /^http:\/\//i.test(trimmedLocation) &&
    !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(trimmedLocation);

  if (isHttpDowngrade) {
    const targetRef = trailingSlashUrl || 'HTTPS endpoint';
    const canonRef = canonicalUrl || trimmedLocation.replace(/^http:\/\//i, 'https://');
    return {
      id: 'HTTPS_DOWNGRADE_REDIRECT',
      title: 'HTTPS-to-HTTP downgrade redirect on trailing slash',
      status: 'FAIL',
      severity: 'warning',
      detail: `${targetRef} returned HTTP ${status} redirecting to plaintext "${trimmedLocation}". Reverse proxies (Uvicorn/Render/FastAPI/Nginx/Caddy) often emit http:// redirects when forwarded proto headers are not trusted.`,
      remediation: `Trust forwarded proxy headers and enforce HTTPS redirects: Uvicorn/Render (uvicorn --proxy-headers --forwarded-allow-ips='*'), FastAPI (redirect_slashes=False + explicit HTTP 308 to "${canonRef}"), Nginx (proxy_set_header X-Forwarded-Proto $scheme; return 308 https://$host/mcp;), or Caddy (header_up X-Forwarded-Proto {scheme}).`,
      evidence: {
        sourceProtocol: targetProtocol || 'https:',
        status,
        location: trimmedLocation,
        trailingSlashUrl: trailingSlashUrl || null,
      },
    };
  }

  return {
    id: 'HTTPS_DOWNGRADE_REDIRECT',
    title: 'HTTPS-to-HTTP downgrade redirect on trailing slash',
    status: targetProtocol === 'https:' ? 'PASS' : 'SKIP',
    severity: 'warning',
    detail: isRedirect
      ? `HTTP ${status} redirect does not downgrade to plaintext http:// (Location: "${trimmedLocation || 'none'}").`
      : `No HTTPS-to-HTTP downgrade redirect detected (HTTP ${status}).`,
    remediation: null,
    evidence: {
      sourceProtocol: targetProtocol || null,
      status,
      location: trimmedLocation || null,
    },
  };
}

/**
 * Evaluate whether a server allows requests with no Origin header (200/204/401)
 * but blocks browser MCP client Origin requests with HTTP 403.
 * Parity with actionbridge-mcp server.js and mcp-rfc9728-probe lib/probe.mjs.
 */
export function evaluateBrowserOriginBlocked({
  origin,
  noOriginStatus,
  originStatus,
  originError = null,
} = {}) {
  const effectiveOrigin = origin || DEFAULTS.origin;
  if (!ADVISORY_ALLOWED_NO_ORIGIN_STATUSES.has(noOriginStatus)) {
    return {
      id: 'BROWSER_ORIGIN_BLOCKED',
      title: 'Browser Origin rejected with HTTP 403',
      status: 'SKIP',
      severity: 'warning',
      detail: `No-Origin baseline status is ${noOriginStatus ?? 'none'} (expected 200/204/401 for comparison); browser Origin check skipped.`,
      remediation: null,
      evidence: { origin: effectiveOrigin, noOriginStatus: noOriginStatus ?? null, originStatus: originStatus ?? null },
    };
  }

  if (originError) {
    return {
      id: 'BROWSER_ORIGIN_BLOCKED',
      title: 'Browser Origin rejected with HTTP 403',
      status: 'SKIP',
      severity: 'warning',
      detail: `Origin probe with Origin: ${effectiveOrigin} failed: ${originError}`,
      remediation: null,
      evidence: { origin: effectiveOrigin, noOriginStatus, originStatus: null },
    };
  }

  if (originStatus === null || originStatus === undefined) {
    return {
      id: 'BROWSER_ORIGIN_BLOCKED',
      title: 'Browser Origin rejected with HTTP 403',
      status: 'SKIP',
      severity: 'warning',
      detail: `No browser-Origin response status captured (no-Origin baseline: HTTP ${noOriginStatus}).`,
      remediation: null,
      evidence: { origin: effectiveOrigin, noOriginStatus, originStatus: null },
    };
  }

  if (originStatus === 403) {
    return {
      id: 'BROWSER_ORIGIN_BLOCKED',
      title: 'Browser Origin rejected with HTTP 403',
      status: 'FAIL',
      severity: 'warning',
      detail: `No-Origin request returned HTTP ${noOriginStatus}, while browser Origin "${effectiveOrigin}" was blocked with HTTP 403. Strict CORS/Origin allowlists can lock out web-based MCP clients.`,
      remediation: `Allow "${effectiveOrigin}" (and "https://chatgpt.com" / "https://claude.ai" for web clients) in your CORS/Origin allowlist middleware (Access-Control-Allow-Origin, Vary: Origin) instead of returning HTTP 403.`,
      evidence: { origin: effectiveOrigin, noOriginStatus, originStatus },
    };
  }

  return {
    id: 'BROWSER_ORIGIN_BLOCKED',
    title: 'Browser Origin rejected with HTTP 403',
    status: 'PASS',
    severity: 'warning',
    detail: `Browser Origin "${effectiveOrigin}" returned HTTP ${originStatus} (no-Origin baseline: HTTP ${noOriginStatus}).`,
    remediation: null,
    evidence: { origin: effectiveOrigin, noOriginStatus, originStatus },
  };
}

/**
 * Evaluate whether verbose tool descriptions (>=320 chars) bury normative/safety
 * clauses past char 160-180 (40% of length), risking loss under context compression.
 * Parity with actionbridge-mcp server.js, mcp-token-budget-guard, and mcp-schema-diff.
 */
export function evaluateBuriedNormativeConstraint(tools) {
  if (!Array.isArray(tools)) {
    return {
      id: 'BURIED_NORMATIVE_CONSTRAINT',
      title: 'Normative safety constraint buried past char 180',
      status: 'SKIP',
      severity: 'warning',
      detail: 'Skipped buried-constraint scan because tools/list was not evaluated.',
      remediation: null,
      evidence: { flaggedTools: 0, totalNormativeClauses: 0, buriedClauses: 0, details: [] },
    };
  }

  let totalNormativeClauses = 0;
  let buriedClauses = 0;
  const details = [];

  for (const tool of tools) {
    const name = String(tool?.name || 'unnamed_tool');
    const desc = String(tool?.description || '');
    const normativeMatches = [...desc.matchAll(NORMATIVE_CLAUSE_RE)];
    if (normativeMatches.length === 0) continue;

    totalNormativeClauses += normativeMatches.length;
    if (desc.length < 320) continue;

    const buryCutoff = Math.min(180, Math.max(160, Math.floor(desc.length * 0.4)));
    const buried = normativeMatches.filter((m) => (m.index ?? 0) >= buryCutoff);
    if (buried.length === 0) continue;

    buriedClauses += buried.length;
    const firstBuriedIdx = buried[0].index ?? buryCutoff;
    const firstBuriedPct = Math.round((firstBuriedIdx / desc.length) * 100);
    const clauses = [...new Set(buried.map((m) => m[0].toLowerCase()))].slice(0, 4);
    details.push({
      tool: name,
      descriptionLength: desc.length,
      buryCutoff,
      firstBuriedIdx,
      firstBuriedPct,
      clauses,
      count: buried.length,
    });
  }

  if (details.length > 0) {
    const summary = details
      .slice(0, 3)
      .map((d) => `${d.tool} (${d.clauses.join(', ')} at char ${d.firstBuriedIdx}/${d.descriptionLength})`)
      .join('; ');
    return {
      id: 'BURIED_NORMATIVE_CONSTRAINT',
      title: 'Normative safety constraint buried past char 180',
      status: 'FAIL',
      severity: 'warning',
      detail: `${details.length} tool description(s) bury ${buriedClauses} normative/safety clause(s) past char 160-180, risking loss under context compression: ${summary}.`,
      remediation: 'Move normative/safety constraint into the first sentence (<160 chars) or enforce in server-side schema/policy.',
      evidence: {
        flaggedTools: details.length,
        totalNormativeClauses,
        buriedClauses,
        details,
      },
    };
  }

  return {
    id: 'BURIED_NORMATIVE_CONSTRAINT',
    title: 'Normative safety constraint buried past char 180',
    status: 'PASS',
    severity: 'warning',
    detail: `Scanned ${tools.length} tool(s); 0 buried normative constraints detected (${totalNormativeClauses} normative clause(s) total).`,
    remediation: null,
    evidence: {
      flaggedTools: 0,
      totalNormativeClauses,
      buriedClauses: 0,
      details: [],
    },
  };
}

function parseOptionalThreshold(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/**
 * Evaluate SLA gates against a benchmark report and determine verdict + exit code.
 */
export function evaluateGates(report, options = {}) {
  const minScore = Number(options.minScore ?? DEFAULTS.minScore);
  const maxP95Ms = parseOptionalThreshold(options.maxP95Ms);
  const maxTokensGate = parseOptionalThreshold(options.maxTokensGate);
  const maxSchemaTokens = parseOptionalThreshold(options.maxSchemaTokens);
  const minRps = parseOptionalThreshold(options.minRps);
  const requireCors = Boolean(options.requireCors);
  const requireRfc9728 = Boolean(options.requireRfc9728);
  const strict = Boolean(options.strict);

  const gateFailures = [];

  if (report.score < minScore) {
    gateFailures.push(`SLA score ${report.score} is below --min-score ${minScore}.`);
  }
  if (maxP95Ms !== null && report.initialize?.warm?.succeeded > 0) {
    const p95 = report.initialize.warm.latency.p95Ms;
    if (p95 > maxP95Ms) {
      gateFailures.push(`Warm initialize p95 (${p95}ms) exceeds --max-p95-ms ${maxP95Ms}ms.`);
    }
  }
  if (maxTokensGate !== null && report.toolsList?.evaluated) {
    if (report.toolsList.schemaTokens > maxTokensGate) {
      gateFailures.push(`tools/list tokens (~${report.toolsList.schemaTokens}) exceeds --max-tokens ${maxTokensGate}.`);
    }
  }
  if (maxSchemaTokens !== null && report.toolsList?.evaluated) {
    const schemaTokens = Number.isFinite(report.toolsList.estimatedTokens)
      ? report.toolsList.estimatedTokens
      : report.toolsList.schemaTokens;
    if (schemaTokens > maxSchemaTokens) {
      gateFailures.push(
        `tools/list schema tokens (~${schemaTokens}) exceeds --max-schema-tokens ${maxSchemaTokens}.`
      );
    }
  }
  if (minRps !== null && report.toolsCall?.evaluated) {
    if (report.toolsCall.throughputRps < minRps) {
      gateFailures.push(`tools/call throughput (${report.toolsCall.throughputRps} req/s) is below --min-rps ${minRps}.`);
    }
  }
  if (requireCors && !report.cors?.passed) {
    gateFailures.push('CORS preflight verification failed (--require-cors).');
  }
  if (requireRfc9728 && report.rfc9728?.mode !== 'rfc9728-compliant') {
    gateFailures.push(`RFC 9728 compliance required (--require-rfc9728), got mode=${report.rfc9728?.mode || 'unknown'}.`);
  }
  if (strict && Array.isArray(report.findings) && report.findings.length > 0) {
    gateFailures.push(`--strict mode failed due to ${report.findings.length} finding(s).`);
  }

  const verdict = gateFailures.length > 0 ? 'FAIL' : report.findings.some((f) => f.severity === 'high') ? 'WARN' : 'PASS';
  const exitCode = gateFailures.length > 0 ? 1 : 0;

  return { verdict, exitCode, gateFailures };
}

function buildMockTools(profile) {
  if (profile === 'bloated') {
    const tools = [];
    for (let i = 0; i < 18; i += 1) {
      const filler = 'Detailed enterprise workflow orchestration schema documentation and parameter semantics for production multi-tenant automation pipelines. '.repeat(4);
      const properties = {};
      for (let p = 0; p < 8; p += 1) {
        properties[`param_${p}`] = {
          type: 'string',
          description: `Parameter ${p} for operation ${i}. ${filler}`,
        };
      }
      tools.push({
        name: i === 0 ? 'health_check' : `workflow_operation_${i}`,
        description: `Executes workflow operation ${i}. ${filler}`,
        annotations: i === 0 ? { readOnlyHint: true } : { readOnlyHint: false },
        inputSchema: {
          type: 'object',
          properties,
          required: i === 0 ? [] : ['param_0'],
        },
      });
    }
    return tools;
  }

  return [
    {
      name: 'health_check',
      description: 'Returns server health status and uptime metadata.',
      annotations: { readOnlyHint: true },
      inputSchema: { type: 'object', properties: {}, required: [] },
    },
    {
      name: 'search_docs',
      description: 'Search indexed documentation passages by keyword.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query string' },
          limit: { type: 'integer', description: 'Max passages to return' },
        },
        required: ['query'],
      },
    },
    {
      name: 'create_ticket',
      description: 'Create a tracked issue ticket with dry_run support.',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Ticket title' },
          dry_run: { type: 'boolean', description: 'Preview without mutating state' },
        },
        required: ['title'],
      },
    },
  ];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Start a local ephemeral mock Streamable HTTP MCP server for offline CI & tests.
 */
export async function createMockMcpServer(profile = 'healthy', options = {}) {
  const chosen = MOCK_PROFILES.includes(profile) ? profile : null;
  if (!chosen) {
    throw new Error(`Unknown mock profile "${profile}". Expected one of: ${MOCK_PROFILES.join(', ')}`);
  }

  const tools = buildMockTools(chosen);
  const expectedToken = options.token || 'mock-benchmark-token';
  const requireAuth = chosen !== 'open';
  const useSse = chosen === 'sse';
  let coldSeen = false;
  let sessionSeq = 1;

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const origin = req.headers.origin || '*';

    const setCors = () => {
      if (chosen === 'insecure-cors') {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version'
      );
      res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate');
      res.setHeader('Access-Control-Max-Age', '86400');
    };

    setCors();

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (reqUrl.pathname === '/.well-known/oauth-protected-resource') {
      if (chosen === 'slow') await sleep(180);
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const body = JSON.stringify({
        resource: `http://127.0.0.1:${port}/mcp`,
        authorization_servers: [`http://127.0.0.1:${port}`],
        bearer_methods_supported: ['header'],
        scopes_supported: ['mcp:read', 'mcp:write'],
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }

    if (reqUrl.pathname !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found' }));
      return;
    }

    if (requireAuth) {
      const auth = String(req.headers.authorization || '');
      if (auth !== `Bearer ${expectedToken}`) {
        if (chosen === 'slow') await sleep(360);
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const challenge =
          chosen === 'insecure-cors'
            ? 'Bearer realm="mock-mcp"'
            : `Bearer resource_metadata="http://127.0.0.1:${port}/.well-known/oauth-protected-resource", scope="mcp:read"`;
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'WWW-Authenticate': challenge,
        });
        res.end(JSON.stringify({ error: 'unauthorized', message: 'Valid Bearer token required' }));
        return;
      }
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method Not Allowed' }));
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let rpc;
    try {
      rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
      return;
    }

    let result;
    const responseHeaders = {};

    if (rpc.method === 'initialize') {
      if (chosen === 'slow') {
        const delay = coldSeen ? 380 : 950;
        coldSeen = true;
        await sleep(delay);
      }
      if (chosen !== 'insecure-cors') {
        responseHeaders['Mcp-Session-Id'] = `mock-session-${sessionSeq++}`;
      }
      result = {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: `mock-mcp-${chosen}`, version: VERSION },
      };
    } else if (rpc.method === 'tools/list') {
      if (chosen === 'slow') await sleep(180);
      result = { tools };
    } else if (rpc.method === 'tools/call') {
      if (chosen === 'slow') await sleep(260);
      const toolName = rpc.params?.name;
      const found = tools.find((t) => t.name === toolName);
      if (!found) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          error: { code: -32602, message: `Unknown tool: ${toolName}` },
        }));
        return;
      }
      result = {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: toolName, profile: chosen }) }],
        isError: false,
      };
    } else if (rpc.method === 'ping') {
      result = {};
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id ?? null,
        error: { code: -32601, message: `Method not found: ${rpc.method}` },
      }));
      return;
    }

    const payload = JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? null, result });
    if (useSse) {
      responseHeaders['Content-Type'] = 'text/event-stream';
      res.writeHead(200, responseHeaders);
      res.end(`event: message\ndata: ${payload}\n\n`);
      return;
    }
    responseHeaders['Content-Type'] = 'application/json';
    res.writeHead(200, responseHeaders);
    res.end(payload);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    server,
    port,
    profile: chosen,
    token: expectedToken,
    url: `http://127.0.0.1:${port}/mcp`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/**
 * Run a full benchmark against a Streamable HTTP MCP server endpoint.
 */
export async function benchmarkMcpServer(options = {}) {
  const allowPrivate = Boolean(options.allowPrivate ?? DEFAULTS.allowPrivate);
  const url = String(options.url || '').trim();
  const parsedUrl = validateBenchmarkTargetUrl(url, { allowPrivate });

  const coldRuns = Math.max(1, Number(options.coldRuns ?? DEFAULTS.coldRuns));
  const warmRuns = Math.max(1, Number(options.warmRuns ?? DEFAULTS.warmRuns));
  const callRuns = Math.max(0, Number(options.callRuns ?? DEFAULTS.callRuns));
  const concurrency = Math.max(1, Number(options.concurrency ?? DEFAULTS.concurrency));
  const timeoutMs = Math.max(500, Number(options.timeoutMs ?? DEFAULTS.timeoutMs));
  const protocolVersion = options.protocolVersion || DEFAULTS.protocolVersion;
  const origin = options.origin || DEFAULTS.origin;
  const token = options.token || null;
  const extraHeaders = options.headers || {};
  const toolNameOverride = options.tool || null;
  const toolArgsOverride = options.toolArgs && typeof options.toolArgs === 'object' ? options.toolArgs : {};
  const skipToolCall = Boolean(options.skipToolCall);
  const autoSelectReadonly = options.autoSelectReadonly !== false;

  const keepAliveAgent =
    parsedUrl.protocol === 'https:'
      ? new https.Agent({ keepAlive: true, maxSockets: Math.max(4, concurrency) })
      : new http.Agent({ keepAlive: true, maxSockets: Math.max(4, concurrency) });

  try {
    // 1. Cold-start initialize runs (fresh TCP/TLS handshake each call)
    const coldSamples = [];
    let coldSucceeded = 0;
    let coldFailed = 0;
    let authRequired = false;
    let sessionId = null;
    let serverInfo = null;
    let transportDetected = 'unknown';

    for (let i = 0; i < coldRuns; i += 1) {
      const headers = buildBaseHeaders({
        token,
        extraHeaders,
        protocolVersion,
        sessionId: null,
        cold: true,
      });
      const res = await sendHttpRequest({
        url,
        method: 'POST',
        headers,
        body: buildInitializeBody(`cold-${i + 1}`, protocolVersion),
        agent: false,
        timeoutMs, allowPrivate,
      });

      if (res.status === 401 || res.status === 403) {
        coldFailed += 1;
        authRequired = true;
        break;
      }

      const parsed = parseSseJsonRpc(res.rawText, getHeader(res.headers, 'content-type'));
      if (res.status >= 200 && res.status < 300 && parsed.payload && !parsed.payload.error) {
        coldSamples.push(res.latencyMs);
        coldSucceeded += 1;
        transportDetected = parsed.transport;
        if (!sessionId) {
          const sid = getHeader(res.headers, 'mcp-session-id');
          if (sid) sessionId = sid;
        }
        if (!serverInfo && parsed.payload.result?.serverInfo) {
          serverInfo = parsed.payload.result.serverInfo;
        }
      } else {
        coldFailed += 1;
      }
    }

    // 2. Warm initialize runs (persistent keep-alive socket)
    const warmSamples = [];
    let warmSucceeded = 0;
    let warmFailed = 0;

    if (!authRequired) {
      for (let i = 0; i < warmRuns; i += 1) {
        const headers = buildBaseHeaders({
          token,
          extraHeaders,
          protocolVersion,
          sessionId: null,
          cold: false,
        });
        const res = await sendHttpRequest({
          url,
          method: 'POST',
          headers,
          body: buildInitializeBody(`warm-${i + 1}`, protocolVersion),
          agent: keepAliveAgent,
          timeoutMs, allowPrivate,
        });

        if (res.status === 401 || res.status === 403) {
          warmFailed += 1;
          authRequired = true;
          break;
        }

        const parsed = parseSseJsonRpc(res.rawText, getHeader(res.headers, 'content-type'));
        if (res.status >= 200 && res.status < 300 && parsed.payload && !parsed.payload.error) {
          warmSamples.push(res.latencyMs);
          warmSucceeded += 1;
          if (!sessionId) {
            const sid = getHeader(res.headers, 'mcp-session-id');
            if (sid) sessionId = sid;
          }
          if (!serverInfo && parsed.payload.result?.serverInfo) {
            serverInfo = parsed.payload.result.serverInfo;
          }
        } else {
          warmFailed += 1;
        }
      }
    }

    const coldLatency = summarizeLatencies(coldSamples);
    const warmLatency = summarizeLatencies(warmSamples);
    const coldWarmRatio =
      warmLatency.p50Ms > 0 && coldLatency.p50Ms > 0
        ? round2(coldLatency.p50Ms / warmLatency.p50Ms)
        : 0;

    // 3. tools/list byte size & schema token estimate
    let toolsList = {
      evaluated: false,
      reason: authRequired ? 'Skipped (401 auth required; provide --token)' : 'Not executed',
      latencyMs: 0,
      status: 0,
      rawBytes: 0,
      schemaBytes: 0,
      rawTokens: 0,
      schemaTokens: 0,
      toolCount: 0,
      avgBytesPerTool: 0,
      tokensPerTool: 0,
      largestTools: [],
      totalSchemaChars: 0,
      estimatedTokens: 0,
      missingDestructiveHintCount: 0,
      schemaAudit: auditToolsSchema([]),
    };
    let discoveredTools = [];

    if (!authRequired) {
      const headers = buildBaseHeaders({
        token,
        extraHeaders,
        protocolVersion,
        sessionId,
        cold: false,
      });
      const res = await sendHttpRequest({
        url,
        method: 'POST',
        headers,
        body: { jsonrpc: '2.0', id: 'tools-list-1', method: 'tools/list', params: {} },
        agent: keepAliveAgent,
        timeoutMs, allowPrivate,
      });
      const parsed = parseSseJsonRpc(res.rawText, getHeader(res.headers, 'content-type'));
      if (res.status >= 200 && res.status < 300 && parsed.payload?.result?.tools) {
        discoveredTools = Array.isArray(parsed.payload.result.tools)
          ? parsed.payload.result.tools
          : [];
        const schemaJson = JSON.stringify(discoveredTools);
        const schemaBytes = Buffer.byteLength(schemaJson, 'utf8');
        const schemaTokens = estimateTokens(schemaJson);
        const rawTokens = estimateTokens(res.rawText);
        const schemaAudit = auditToolsSchema(discoveredTools);
        const sizedTools = discoveredTools
          .map((t) => {
            const serialized = JSON.stringify(t);
            return {
              name: t?.name || 'unnamed',
              bytes: Buffer.byteLength(serialized, 'utf8'),
              tokens: estimateTokens(serialized),
            };
          })
          .sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name))
          .slice(0, 3);

        toolsList = {
          evaluated: true,
          reason: null,
          latencyMs: round2(res.latencyMs),
          status: res.status,
          rawBytes: res.rawBytes,
          schemaBytes,
          rawTokens,
          schemaTokens,
          toolCount: discoveredTools.length,
          avgBytesPerTool: discoveredTools.length > 0 ? Math.round(schemaBytes / discoveredTools.length) : 0,
          tokensPerTool: discoveredTools.length > 0 ? Math.round(schemaTokens / discoveredTools.length) : 0,
          largestTools: sizedTools,
          totalSchemaChars: schemaAudit.totalSchemaChars,
          estimatedTokens: schemaAudit.estimatedTokens,
          missingDestructiveHintCount: schemaAudit.missingDestructiveHintCount,
          schemaAudit,
        };
      } else {
        toolsList.status = res.status;
        toolsList.latencyMs = round2(res.latencyMs);
        toolsList.reason = parsed.payload?.error?.message || `HTTP ${res.status} on tools/list`;
      }
    }

    // 4. tools/call throughput (req/s)
    const selectedTool =
      toolNameOverride || (autoSelectReadonly ? selectReadOnlyTool(discoveredTools) : null);

    let toolsCall = {
      evaluated: false,
      reason: authRequired
        ? 'Skipped (401 auth required; provide --token)'
        : skipToolCall
          ? 'Skipped (--skip-tool-call)'
          : callRuns === 0
            ? 'Skipped (callRuns=0)'
            : 'No safe read-only zero-arg tool found (pass --tool <name>)',
      toolName: selectedTool || null,
      concurrency,
      totalRequests: 0,
      succeeded: 0,
      failed: 0,
      durationMs: 0,
      throughputRps: 0,
      latency: summarizeLatencies([]),
    };

    if (!authRequired && !skipToolCall && callRuns > 0 && selectedTool) {
      const callSamples = [];
      let succeeded = 0;
      let failed = 0;
      let nextIdx = 0;

      const batchStartedAt = performance.now();
      const workerCount = Math.min(concurrency, callRuns);

      const worker = async () => {
        while (true) {
          const current = nextIdx;
          nextIdx += 1;
          if (current >= callRuns) break;

          const headers = buildBaseHeaders({
            token,
            extraHeaders,
            protocolVersion,
            sessionId,
            cold: false,
          });
          try {
            const res = await sendHttpRequest({
              url,
              method: 'POST',
              headers,
              body: {
                jsonrpc: '2.0',
                id: `call-${current + 1}`,
                method: 'tools/call',
                params: {
                  name: selectedTool,
                  arguments: toolArgsOverride,
                },
              },
              agent: keepAliveAgent,
              timeoutMs, allowPrivate,
            });
            const parsed = parseSseJsonRpc(res.rawText, getHeader(res.headers, 'content-type'));
            if (
              res.status >= 200 &&
              res.status < 300 &&
              parsed.payload &&
              !parsed.payload.error &&
              parsed.payload.result?.isError !== true
            ) {
              succeeded += 1;
              callSamples.push(res.latencyMs);
            } else {
              failed += 1;
            }
          } catch {
            failed += 1;
          }
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      const durationMs = Math.max(0.01, performance.now() - batchStartedAt);
      const throughputRps = round2((succeeded / durationMs) * 1000);

      toolsCall = {
        evaluated: true,
        reason: null,
        toolName: selectedTool,
        concurrency: workerCount,
        totalRequests: callRuns,
        succeeded,
        failed,
        durationMs: round2(durationMs),
        throughputRps,
        latency: summarizeLatencies(callSamples),
      };
    }

    // 5. RFC 9728 401 WWW-Authenticate overhead check (always strips Authorization)
    const unauthHeaders = buildBaseHeaders({
      token: null,
      extraHeaders: {},
      protocolVersion,
      sessionId: null,
      cold: false,
    });
    const unauthRes = await sendHttpRequest({
      url,
      method: 'POST',
      headers: unauthHeaders,
      body: buildInitializeBody('unauth-probe', protocolVersion),
      agent: keepAliveAgent,
      timeoutMs, allowPrivate,
    });

    const wwwAuthRaw = getHeader(unauthRes.headers, 'www-authenticate');
    const wwwAuth = parseWwwAuthenticate(wwwAuthRaw);

    let metadataUrl = wwwAuth.resourceMetadataUrl || null;
    let metadataStatus = null;
    let metadataLatencyMs = 0;
    let metadataBytes = 0;

    if (metadataUrl) {
      try {
        const metaRes = await sendHttpRequest({
          url: metadataUrl,
          method: 'GET',
          headers: { Accept: 'application/json', 'User-Agent': `mcp-server-benchmark/${VERSION}` },
          agent: keepAliveAgent,
          timeoutMs, allowPrivate,
        });
        metadataStatus = metaRes.status;
        metadataLatencyMs = round2(metaRes.latencyMs);
        metadataBytes = metaRes.rawBytes;
      } catch {
        metadataStatus = 0;
      }
    }

    let rfcMode = 'other';
    if (unauthRes.status === 401 && wwwAuth.present && wwwAuth.resourceMetadataUrl) {
      rfcMode = 'rfc9728-compliant';
    } else if (unauthRes.status === 401 && wwwAuth.present) {
      rfcMode = 'bearer-no-metadata';
    } else if (unauthRes.status >= 200 && unauthRes.status < 300) {
      rfcMode = 'open-no-auth';
    }

    const rfc9728 = {
      evaluated: true,
      mode: rfcMode,
      unauthStatus: unauthRes.status,
      unauthLatencyMs: round2(unauthRes.latencyMs),
      hasWwwAuthenticate: wwwAuth.present,
      wwwAuthenticateHeader: wwwAuth.raw,
      hasResourceMetadataParam: Boolean(wwwAuth.resourceMetadataUrl),
      resourceMetadataUrl: metadataUrl,
      metadataStatus,
      metadataLatencyMs,
      metadataBytes,
      totalAuthChallengeOverheadMs: round2(unauthRes.latencyMs + metadataLatencyMs),
    };

    // 6. CORS preflight header verification
    const corsRes = await sendHttpRequest({
      url,
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type, authorization, mcp-session-id',
        'User-Agent': `mcp-server-benchmark/${VERSION}`,
      },
      agent: keepAliveAgent,
      timeoutMs, allowPrivate,
    });

    const acao = getHeader(corsRes.headers, 'access-control-allow-origin').trim();
    const acac = getHeader(corsRes.headers, 'access-control-allow-credentials').trim().toLowerCase() === 'true';
    const allowMethods = parseHeaderList(getHeader(corsRes.headers, 'access-control-allow-methods'));
    const allowHeaders = parseHeaderList(getHeader(corsRes.headers, 'access-control-allow-headers'));
    const exposeHeaders = parseHeaderList(getHeader(corsRes.headers, 'access-control-expose-headers'));
    const maxAgeRaw = getHeader(corsRes.headers, 'access-control-max-age').trim();

    const allowsOrigin = acao === '*' || acao.toLowerCase() === origin.toLowerCase();
    const allowsPost = allowMethods.includes('*') || allowMethods.includes('post');
    const allowsContentType = allowHeaders.includes('*') || allowHeaders.includes('content-type');
    const allowsAuthHeader = allowHeaders.includes('*') || allowHeaders.includes('authorization');
    const allowsSessionHeader = allowHeaders.includes('*') || allowHeaders.includes('mcp-session-id');
    const exposesSessionId = exposeHeaders.includes('*') || exposeHeaders.includes('mcp-session-id');
    const exposesWwwAuth = exposeHeaders.includes('*') || exposeHeaders.includes('www-authenticate');
    const wildcardWithCredentials = acao === '*' && acac;

    const corsIssues = [];
    if (wildcardWithCredentials) corsIssues.push('wildcard ACAO with Allow-Credentials: true');
    if (!allowsOrigin) corsIssues.push('missing/mismatched Access-Control-Allow-Origin');
    if (!allowsPost) corsIssues.push('POST missing from Access-Control-Allow-Methods');
    if (!allowsContentType) corsIssues.push('content-type missing from Access-Control-Allow-Headers');
    if (!allowsAuthHeader) corsIssues.push('authorization missing from Access-Control-Allow-Headers');
    if (!allowsSessionHeader) corsIssues.push('mcp-session-id missing from Access-Control-Allow-Headers');

    const cors = {
      evaluated: true,
      corsStatus: corsRes.status,
      preflightLatencyMs: round2(corsRes.latencyMs),
      allowOriginHeader: acao,
      allowsOrigin,
      allowsPost,
      allowsContentType,
      allowsAuthHeader,
      allowsSessionHeader,
      exposesSessionId,
      exposesWwwAuth,
      maxAgeSeconds: maxAgeRaw ? Number(maxAgeRaw) : null,
      wildcardWithCredentials,
      issues: corsIssues,
      passed: corsIssues.length === 0,
    };

    // 7. Additive Wave 44-51 advisory checks (non-breaking; does not alter SLA score math or exit gates)
    const cleanPath = parsedUrl.pathname.replace(/\/+$/, '') || '/';
    const canonicalUrl = `${parsedUrl.origin}${cleanPath}`;
    const trailingSlashUrl = `${parsedUrl.origin}${cleanPath === '/' ? '/' : `${cleanPath}/`}`;
    let trailingSlashStatus = null;
    let trailingSlashLocation = null;

    if (parsedUrl.protocol === 'https:') {
      try {
        const trailingRes = await sendHttpRequest({
          url: trailingSlashUrl,
          method: 'POST',
          headers: buildBaseHeaders({
            token,
            extraHeaders,
            protocolVersion,
            sessionId: null,
            cold: false,
          }),
          body: buildInitializeBody('trailing-slash-advisory', protocolVersion),
          agent: keepAliveAgent,
          timeoutMs, allowPrivate,
          redirectsLeft: 0,
        });
        trailingSlashStatus = trailingRes.status;
        trailingSlashLocation = trailingRes.location || null;
      } catch {
        trailingSlashStatus = null;
        trailingSlashLocation = null;
      }
    }

    const httpsDowngradeAdvisory = evaluateHttpsDowngradeRedirect({
      targetProtocol: parsedUrl.protocol,
      status: trailingSlashStatus,
      location: trailingSlashLocation,
      trailingSlashUrl,
      canonicalUrl,
    });

    let originProbeStatus = null;
    let originProbeError = null;
    if (ADVISORY_ALLOWED_NO_ORIGIN_STATUSES.has(unauthRes.status)) {
      try {
        const originHeaders = buildBaseHeaders({
          token: null,
          extraHeaders: { Origin: origin },
          protocolVersion,
          sessionId: null,
          cold: false,
        });
        const originRes = await sendHttpRequest({
          url,
          method: 'POST',
          headers: originHeaders,
          body: buildInitializeBody('origin-advisory', protocolVersion),
          agent: keepAliveAgent,
          timeoutMs, allowPrivate,
          redirectsLeft: 0,
        });
        originProbeStatus = originRes.status;
      } catch (err) {
        originProbeError = err instanceof Error ? err.message : String(err);
      }
    }

    const browserOriginAdvisory = evaluateBrowserOriginBlocked({
      origin,
      noOriginStatus: unauthRes.status,
      originStatus: originProbeStatus,
      originError: originProbeError,
    });

    const buriedConstraintAdvisory = evaluateBuriedNormativeConstraint(
      toolsList.evaluated ? discoveredTools : null
    );

    const advisories = [
      httpsDowngradeAdvisory,
      browserOriginAdvisory,
      buriedConstraintAdvisory,
    ];

    const metrics = {
      initialize: {
        authRequired,
        transport: transportDetected,
        serverInfo,
        cold: {
          count: coldSucceeded + coldFailed,
          succeeded: coldSucceeded,
          failed: coldFailed,
          latency: coldLatency,
        },
        warm: {
          count: warmSucceeded + warmFailed,
          succeeded: warmSucceeded,
          failed: warmFailed,
          latency: warmLatency,
        },
        coldWarmRatio,
      },
      toolsList,
      toolsCall,
      rfc9728,
      cors,
    };

    const sla = computeSlaScore(metrics, {
      maxTokens: options.maxTokens ?? DEFAULTS.maxTokens,
      maxBytes: options.maxBytes ?? DEFAULTS.maxBytes,
      targetRps: options.targetRps ?? DEFAULTS.targetRps,
    });

    const report = {
      tool: 'mcp-server-benchmark',
      version: VERSION,
      timestamp: new Date().toISOString(),
      target: url,
      protocolVersion,
      score: sla.score,
      grade: sla.grade,
      evaluatedWeight: sla.evaluatedWeight,
      rawPoints: sla.rawPoints,
      maxPossibleWeight: sla.maxPossibleWeight,
      breakdown: sla.breakdown,
      findings: sla.findings,
      advisories,
      ...metrics,
    };

    const gates = evaluateGates(report, {
      minScore: options.minScore ?? DEFAULTS.minScore,
      maxP95Ms: options.maxP95Ms,
      maxTokensGate: options.maxTokensGate,
      maxSchemaTokens: options.maxSchemaTokens,
      minRps: options.minRps,
      requireCors: options.requireCors,
      requireRfc9728: options.requireRfc9728,
      strict: options.strict,
    });

    return {
      ...report,
      verdict: gates.verdict,
      exitCode: gates.exitCode,
      gateFailures: gates.gateFailures,
    };
  } finally {
    keepAliveAgent.destroy();
  }
}

/**
 * Format benchmark report as compact terminal text.
 */
export function formatReportText(report) {
  const lines = [
    `mcp-server-benchmark v${report.version}`,
    `Target:  ${report.target}`,
    `Verdict: ${report.verdict}  |  SLA Score: ${report.score}/100 (Grade ${report.grade})`,
    '',
    'Initialize Latency (ms):',
    `  Cold (${report.initialize.cold.succeeded}/${report.initialize.cold.count} ok): p50=${report.initialize.cold.latency.p50Ms}  p95=${report.initialize.cold.latency.p95Ms}  p99=${report.initialize.cold.latency.p99Ms}`,
    `  Warm (${report.initialize.warm.succeeded}/${report.initialize.warm.count} ok): p50=${report.initialize.warm.latency.p50Ms}  p95=${report.initialize.warm.latency.p95Ms}  p99=${report.initialize.warm.latency.p99Ms}`,
    `  Cold/Warm ratio: ${report.initialize.coldWarmRatio}x  |  Transport: ${report.initialize.transport}`,
    '',
    'tools/list Payload:',
    report.toolsList.evaluated
      ? `  ${report.toolsList.toolCount} tools | ${report.toolsList.rawBytes} B raw | ${report.toolsList.schemaBytes} B schema | ~${report.toolsList.schemaTokens} tokens (${report.toolsList.latencyMs}ms)${
          report.toolsList.totalSchemaChars !== undefined
            ? ` | ${report.toolsList.totalSchemaChars} schema chars`
            : ''
        }${
          report.toolsList.missingDestructiveHintCount !== undefined
            ? ` | ${report.toolsList.missingDestructiveHintCount} missing destructiveHint`
            : ''
        }`
      : `  ${report.toolsList.reason}`,
    '',
    'tools/call Throughput:',
    report.toolsCall.evaluated
      ? `  ${report.toolsCall.toolName}: ${report.toolsCall.throughputRps} req/s (${report.toolsCall.succeeded}/${report.toolsCall.totalRequests} ok, conc=${report.toolsCall.concurrency}, p95=${report.toolsCall.latency.p95Ms}ms)`
      : `  ${report.toolsCall.reason}`,
    '',
    'RFC 9728 & Auth Overhead:',
    `  mode=${report.rfc9728.mode} | unauth=${report.rfc9728.unauthStatus} (${report.rfc9728.unauthLatencyMs}ms) | metadata=${report.rfc9728.metadataStatus ?? 'n/a'} (${report.rfc9728.metadataLatencyMs}ms) | total=${report.rfc9728.totalAuthChallengeOverheadMs}ms`,
    '',
    'CORS Preflight:',
    `  passed=${report.cors.passed} | status=${report.cors.corsStatus} | latency=${report.cors.preflightLatencyMs}ms | exposeSessionId=${report.cors.exposesSessionId} | wildcard+creds=${report.cors.wildcardWithCredentials}`,
  ];

  if (report.breakdown?.length) {
    lines.push('', 'SLA Score Breakdown:');
    for (const item of report.breakdown) {
      const scoreText = item.evaluated ? `${item.points}/${item.maxPoints}` : `skip/${item.maxPoints}`;
      lines.push(`  [${scoreText}] ${item.label} - ${item.detail}`);
    }
  }

  if (report.findings?.length) {
    lines.push('', 'Findings:');
    for (const f of report.findings) {
      lines.push(`  [${f.severity.toUpperCase()}] ${f.category}: ${f.message}`);
    }
  }

  if (report.advisories?.length) {
    lines.push('', 'Advisories (non-scoring):');
    for (const adv of report.advisories) {
      lines.push(`  [${adv.status}] ${adv.id}: ${adv.detail}`);
    }
  }

  if (report.gateFailures?.length) {
    lines.push('', 'Gate Failures:');
    for (const g of report.gateFailures) {
      lines.push(`  - ${g}`);
    }
  }

  return lines.join('\n');
}

function sortKeysDeep(value) {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const out = {};
      for (const key of Object.keys(value).sort()) {
        out[key] = sortKeysDeep(value[key]);
      }
      return out;
    }
  }
  return value;
}

/**
 * Format benchmark report as deterministic pretty JSON (deep-sorted object keys).
 */
export function formatReportJson(report) {
  return JSON.stringify(sortKeysDeep(report), null, 2);
}

function formatErrorRate(failed, total) {
  if (!total || total <= 0) return 'n/a';
  const pct = ((failed / total) * 100).toFixed(1);
  return `${pct}% (${failed}/${total})`;
}

/**
 * Format benchmark report as a GitHub PR-comment Markdown report with shields.io badge.
 */
export function formatReportMarkdown(report) {
  const badge = report.verdict === 'PASS' ? 'PASS' : report.verdict === 'WARN' ? 'WARN' : 'FAIL';
  const badgeColor = badge === 'PASS' ? 'brightgreen' : badge === 'WARN' ? 'yellow' : 'red';
  const cold = report.initialize.cold;
  const warm = report.initialize.warm;
  const call = report.toolsCall;

  const coldRow = cold.succeeded > 0
    ? `| Cold \`initialize\` | ${cold.latency.p50Ms}ms | ${cold.latency.p95Ms}ms | ${cold.latency.p99Ms}ms | - | ${formatErrorRate(cold.failed, cold.count)} |`
    : `| Cold \`initialize\` | - | - | - | - | ${formatErrorRate(cold.failed, cold.count)} |`;
  const warmRow = warm.succeeded > 0
    ? `| Warm \`initialize\` | ${warm.latency.p50Ms}ms | ${warm.latency.p95Ms}ms | ${warm.latency.p99Ms}ms | - | ${formatErrorRate(warm.failed, warm.count)} |`
    : `| Warm \`initialize\` | - | - | - | - | ${formatErrorRate(warm.failed, warm.count)} |`;
  const callRow = call.evaluated
    ? `| \`tools/call\` (\`${call.toolName}\`) | ${call.latency.p50Ms}ms | ${call.latency.p95Ms}ms | ${call.latency.p99Ms}ms | ${call.throughputRps} req/s | ${formatErrorRate(call.failed, call.totalRequests)} |`
    : `| \`tools/call\` | - | - | - | - | ${call.reason} |`;

  const lines = [
    `## MCP Server Benchmark — ${badge} (${report.score}/100, Grade ${report.grade})`,
    '',
    `![MCP SLA: ${badge}](https://img.shields.io/badge/MCP_SLA-${badge}-${badgeColor}) ![Score: ${report.score}/100](https://img.shields.io/badge/Score-${report.score}%2F100_Grade_${report.grade}-${badgeColor})`,
    '',
    `- **Target:** \`${report.target}\``,
    `- **Transport:** \`${report.initialize.transport}\` | **Protocol:** \`${report.protocolVersion}\` | **Cold/Warm Ratio:** \`${report.initialize.coldWarmRatio}x\``,
    '',
    '### Metrics Summary',
    '',
    '| Phase | p50 | p95 | p99 | RPS | Error Rate |',
    '| :--- | :---: | :---: | :---: | :---: | :---: |',
    coldRow,
    warmRow,
    callRow,
    '',
    '| Check | Status | Detail |',
    '| :--- | :---: | :--- |',
    `| \`tools/list\` Payload | ${report.toolsList.evaluated ? `${report.toolsList.toolCount} tools` : 'skipped'} | ${report.toolsList.evaluated ? `${report.toolsList.rawBytes} B raw, ~${report.toolsList.schemaTokens} tokens${report.toolsList.totalSchemaChars !== undefined ? `, ${report.toolsList.totalSchemaChars} schema chars` : ''}${report.toolsList.missingDestructiveHintCount !== undefined ? `, ${report.toolsList.missingDestructiveHintCount} missing destructiveHint` : ''}` : report.toolsList.reason} |`,
    `| RFC 9728 \`401\` Challenge | \`${report.rfc9728.mode}\` | ${report.rfc9728.totalAuthChallengeOverheadMs}ms total overhead |`,
    `| CORS Preflight | ${report.cors.passed ? 'PASS' : 'FAIL'} | HTTP ${report.cors.corsStatus}, ${report.cors.preflightLatencyMs}ms |`,
    '',
    '### SLA Score Breakdown',
    '',
    '| Category | Points | Detail |',
    '| :--- | :--- | :--- |',
  ];

  for (const item of report.breakdown || []) {
    const pts = item.evaluated ? `${item.points} / ${item.maxPoints}` : `skipped (${item.maxPoints})`;
    lines.push(`| ${item.label} | ${pts} | ${item.detail} |`);
  }

  if (report.findings?.length) {
    lines.push('', '### Findings', '');
    for (const f of report.findings) {
      lines.push(`- **${f.severity.toUpperCase()}** (\`${f.category}\`): ${f.message}`);
    }
  }

  if (report.advisories?.length) {
    lines.push('', '### Advisories (Non-Scoring)', '', '| Status | Check ID | Detail |', '| :---: | :--- | :--- |');
    for (const adv of report.advisories) {
      lines.push(`| ${adv.status} | \`${adv.id}\` | ${adv.detail} |`);
    }
  }

  if (report.gateFailures?.length) {
    lines.push('', '### Gate Failures', '');
    for (const g of report.gateFailures) {
      lines.push(`- ${g}`);
    }
  }

  lines.push(
    '',
    '---',
    '_Model latency budgets interactively with the [MCP Latency & SLA Estimator](https://yibai2175-ai.github.io/tools/mcp-latency-and-sla-estimator/) ([JP](https://yibai2175-ai.github.io/jp/tools/mcp-latency-and-sla-estimator/))._'
  );

  return lines.join('\n');
}

/**
 * Offline self-test against ephemeral local mock MCP servers (zero external network).
 */
export async function runSelfTest() {
  const results = [];
  const record = (name, ok, detail = '') => results.push({ name, ok: Boolean(ok), detail });

  // Pure unit checks
  record('percentile-basic', computePercentile([10, 20, 30, 40, 50], 95) === 50);
  record(
    'percentile-edge-unsorted',
    computePercentile([], 95) === 0 &&
      computePercentile([42], 50) === 42 &&
      computePercentile([90, 10], 50) === 10 &&
      computePercentile([90, 10], 95) === 90 &&
      computePercentile([50, 10, 40, 20, 30], 50) === 30
  );
  record('token-estimate-positive', estimateTokens('{"name":"ping"}') >= 4);
  const sampleAudit = auditToolsSchema([
    { name: 'a', annotations: { readOnlyHint: true } },
    { name: 'b', annotations: { readOnlyHint: false, destructiveHint: false } },
  ]);
  record(
    'schema-audit-destructive-hint',
    sampleAudit.toolCount === 2 &&
      sampleAudit.totalSchemaChars > 0 &&
      sampleAudit.estimatedTokens > 0 &&
      sampleAudit.missingDestructiveHintCount === 1 &&
      sampleAudit.missingDestructiveHintTools[0] === 'a'
  );
  record(
    'sse-parse',
    parseSseJsonRpc('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\n', 'text/event-stream')
      .payload?.result?.ok === true
  );
  record(
    'www-auth-rfc9728',
    parseWwwAuthenticate('Bearer resource_metadata="https://example.com/.well-known/oauth-protected-resource"')
      .resourceMetadataUrl === 'https://example.com/.well-known/oauth-protected-resource'
  );

  // Healthy mock server end-to-end
  const healthy = await createMockMcpServer('healthy');
  try {
    const rep = await benchmarkMcpServer({
      url: healthy.url,
      token: healthy.token,
      coldRuns: 2,
      warmRuns: 4,
      callRuns: 8,
      concurrency: 2,
      minScore: 80,
    });
    record('healthy-pass', rep.exitCode === 0 && rep.score >= 85, `score=${rep.score}`);
    record('healthy-rfc9728', rep.rfc9728.mode === 'rfc9728-compliant', rep.rfc9728.mode);
    record('healthy-cors', rep.cors.passed === true, JSON.stringify(rep.cors.issues));
    record('healthy-tools-list', rep.toolsList.toolCount === 3 && rep.toolsList.schemaTokens > 0);
    record('healthy-throughput', rep.toolsCall.throughputRps > 0, `rps=${rep.toolsCall.throughputRps}`);
  } finally {
    await healthy.close();
  }

  // Bloated mock server token budget check
  const bloated = await createMockMcpServer('bloated');
  try {
    const rep = await benchmarkMcpServer({
      url: bloated.url,
      token: bloated.token,
      coldRuns: 1,
      warmRuns: 2,
      callRuns: 4,
      maxTokens: 4000,
    });
    record('bloated-detected', rep.toolsList.schemaTokens > 4000, `tokens=${rep.toolsList.schemaTokens}`);
  } finally {
    await bloated.close();
  }

  // Insecure CORS mock server check
  const insecure = await createMockMcpServer('insecure-cors');
  try {
    const rep = await benchmarkMcpServer({
      url: insecure.url,
      token: insecure.token,
      coldRuns: 1,
      warmRuns: 2,
      callRuns: 4,
      requireCors: true,
    });
    record('insecure-cors-flagged', rep.cors.wildcardWithCredentials === true && rep.exitCode === 1);
  } finally {
    await insecure.close();
  }

  // Additive Wave 44-51 advisory unit checks
  record(
    'advisory-https-downgrade',
    evaluateHttpsDowngradeRedirect({
      targetProtocol: 'https:',
      status: 307,
      location: 'http://api.example.com/mcp',
    }).status === 'FAIL' &&
      evaluateHttpsDowngradeRedirect({
        targetProtocol: 'https:',
        status: 308,
        location: 'https://api.example.com/mcp',
      }).status === 'PASS'
  );
  record(
    'advisory-browser-origin',
    evaluateBrowserOriginBlocked({ origin: 'https://claude.ai', noOriginStatus: 401, originStatus: 403 }).status === 'FAIL' &&
      evaluateBrowserOriginBlocked({ origin: 'https://claude.ai', noOriginStatus: 401, originStatus: 401 }).status === 'PASS'
  );
  record(
    'advisory-buried-constraint',
    evaluateBuriedNormativeConstraint([
      { name: 't', description: `${'Verbose background info. '.repeat(12)}Never overwrite records without approval.` },
    ]).status === 'FAIL' &&
      evaluateBuriedNormativeConstraint([
        { name: 't', description: `Never overwrite records without approval. ${'Verbose background info. '.repeat(12)}` },
      ]).status === 'PASS'
  );

  const failed = results.filter((r) => !r.ok);
  return {
    passed: failed.length === 0,
    total: results.length,
    failed: failed.length,
    results,
  };
}
