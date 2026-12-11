/**
 * src/backends/unix-backend.ts
 *
 * Unix backend — contains the MOVED curl / jq / diff logic from executor.ts and asserter.ts.
 *
 * ⚠️  CRITICAL: This code is MOVED, not rewritten.
 *    If you change behavior here, you break backward compatibility.
 *
 * Original source files (now thin wrappers):
 *   - src/executor.ts  → executeRequest() logic
 *   - src/asserter.ts   → jq shape assertions, normalizeJson(), runDiff(), snapshot logic
 */

import { spawn } from 'node:child_process';
import { unlinkSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import type {
  ShogunRequest,
  ShogunResponse,
  EnvVars,
  TestDefinition,
  ShogunConfig,
  AssertionResults,
  ShapeAssertionResult,
  SseEvent,
} from '../types.js';
import type { BackendExecutor, DependencyCheck } from '../backend-interface.js';
import { sanitizeName } from '../loader.js';
import { parseSseResponse, isSseContentType, getAssertionBody } from '../sse.js';
import { resolveRequestBody, isFormEncodedContentType, buildFormEncodedBody, isNoneContentType } from '../body-utils.js';
import { redactCurlArgs, redactText, redactUrl } from '../redact.js';

// ===========================================================================
// AssertContext — moved from asserter.ts (local type, reused here)
// ===========================================================================

export interface AssertContext {
  test: TestDefinition;
  response: ShogunResponse;
  config: ShogunConfig;
  cwd: string;
  collectionName?: string;
  /** When true: write snapshot instead of diffing */
  snapshotMode?: boolean;
}

// ===========================================================================
// Transport failure errors
// ===========================================================================

/**
 * A spawned command exited with a nonzero status (or was killed by a signal).
 * Carries the raw exit code, signal, and (unsanitized) stderr.
 */
class CommandExitError extends Error {
  constructor(
    readonly cmd: string,
    readonly exitCode: number | null,
    readonly signal: NodeJS.Signals | null,
    readonly stderr: string,
    // stdout is needed by callers that recover partial results on failure:
    // for curl, response headers + the -w sentinel live on stdout, so an
    // exit-28 (max-time) kill that already received a response can still be
    // parsed (see executeRequest).
    readonly stdout: string,
  ) {
    const reason = signal ? `killed by signal ${signal}` : `exit code ${exitCode}`;
    const detail = stderr.trim();
    super(`command '${cmd}' failed (${reason})${detail ? `: ${detail}` : ''}`);
    this.name = 'CommandExitError';
  }
}

/**
 * curl failed to complete the HTTP exchange — DNS failure, TLS error,
 * connection refused, timeout, etc. This is a *transport* failure, distinct
 * from an HTTP response (including 4xx/5xx, which are valid responses).
 *
 * `stderr` is sanitized via redact.ts before it is exposed.
 */
export class CurlTransportError extends Error {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;

  constructor(opts: { exitCode?: number | null; signal?: NodeJS.Signals | null; stderr?: string }) {
    const reason = opts.signal
      ? `terminated by signal ${opts.signal}`
      : `exit code ${opts.exitCode}`;
    const detail = redactText((opts.stderr ?? '').trim());
    super(`curl transport failure (${reason})${detail ? `: ${detail}` : ''}`);
    this.name = 'CurlTransportError';
    this.exitCode = opts.exitCode ?? null;
    this.signal = opts.signal ?? null;
    this.stderr = detail;
  }
}

// ===========================================================================
// Executor: HTTP execution via curl (MOVED FROM executor.ts)
// ===========================================================================

export interface ExecutorOptions {
  timeout?: number;
  followRedirects?: boolean;
  /**
   * When true (default), inject AUTH_TOKEN from env as `Authorization: Bearer <token>`
   * on requests that do not already have an Authorization header.
   * Pass false to disable — auth must be wired explicitly in pre-scripts.
   */
  autoInjectAuth?: boolean;
  /**
   * Default Content-Type header for requests that don't specify one.
   * Falls back to 'application/json' if not provided.
   * Sourced from config.defaults.content_type. The sentinel value "none"
   * suppresses default Content-Type injection entirely (request-level
   * `content_type: none`).
   */
  contentType?: string;}

/**
 * Execute an HTTP request via curl.
 * ORIGINAL code from executor.ts — MOVED here, not changed.
 */
export async function executeRequest(
  req: ShogunRequest,
  env: EnvVars,
  opts: ExecutorOptions = {},
): Promise<ShogunResponse> {
  const timeout = opts.timeout ?? parseInt(env.TIMEOUT ?? '10', 10);
  const tmpId = randomBytes(6).toString('hex');
  const bodyOutFile = join(tmpdir(), `shogun-body-${tmpId}.tmp`);

  // Detect multipart/form-data requests
  const effectiveContentType = opts.contentType ?? 'application/json';
  // Native multipart (curl -F): only when the request body actually uses the
  // structured form_fields/form_files shape. When curl adds -F parts it
  // auto-generates the Content-Type (with boundary), so a manually-set
  // header must be removed to avoid a boundary mismatch.
  // MANUAL multipart (body is a string / inline object, no form_* fields):
  // the user constructed the multipart payload themselves — send it verbatim
  // via --data-binary and PRESERVE their Content-Type header (with boundary).
  const nativeMultipartBody =
    req.body !== undefined && req.body !== null &&
    typeof req.body === 'object' && !Array.isArray(req.body) &&
    (('form_fields' in (req.body as object) && (req.body as { form_fields?: unknown }).form_fields) ||
     ('form_files' in (req.body as object) && (req.body as { form_files?: unknown }).form_files));

  const isMultipart = effectiveContentType === 'multipart/form-data' ||
    req.content_type === 'multipart/form-data';

  // Case-insensitive Content-Type detection (HTTP header names are case-insensitive)
  const hasContentTypeHeader = (o: Record<string, string>): boolean =>
    Object.keys(o).some((k) => k.trim().toLowerCase() === 'content-type');

  const headers: Record<string, string> = {
    'Accept': 'application/json',
    ...req.headers,
  };

  if (isMultipart && nativeMultipartBody) {
    // Native multipart: let curl generate the Content-Type + boundary from -F parts.
    // Remove any manually-set Content-Type so it doesn't conflict.
    for (const k of Object.keys(req.headers ?? {})) {
      if (k.trim().toLowerCase() === 'content-type') delete headers[k];
    }
  } else if (!hasContentTypeHeader(headers)) {
    // Only apply the default Content-Type when the request (or pre-script)
    // doesn't already define one — never clobber an explicit header.
    // The "none" sentinel (request-level content_type: none) suppresses
    // default injection entirely so the request carries NO Content-Type.
    if (!isNoneContentType(opts.contentType)) {
      headers['Content-Type'] = effectiveContentType;
    }
  }
  const suppressContentType = isNoneContentType(opts.contentType);
  // Auto-inject AUTH_TOKEN as Bearer only when:
  //   1. auto_inject_auth is not explicitly disabled (default: true)
  //   2. AUTH_TOKEN is present in env
  //   3. The request does not already have an Authorization header set.
  //      HTTP header names are case-insensitive, so any casing
  //      (Authorization, authorization, AUTHORIZATION, ...) counts as
  //      "already set" — including an explicit empty-string value, which is
  //      the documented opt-out for auto-injection.
  const autoInject = opts.autoInjectAuth !== false;
  const hasAuthorizationHeader = Object.keys(headers).some(
    (k) => k.trim().toLowerCase() === 'authorization',
  );
  if (autoInject && env.AUTH_TOKEN && !hasAuthorizationHeader) {
    const token = env.AUTH_TOKEN;
    headers['Authorization'] = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
  }

  const url = buildUrl(req);
  const curlArgs: string[] = [
    '-s',
    '-S', // with -s: still show actual error messages on stderr (needed for transport failure details)
    '--max-time', String(timeout),
    '-X', req.method,
  ];

  for (const [k, v] of Object.entries(headers)) {
    curlArgs.push('-H', `${k}: ${v}`);
  }
  // "none" sentinel: force curl to OMIT Content-Type entirely. Without this,
  // curl injects its own default (application/x-www-form-urlencoded) when
  // sending --data-binary bodies with no CT header present. A -H argument
  // with an empty value REMOVES the header — including curl's default.
  if (suppressContentType && !hasContentTypeHeader(headers)) {
    curlArgs.push('-H', 'Content-Type:');
  }

  curlArgs.push(
    '-o', bodyOutFile,
    '-D', '-',
    '-w', '\n__SHOGUN_STATUS__%{http_code}__SHOGUN_TIME__%{time_total}',
    ...(opts.followRedirects !== false ? ['-L'] : []),
  );

  // --- Body handling ---
  let bodyInFile: string | null = null;

  if (nativeMultipartBody) {
    // Native multipart: build curl -F arguments for form fields and file attachments
    const body = req.body as {
      form_fields?: Record<string, string>;
      form_files?: Record<string, { path: string; content_type?: string; filename?: string }>;
      inline?: Record<string, unknown>;
    };

    // Add text form fields (--form-string forces literal string, prevents
    // curl from interpreting values starting with @ or < as file references)
    if (body.form_fields) {
      for (const [key, value] of Object.entries(body.form_fields)) {
        curlArgs.push('--form-string', `${key}=${value}`);
      }
    }

    // Add file attachments
    if (body.form_files) {
      for (const [key, fileInfo] of Object.entries(body.form_files)) {
        if (!existsSync(fileInfo.path)) {
          throw new Error(`Multipart file attachment "${key}" not found: ${fileInfo.path}`);
        }
        let fileArg = `${key}=@${fileInfo.path}`;
        if (fileInfo.filename) {
          fileArg += `;filename=${fileInfo.filename}`;
        }
        if (fileInfo.content_type) {
          fileArg += `;type=${fileInfo.content_type}`;
        }
        curlArgs.push('-F', fileArg);
      }
    }
  } else if (req.body !== undefined && req.body !== null) {
    // Everything else — including a MANUALLY constructed multipart body
    // (string with its own boundaries) — is sent verbatim via --data-binary
    // with the user's Content-Type header preserved above. ({ inline: ... } or { file: ... }) to
    // the actual body value. Pre-script mutations may set a direct object,
    // which resolveRequestBody passes through unchanged.
    const resolvedBody = resolveRequestBody(req.body);

    // Check if this is a form-urlencoded request
    const isFormEncoded = isFormEncodedContentType(effectiveContentType);

    let bodyStr: string;
    if (isFormEncoded && typeof resolvedBody === 'object' && resolvedBody !== null && !Array.isArray(resolvedBody)) {
      // URL-encode the body, skipping null/undefined values.
      // See buildFormEncodedBody() for why nulls are omitted, not sent as "null".
      bodyStr = buildFormEncodedBody(resolvedBody as Record<string, unknown>);
    } else {
      bodyStr = typeof resolvedBody === 'string' ? resolvedBody : JSON.stringify(resolvedBody);
    }
    const byteLen = Buffer.byteLength(bodyStr, 'utf8');
    bodyInFile = join(tmpdir(), `shogun-req-${tmpId}.tmp`);
    writeFileSync(bodyInFile, bodyStr, 'utf8');
    const verified = readFileSync(bodyInFile, 'utf8');
    const verifiedBytes = Buffer.byteLength(verified, 'utf8');
    if (process.env.SHOGUN_DEBUG) {
      process.stderr.write(
        `[unix-backend] body-write: ${byteLen} bytes\n` +
        `[unix-backend] body-verify: ${verifiedBytes} bytes\n` +
        `[unix-backend] body-file: ${bodyInFile}\n`
      );
    }
    curlArgs.push('--data-binary', `@${bodyInFile}`);
  }

  // URL goes last
  curlArgs.push(url);

  if (process.env.SHOGUN_DEBUG) {
    // SECURITY: never log raw curl args — they contain Authorization headers,
    // credentials, and URLs with sensitive query params. redactCurlArgs() masks
    // them while preserving the argument shape for debugging.
    process.stderr.write(`[unix-backend] curl-args: ${JSON.stringify(redactCurlArgs(curlArgs))}\n`);
  }

  const startTime = Date.now();

  try {
    let stdout: string;
    let stderr: string;
    try {
      ({ stdout, stderr } = await spawnPromise('curl', curlArgs));
    } catch (err) {
      if (err instanceof CommandExitError) {
        // curl exit 28 (--max-time reached) with a response already received:
        // the HTTP exchange DID happen — status/headers arrived on stdout and
        // the partial body was written to the body file before curl was
        // killed. Persistent SSE streams never close on their own, so tests
        // pin status + partial body against them; capture what curl received
        // instead of discarding it. (Regression: making every nonzero exit a
        // transport failure silently dropped this captured response — the
        // pre-rework backend resolved and parsed it; see #108.)
        // A timeout with NO response (connect timeout, silent server —
        // sentinel status 000, or no sentinel at all) is still a genuine
        // transport failure and keeps rejecting below.
        const sentinel = err.stdout.match(/__SHOGUN_STATUS__(\d+)__SHOGUN_TIME__/);
        const timedOutWithResponse =
          err.exitCode === 28 && sentinel !== null && parseInt(sentinel[1], 10) > 0;
        if (!timedOutWithResponse) {
          // Transport failure: curl could not complete the HTTP exchange (DNS
          // failure, TLS error, connection refused, no-response timeout, ...).
          // HTTP 4xx/5xx responses never land here — they are valid responses
          // (curl exits 0 without -f). Surface a structured error with
          // sanitized stderr.
          throw new CurlTransportError({
            exitCode: err.exitCode,
            signal: err.signal,
            stderr: err.stderr,
          });
        }
        stdout = err.stdout;
        stderr = err.stderr;
        if (process.env.SHOGUN_DEBUG) {
          process.stderr.write(
            `[unix-backend] exit-28 capture: recovered partial response (${err.stdout.length} stdout bytes)\n`
          );
        }
        // fall through: parse and return the captured (partial) response
      } else {
        throw err; // spawn errors (ENOENT, etc.) propagate as-is
      }
    }
    const duration = Date.now() - startTime;

    const sentinelMatch = stdout.match(/__SHOGUN_STATUS__(\d+)__SHOGUN_TIME__([\d.]+)/);
    const status = sentinelMatch ? parseInt(sentinelMatch[1], 10) : 0;
    const curlMs = sentinelMatch ? Math.round(parseFloat(sentinelMatch[2]) * 1000) : duration;

    const responseHeaders = parseResponseHeaders(stdout);

    let raw = '';
    if (existsSync(bodyOutFile)) {
      raw = readFileSync(bodyOutFile, 'utf8');
    }

    let body: unknown = raw;
    let events: SseEvent[] | undefined;

    // SSE auto-parsing: when Content-Type is text/event-stream, parse the SSE
    // events so that body/events are structured data instead of raw SSE text.
    const ct = responseHeaders['content-type'] ?? '';
    if (isSseContentType(ct)) {
      const parsed = parseSseResponse(raw);
      body = parsed.body;
      events = parsed.events;
    } else {
      try {
        if (raw.trim().startsWith('{') || raw.trim().startsWith('[')) {
          body = JSON.parse(raw);
        }
      } catch { /* non-JSON */ }
    }

    if (stderr && process.env.SHOGUN_DEBUG) {
      // SECURITY: stderr can echo the request URL (with sensitive query
      // params) — sanitize before logging.
      console.error(`[unix-backend] curl stderr: ${redactText(stderr)}`);
    }

    return { status, headers: responseHeaders, body, raw, duration, curlMs, events };
  } finally {
    cleanup(bodyOutFile);
    if (bodyInFile) cleanup(bodyInFile);
  }
}

export function buildUrl(req: ShogunRequest): string {
  let url = req.url;
  const params = req.params;
  if (params && Object.keys(params).length > 0) {
    const qs = new URLSearchParams(
      Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
    ).toString();
    url += (url.includes('?') ? '&' : '?') + qs;
  }
  return url;
}

export function parseResponseHeaders(stdout: string): Record<string, string> {
  // curl -D - writes CRLF-terminated header lines (HTTP wire format), so
  // lines must split on optional-\r endings. split('\n') left a trailing \r
  // on each header line, and `.` in a JS regex never matches \r — the regex
  // below could never match, so every real curl response parsed to {}
  // (#109; the SSE auto-parse path in executeRequest was dead-on-arrival
  // because of it). Note this fix activates that path: for text/event-stream
  // responses, ctx.response.body becomes parsed structured data (raw text
  // stays on ctx.response.raw) and ctx.response.events is populated.
  const headers: Record<string, string> = {};
  const lines = stdout.split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^([A-Za-z0-9\-]+):\s*(.+)$/);
    if (m) headers[m[1].toLowerCase()] = m[2].trim();
  }
  return headers;
}

function spawnPromise(cmd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args);
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    proc.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    proc.on('error', reject);
    proc.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      // A nonzero exit code (or termination signal) means the command failed.
      // Previously this resolved regardless of exit status, which made curl
      // transport failures (DNS errors, TLS failures, timeouts) look like
      // normal empty responses. Callers now get a structured rejection.
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new CommandExitError(cmd, code, signal, stderr, stdout));
      }
    });
  });
}

function cleanup(path: string): void {
  try { if (existsSync(path)) unlinkSync(path); } catch { /* ignore */ }
}

// ===========================================================================
// Asserter: jq shape assertions (MOVED FROM asserter.ts)
// ===========================================================================

export async function runShapeAssertions(
  rawBody: string,
  expressions: string[],
): Promise<ShapeAssertionResult[]> {
  const results: ShapeAssertionResult[] = [];
  for (const expr of expressions) {
    const result = await runJqExpression(rawBody, expr);
    results.push(result);
  }
  return results;
}

async function runJqExpression(jsonInput: string, expr: string): Promise<ShapeAssertionResult> {
  return new Promise((resolve) => {
    const proc = spawn('jq', ['-e', expr], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    proc.stdin.write(jsonInput);
    proc.stdin.end();
    proc.on('close', (code) => {
      if (code === 0) {
        resolve({ expr, passed: true });
      } else {
        resolve({
          expr,
          passed: false,
          error: stderr.trim() || `jq expression evaluated to false/null: ${expr}`,
        });
      }
    });
    proc.on('error', (err) => {
      resolve({ expr, passed: false, error: `jq error: ${err.message}` });
    });
  });
}

// ===========================================================================
// Asserter: JSON normalization via jq (MOVED FROM asserter.ts)
// ===========================================================================

export async function normalizeJson(raw: string, ignoreFields: string[]): Promise<string> {
  if (!raw.trim()) return '';

  let jqExpr = '.';
  for (const field of ignoreFields) {
    const jqPath = globToJqDel(field);
    jqExpr = `(${jqExpr}) | ${jqPath}`;
  }
  jqExpr = `(${jqExpr}) | . as $x | $x`;

  const sortedExpr = jqExpr.replace(/^\((.+)\) \| \. as \$x \| \$x$/, '$1');

  return new Promise((resolve) => {
    const proc = spawn('jq', ['-S', sortedExpr], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    proc.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    proc.stdin.write(raw);
    proc.stdin.end();
    proc.on('close', (code) => {
      if (code === 0) resolve(stdout.trim());
      else {
        if (process.env.SHOGUN_DEBUG) console.error(`[unix-backend] jq normalize failed: ${stderr}`);
        resolve(raw.trim());
      }
    });
    proc.on('error', () => resolve(raw.trim()));
  });
}

export function globToJqDel(field: string): string {
  if (field.startsWith('**.')) {
    const key = field.slice(3);
    return `del(.. | objects | .${key}?)`;
  }
  if (field.startsWith('.')) return `del(${field})`;
  return `del(.${field})`;
}

// ===========================================================================
// Asserter: Diff (MOVED FROM asserter.ts)
// ===========================================================================

export async function runDiff(expected: string, actual: string): Promise<string> {
  return formatSimpleDiff(expected, actual);
}

export function formatSimpleDiff(expected: string, actual: string): string {
  const expLines = expected.split('\n');
  const actLines = actual.split('\n');
  const maxLen = Math.max(expLines.length, actLines.length);
  const diffLines: string[] = ['--- expected', '+++ actual'];
  let hasDiff = false;
  for (let i = 0; i < maxLen; i++) {
    const e = expLines[i];
    const a = actLines[i];
    if (e !== a) {
      hasDiff = true;
      if (e !== undefined) diffLines.push(`- ${e}`);
      if (a !== undefined) diffLines.push(`+ ${a}`);
    } else {
      diffLines.push(`  ${e}`);
    }
  }
  return hasDiff ? diffLines.join('\n') : '';
}

// ===========================================================================
// Asserter: Snapshot assertion (MOVED FROM asserter.ts)
// ===========================================================================

export interface SnapshotResult {
  passed: boolean;
  diff?: string;
  needsBaseline?: boolean;
}

export async function runSnapshotAssertion(ctx: AssertContext): Promise<SnapshotResult> {
  const expectedPath = getExpectedPath(ctx);

  if (ctx.snapshotMode) {
    await writeSnapshot(getAssertionBody(ctx.response), ctx.test, ctx.config, expectedPath);
    return { passed: true };
  }

  if (!existsSync(expectedPath)) {
    return { passed: false, needsBaseline: true };
  }

  const ignoreFields = [
    ...(ctx.config.ignore_fields_global ?? []),
    ...(ctx.test.response?.ignore_fields ?? []),
  ];

  const normalizedActual = await normalizeJson(getAssertionBody(ctx.response), ignoreFields);
  const expectedRaw = readFileSync(expectedPath, 'utf8');
  const normalizedExpected = await normalizeJson(expectedRaw, ignoreFields);

  if (normalizedActual === normalizedExpected) {
    return { passed: true };
  }

  const diff = await runDiff(normalizedExpected, normalizedActual);
  return { passed: false, diff };
}

export async function writeSnapshot(
  raw: string,
  test: TestDefinition,
  config: ShogunConfig,
  expectedPath?: string,
): Promise<void> {
  const path = expectedPath ?? getExpectedPathFromTest(test, config);
  const ignoreFields = [
    ...(config.ignore_fields_global ?? []),
    ...(test.response?.ignore_fields ?? []),
  ];
  const normalized = await normalizeJson(raw, ignoreFields);

  if (!normalized.trim()) {
    if (process.env.SHOGUN_DEBUG) {
      console.warn(`[unix-backend] writeSnapshot suppressed — normalized content is empty`);
    }
    return;
  }

  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, normalized + '\n', 'utf8');
}

function getExpectedPath(ctx: AssertContext): string {
  return getExpectedPathFromTest(ctx.test, ctx.config, ctx.cwd, ctx.collectionName);
}

export function getExpectedPathFromTest(
  test: TestDefinition,
  config: ShogunConfig,
  cwd = process.cwd(),
  collectionName?: string,
): string {
  const expectedDir = join(cwd, config.paths?.expected ?? 'expected');
  const collection = collectionName ?? test.collection ?? 'default';
  const safeName = sanitizeName(test.request?.method ?? 'GET', test.request?.path ?? '/');
  return join(expectedDir, collection, `${safeName}.json`);
}

// ===========================================================================
// Dependency checks (MOVED FROM executor.ts checkDependencies)
// ===========================================================================

export class UnixBackend implements BackendExecutor {
  readonly name = 'unix' as const;
  executeRequest = executeRequest;
  runJsonQuery = runJqExpression as any;
  runShapeAssertions = runShapeAssertions;
  normalizeJson = normalizeJson;
  runDiff = runDiff;
  checkDependencies = checkDependencies;
  runSnapshotAssertion = runSnapshotAssertion;
}

export async function checkDependencies(): Promise<DependencyCheck[]> {
  const results: DependencyCheck[] = [];
  for (const tool of ['curl', 'jq', 'diff'] as const) {
    try {
      await spawnPromise('which', [tool]);
      results.push({ name: tool, found: true, optional: tool === 'diff' });
    } catch {
      results.push({ name: tool, found: false, optional: tool === 'diff' });
    }
  }
  return results;
}
