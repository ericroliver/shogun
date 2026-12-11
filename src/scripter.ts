/**
 * src/scripter.ts
 * Executes inline TypeScript pre/post scripts from test definitions.
 *
 * Two execution paths:
 *
 * 1. Bun (compiled binary): In-memory transpile via Bun.Transpiler, then
 *    execute with `new AsyncFunction()`. No temp files, no import() — this
 *    avoids the Bun virtual-filesystem issue where compiled binaries cannot
 *    resolve temp .mts file paths from their virtual FS (B/~BUN/root/...).
 *
 * 2. Node (dev mode with tsx): Temp .mts file + dynamic import(). The tsx
 *    loader registered as ESM loader handles TypeScript transparently.
 *
 * Detection: `typeof Bun !== 'undefined'` is true only inside the Bun
 * runtime (compiled binary or `bun run`). In Node with tsx, Bun is absent.
 */

import { writeFileSync, unlinkSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type {
  ShogunRequest,
  ShogunResponse,
  EnvVars,
  SqlScriptContext,
} from './types.js';

export interface ScriptRunResult {
  passed: boolean;
  error?: string;
  logs: string[];
  /** Mutations applied to the request (from pre-script) */
  requestMutations?: Partial<ShogunRequest>;
  /** Mutations applied to shared vars (from any script) */
  varMutations?: Record<string, unknown>;
  /**
   * HTTP calls made from this script via ctx.http.* — with the body exactly
   * as the script passed it (pre-serialisation). Runtime request-body field
   * tracking (#148): the runner extracts field NAMES from these; raw body
   * values stay in memory and are never persisted to run artifacts.
   */
  httpCalls?: Array<{ method: string; path: string; body: unknown }>;
}

export type SharedVars = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Bun runtime detection
// ---------------------------------------------------------------------------

/** True when running inside the Bun runtime (compiled binary or `bun run`). */
const isBunRuntime = typeof (globalThis as any).Bun !== 'undefined';

/** AsyncFunction constructor — used to execute transpiled JS without temp files. */
const AsyncFunctionCtor = Object.getPrototypeOf(async function () {}).constructor;

interface BunTranspiler {
  transformSync(code: string): string;
}

/** Lazily-initialised Bun.Transpiler singleton (null when not in Bun runtime). */
let _bunTranspiler: BunTranspiler | null | undefined;

function getBunTranspiler(): BunTranspiler | null | undefined {
  if (_bunTranspiler !== undefined) return _bunTranspiler;
  if (!isBunRuntime) {
    _bunTranspiler = null;
    return null;
  }
  try {
    const Bun = (globalThis as any).Bun;
    _bunTranspiler = new Bun.Transpiler({ loader: 'ts' });
  } catch {
    _bunTranspiler = null;
  }
  return _bunTranspiler;
}

// ---------------------------------------------------------------------------
// Lint-only transpile-for-analysis (#162) — mirrors runScriptBun, NO execution
// ---------------------------------------------------------------------------

/** The Bun.Transpiler subset that transpileWrappedSource() needs. Exposed as
 *  an interface so unit tests can drive the pathway with an injected
 *  transpiler (tests run under Node where Bun is absent — #162 kickback:
 *  tests must exercise the same code the compiled binary executes). */
export interface InlineScriptTranspiler {
  transformSync(code: string): string;
}

/** Result of transpiling an inline script for static analysis.
 *
 *  - `ok: true`  → `js` is the user's script transpiled to JavaScript,
 *    UNWRAPPED back to script-relative depth 0 (types stripped by the same
 *    transpiler the runtime uses).
 *  - `ok: false` → the script will FAIL TO TRANSPILE AT RUNTIME with this
 *    exact message (mirrors runScriptBun's loud failure). Lint reports it
 *    as a finding — the pre-#162-fix behavior silently fell back to raw
 *    TypeScript text, blessing scripts the runtime rejects. */
export type InlineScriptTranspileResult =
  | { ok: true; js: string }
  | { ok: false; error: string };

/** Matches the async-IIFE opener of wrapUserSourceForTranspilation() in
 *  transpiler output. Bun emits `await (async () => {`; typescript's
 *  transpileModule collapses the space: `await(async () => {`. */
const WRAPPER_OPEN_RE = /^await\s*\(async\s*\(\)\s*=>\s*\{\r?\n/;
/** Matches the wrapper's closer (last statement of the transpiled output). */
const WRAPPER_CLOSE_RE = /\r?\n\}\)\(\);\s*$/;

/** Removes the smallest common leading indent from every line (transpiler
 *  output re-indents the user's code inside the IIFE: Bun +2, typescript +4;
 *  scanners want script-relative depth/columns back). */
function dedentScript(text: string): string {
  const lines = text.split('\n');
  let min = Infinity;
  for (const line of lines) {
    if (!line.trim()) continue;
    const indent = /^[ \t]+/.exec(line);
    min = Math.min(min, indent ? indent[0].length : 0);
  }
  if (!Number.isFinite(min) || min === 0) return text;
  return lines
    .map(line => (line.length >= min ? line.slice(min) : line))
    .join('\n');
}

/**
 * Strips the async-IIFE wrapper from transpiler output, restoring the user's
 * code at script-relative depth 0. Defensive passthrough on unexpected
 * shapes (types are already stripped — analysis proceeds best-effort).
 */
export function unwrapTranspiledWrapper(output: string): string {
  const open = WRAPPER_OPEN_RE.exec(output);
  if (!open) return output;
  let body = output.slice(open[0].length);
  const close = WRAPPER_CLOSE_RE.exec(body);
  if (!close) return output;
  body = body.slice(0, close.index);
  return dedentScript(body);
}

/**
 * Transpiles an inline script for STATIC ANALYSIS ONLY (lint). Nothing is
 * executed. Pure seam over an injected transpiler — the same function the
 * runtime runs (runScriptBun step 1) fed the same input:
 * wrapUserSourceForTranspilation() pre-wraps the source, so the transpiler's
 * verdict here is EXACTLY the runtime's verdict:
 *
 *   - transformSync succeeds → the script transpiles at runtime; `js` holds
 *     the user's JS (unwrapped) for lint Phase 4/5 analysis.
 *   - transformSync throws   → the RUNTIME FAILS THE TEST with
 *     `Failed to transpile script: <msg>`; returned verbatim as
 *     `{ ok: false }` so lint can mirror it as a finding.
 *
 * The pre-wrap is load-bearing: it makes top-level `return`/`await` legal
 * (the documented early-exit patterns in post-scripts), so those scripts
 * transpile cleanly here exactly as they do at runtime — they must NOT
 * produce findings. What remains as throw cases are scripts the runtime
 * genuinely rejects: redeclarations (enum↔const collisions), imports inside
 * the IIFE body, and true syntax errors.
 */
export function transpileWrappedSource(
  source: string,
  transpiler: InlineScriptTranspiler,
): InlineScriptTranspileResult {
  const wrapped = wrapUserSourceForTranspilation(source);
  let output: string;
  try {
    output = transpiler.transformSync(wrapped);
  } catch (err: any) {
    return {
      ok: false,
      error: `Failed to transpile script: ${err?.message || String(err)}`,
    };
  }
  return { ok: true, js: unwrapTranspiledWrapper(output) };
}

/**
 * Transpile an inline script (TypeScript) to the JavaScript the runtime
 * would execute — for STATIC ANALYSIS ONLY (lint). Nothing is executed.
 *
 * Pathway mirrors the runtime in priority order:
 *   1. Bun.Transpiler (compiled binary / Bun runtime) — the same singleton
 *      runScriptBun uses, fed the same pre-wrapped source
 *   2. typescript transpileModule (Node dev/test environments) — imported
 *      through a runtime-resolved specifier so bundlers don't statically
 *      fold typescript into compiled binaries (Bun path already covers them)
 *   3. Raw passthrough when neither is available (plain-JS scripts —
 *      nothing to strip)
 *
 * Never returns raw TypeScript as a silent fallback on transpiler failure:
 * a script the transpiler rejects would fail loudly at runtime, so lint
 * gets `{ ok: false }` and reports it instead (#162).
 *
 * Line numbers in the output are script-relative and may shift slightly
 * from the raw source when type-only lines are erased — callers report
 * findings against the transpiled source.
 */
export async function transpileInlineScript(
  source: string,
): Promise<InlineScriptTranspileResult> {
  const bunTranspiler = getBunTranspiler();
  if (bunTranspiler) {
    return transpileWrappedSource(source, bunTranspiler);
  }
  try {
    // Non-literal specifier: keeps typescript out of compiled bundles.
    const spec = 'type' + 'script';
    const ts = (await import(spec)) as typeof import('typescript');
    const strip: InlineScriptTranspiler = {
      transformSync: (code: string) =>
        ts.transpileModule(code, {
          compilerOptions: { target: ts.ScriptTarget.ES2020 },
        }).outputText,
    };
    return transpileWrappedSource(source, strip);
  } catch {
    // typescript not available and no Bun runtime — passthrough
    // (plain JS needs no strip).
    return { ok: true, js: source };
  }
}

// ---------------------------------------------------------------------------
// Context serialization
// ---------------------------------------------------------------------------

export interface ScriptContext {
  env: EnvVars;
  vars: SharedVars;
  request: ShogunRequest;
  response?: ShogunResponse;
  scriptsDir: string;
  /**
   * Default Content-Type header for http calls made from pre/post scripts.
   * Falls back to 'application/json' if not provided.
   * Sourced from config.defaults.content_type.
   * To send NO Content-Type on a ctx.http call, pass
   * `{ headers: { 'Content-Type': 'none' } }` in the opts — the sentinel
   * value is stripped before the request goes out.
   */
  defaultContentType?: string;
  /** SQL test context — only populated for type: sql tests */
  sqlContext?: SqlScriptContext;
}

/** Plain-data representation of the context, safe for JSON serialization. */
export interface SerializedContext {
  env: EnvVars;
  vars: SharedVars;
  request: ShogunRequest;
  response: ShogunResponse | null;
  defaultContentType?: string;
  sqlContext?: SqlScriptContext;
}

/**
 * Serializes the runtime context into a plain-data object suitable for
 * JSON.stringify injection into the script wrapper.
 */
export function serializeContext(ctx: ScriptContext): SerializedContext {
  return {
    env: ctx.env,
    vars: ctx.vars,
    request: ctx.request,
    response: ctx.response ?? null,
    defaultContentType: ctx.defaultContentType,
    sqlContext: ctx.sqlContext,
  };
}

// ---------------------------------------------------------------------------
// Shared script loading
// ---------------------------------------------------------------------------

/**
 * Scans the scripts/ directory for `.ts` files and returns a map of
 * script-name → absolute file path. Returns empty object if the directory
 * does not exist.
 */
export function loadSharedScriptPaths(scriptsDir: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!existsSync(scriptsDir)) return result;

  const files = readdirSync(scriptsDir).filter(f => f.endsWith('.ts'));
  for (const file of files) {
    const name = file.replace('.ts', '');
    result[name] = join(scriptsDir, file);
  }
  return result;
}

// ---------------------------------------------------------------------------
// User source pre-wrapping (pure function — unit-testable)
// ---------------------------------------------------------------------------

/**
 * Pre-wraps user TypeScript source in an async IIFE before Bun transpilation.
 *
 * When Bun.Transpiler encounters top-level `await`, it treats the snippet as
 * an ECMAScript module, in which top-level `return` is illegal. Many test
 * authors use `return;` as an early-exit in post-scripts. Wrapping in an
 * async IIFE makes both `return` and `await` legal and prevents ESM
 * module detection at the snippet level.
 *
 * @param source - The user's inline TypeScript
 * @returns The wrapped source, ready for Bun.Transpiler.transformSync()
 */
export function wrapUserSourceForTranspilation(source: string): string {
  return `await (async () => {\n${source}\n})();`;
}

// ---------------------------------------------------------------------------
// Wrapper builder (pure function — unit-testable)
// ---------------------------------------------------------------------------

export type WrapperMode = 'return' | 'export';

/**
 * Builds the TypeScript wrapper source that:
 *  1. Injects context (env, vars, request, response) as serialised JSON
 *  2. Provides the `ctx` API (assert, log, http, scripts)
 *  3. Executes the user's inline script inside a try/catch
 *  4. Returns or exports the result object
 *
 * @param source        - The user's inline TypeScript (pre/post/setup script)
 * @param ctxData       - Serialized context data to inject
 * @param sharedScripts - Map of script-name → absolute path for shared scripts
 * @param mode          - 'return' for Bun (AsyncFunction), 'export' for Node (import)
 */
export function buildScriptWrapper(
  source: string,
  ctxData: SerializedContext,
  sharedScripts: Record<string, string>,
  mode: WrapperMode,
): string {
  const ctxJson = JSON.stringify(ctxData);

  // Shared script declarations differ by mode:
  // - 'return' (Bun): dynamic import() of real file paths (Bun resolves these)
  // - 'export' (Node): static import * as (tsx loader resolves these)
  const sharedScriptDecls = Object.entries(sharedScripts)
    .map(([name, path]) => {
      if (mode === 'return') {
        // Use file:// URL so Bun's import() resolves the real file on disk
        const url = pathToFileURL(path).href;
        return `const _script_${name} = await import(${JSON.stringify(url)});`;
      }
      return `import * as _script_${name} from ${JSON.stringify(path)};`;
    })
    .join('\n');

  const scriptNames = Object.keys(sharedScripts)
    .map(name => `${name}: _script_${name}`)
    .join(', ');

  // Result handling differs by mode:
  // - 'return': return statement (works inside AsyncFunction)
  // - 'export': export const (works as ESM module for import())
  const tail = mode === 'return'
    ? `return {\n    passed: __errorMessage === null,\n    error: __errorMessage ?? undefined,\n    request: ctx.request,\n    vars: ctx.vars,\n    logs: __logs,\n    httpCalls: __httpCalls,\n  };`
    : `export const __result = {\n    passed: __errorMessage === null,\n    error: __errorMessage ?? undefined,\n    request: ctx.request,\n    vars: ctx.vars,\n    logs: __logs,\n    httpCalls: __httpCalls,\n  };`;

  return `
${sharedScriptDecls}

// ---- shogun script runtime ----

const __ctxData = ${ctxJson};

const __logs: string[] = [];

// Runtime request-body field tracking (#148): every ctx.http.* call is
// recorded (method, path, body-as-passed) and returned to the host. The
// host extracts field names only — raw bodies never leave script memory.
const __httpCalls: Array<{ method: string; path: string; body: unknown }> = [];

const ctx = {
  env: __ctxData.env as Record<string, string>,
  vars: __ctxData.vars as Record<string, unknown>,
  request: __ctxData.request as Record<string, unknown>,
  response: __ctxData.response as Record<string, unknown> | null,
  sql: __ctxData.sqlContext as Record<string, unknown> | undefined,
  scripts: { ${scriptNames} },

  assert(condition: boolean, message: string): void {
    if (!condition) {
      const err = new Error(message);
      err.name = 'ShogunAssertionError';
      throw err;
    }
  },

  log(message: string): void {
    __logs.push(String(message));
    if (process.env.SHOGUN_DEBUG) { process.stderr.write('[script] ' + String(message) + '\\n'); }
  },

  http: {
    async get(path: string, opts?: Record<string, unknown>) {
      return __httpCall('GET', path, undefined, opts);
    },
    async post(path: string, body: unknown, opts?: Record<string, unknown>) {
      return __httpCall('POST', path, body, opts);
    },
    async put(path: string, body: unknown, opts?: Record<string, unknown>) {
      return __httpCall('PUT', path, body, opts);
    },
    async patch(path: string, body: unknown, opts?: Record<string, unknown>) {
      return __httpCall('PATCH', path, body, opts);
    },
    async delete(path: string, opts?: Record<string, unknown>) {
      return __httpCall('DELETE', path, undefined, opts);
    },
  },
};

async function __httpCall(method: string, path: string, body?: unknown, _opts?: Record<string, unknown>) {
  __httpCalls.push({ method, path, body });
  const baseUrl = ctx.env.BASE_URL ?? '';
  const url = path.startsWith('http') ? path : baseUrl + path;
  const headers: Record<string, string> = {
    'Content-Type': ctx.defaultContentType ?? 'application/json',
    Accept: 'application/json',
  };
  if (ctx.env.AUTH_TOKEN) {
    const t = ctx.env.AUTH_TOKEN;
    headers['Authorization'] = t.startsWith('Bearer ') ? t : 'Bearer ' + t;
  }
  // Merge caller-supplied headers (e.g. X-Enigma-Workspace) — these take precedence
  if (_opts?.headers && typeof _opts.headers === 'object') {
    for (const [k, v] of Object.entries(_opts.headers as Record<string, string>)) {
      if (v !== undefined && v !== null) headers[k] = String(v);
    }
  }
  // "none" sentinel in opts.headers: caller explicitly requests NO
  // Content-Type header (e.g. to pin absent-CT server behavior).
  // Strip it after the merge so the request carries no Content-Type at all.
  let __ctSuppressed = false;
  for (const k of Object.keys(headers)) {
    if (k.trim().toLowerCase() === 'content-type' && String(headers[k]).trim().toLowerCase() === 'none') {
      delete headers[k];
      __ctSuppressed = true;
    }
  }
  // Always log the outgoing request so failures show full context
  ctx.log(\`\${method} \${url}\`);

  // Detect multipart body (form_fields / form_files)
  const bodyObj = body as { form_fields?: Record<string, string>; form_files?: Record<string, { path: string; content_type?: string; filename?: string }> } | undefined;
  const isMultipart = bodyObj && typeof bodyObj === 'object' &&
    (bodyObj.form_fields !== undefined || bodyObj.form_files !== undefined);

  if (isMultipart) {
    // Remove Content-Type so fetch sets the boundary automatically
    delete headers['Content-Type'];
    delete headers['content-type'];

    const formData = new FormData();
    if (bodyObj!.form_fields) {
      for (const [k, v] of Object.entries(bodyObj!.form_fields)) {
        formData.append(k, v);
      }
    }
    if (bodyObj!.form_files) {
      const { readFileSync, existsSync } = await import('node:fs');
      const { basename } = await import('node:path');
      for (const [k, fileInfo] of Object.entries(bodyObj!.form_files)) {
        if (!existsSync(fileInfo.path)) {
          throw new Error('Multipart file attachment "' + k + '" not found: ' + fileInfo.path);
        }
        const fileBuffer = readFileSync(fileInfo.path);
        const blob = new Blob([fileBuffer], { type: fileInfo.content_type ?? 'application/octet-stream' });
        formData.append(k, blob, fileInfo.filename ?? basename(fileInfo.path));
      }
    }
    const partCount = Array.from(formData.keys()).length;
    ctx.log(\`  request body: multipart/form-data (\${partCount} parts)\`);

    const res = await fetch(url, { method, headers, body: formData });
    return __processFetchResponse(res, ctx);
  }

  if (body !== undefined) {
    ctx.log(\`  request body: \${JSON.stringify(body)}\`);
  }
  const safeHeaders = { ...headers };
  if (safeHeaders['Authorization']) {
    safeHeaders['Authorization'] = safeHeaders['Authorization'].replace(/(Bearer\\s+)(.{4}).*/, '$1$2...');
  }
  ctx.log(\`  request headers: \${JSON.stringify(safeHeaders)}\`);

  // Form-encoded: URL-encode the body instead of JSON.stringify.
  // Skip null/undefined fields — form-encoded can't represent true null.
  const _ct = headers['Content-Type'] ?? headers['content-type'] ?? '';
  const _isFormEnc = _ct.toLowerCase().includes('application/x-www-form-urlencoded');
  const _bodyToSend = (_isFormEnc && body !== undefined && body !== null && typeof body === 'object' && !Array.isArray(body))
    ? Object.entries(body as Record<string, unknown>)
        .filter(([, v]) => v !== null && v !== undefined)
        .map(([k, v]) => \`\${encodeURIComponent(k)}=\${encodeURIComponent(String(v))}\`)
        .join('&')
    : (body !== undefined ? JSON.stringify(body) : undefined);

  const res = await fetch(url, {
    method,
    headers,
    // fetch() auto-injects "text/plain;charset=UTF-8" for string bodies —
    // wrap in an empty-type Blob so the absent-CT sentinel stays absent.
    body: __ctSuppressed && typeof _bodyToSend === 'string' ? new Blob([_bodyToSend]) : _bodyToSend,
  });
  return __processFetchResponse(res, ctx);
}

async function __processFetchResponse(res: Response, ctx: any) {
  const text = await res.text();
  let parsed: unknown = text;
  let events: { event: string; data: unknown }[] | undefined;
  const respHeaders = Object.fromEntries(res.headers.entries());
  const respCt = (respHeaders['content-type'] ?? respHeaders['Content-Type'] ?? '') as string;
  if (respCt.toLowerCase().includes('text/event-stream')) {
    // SSE auto-parsing
    const sseBlocks = text.split(/\\r?\\n\\r?\\n/);
    const sseEvents: { event: string; data: unknown }[] = [];
    for (const block of sseBlocks) {
      if (!block.trim()) continue;
      let evt = 'message';
      const dataLines: string[] = [];
      for (const line of block.split(/\\r?\\n/)) {
        if (line.startsWith('event:')) evt = line.slice(6).trim();
        else if (line.startsWith('data:')) { const d = line.slice(5); dataLines.push(d.startsWith(' ') ? d.slice(1) : d); }
      }
      if (dataLines.length === 0) continue;
      const dataStr = dataLines.join('\\n');
      let data: unknown = dataStr;
      try { data = JSON.parse(dataStr); } catch { /* keep string */ }
      sseEvents.push({ event: evt, data });
    }
    if (sseEvents.length === 1) parsed = sseEvents[0].data;
    else if (sseEvents.length > 1) parsed = sseEvents[sseEvents.length - 1].data;
    events = sseEvents;
  } else {
    try { parsed = JSON.parse(text); } catch { /* keep string */ }
  }

  // Log status; for non-2xx also dump the response body so failures are self-diagnosable
  ctx.log(\`  <- \${res.status}\`);
  if (res.status < 200 || res.status >= 300) {
    const snippet = text.length > 500 ? text.slice(0, 500) + '...' : text;
    ctx.log(\`  response body: \${snippet}\`);
  }

  return { status: res.status, body: parsed, raw: text, headers: respHeaders, duration: 0, events };
}

// ---- user script ----

let __errorMessage: string | null = null;

try {
  await (async () => {
    ${source}
  })();
} catch (e: any) {
  if (e?.name === 'ShogunAssertionError') {
    __errorMessage = e.message;
  } else {
    __errorMessage = e?.message || String(e);
  }
}

// ---- result ----
${tail}
`;
}

// ---------------------------------------------------------------------------
// Plain-JS wrapper builder (for Bun AsyncFunction execution)
// ---------------------------------------------------------------------------

/**
 * Builds a PLAIN JAVASCRIPT wrapper (no TypeScript annotations) that:
 *  1. Injects context (env, vars, request, response) as serialised JSON
 *  2. Provides the `ctx` API (assert, log, http, scripts)
 *  3. Executes the already-transpiled user script inside a try/catch
 *  4. Returns the result object
 *
 * This is used ONLY by the Bun execution path. Because it contains zero
 * TypeScript syntax, Bun.Transpiler never touches it — we feed it directly
 * to `new AsyncFunction()` where top-level `return` is perfectly legal.
 *
 * @param userJsSource   - The user's script, ALREADY transpiled to JS by Bun.Transpiler
 * @param ctxData        - Serialized context data to inject
 * @param sharedScripts  - Map of script-name → absolute path for shared scripts
 */
export function buildPlainJsWrapper(
  userJsSource: string,
  ctxData: SerializedContext,
  sharedScripts: Record<string, string>,
): string {
  const ctxJson = JSON.stringify(ctxData);

  const sharedScriptDecls = Object.entries(sharedScripts)
    .map(([name, path]) => {
      const url = pathToFileURL(path).href;
      return `const _script_${name} = await import(${JSON.stringify(url)});`;
    })
    .join('\n');

  const scriptNames = Object.keys(sharedScripts)
    .map(name => `${name}: _script_${name}`)
    .join(', ');

  return `
${sharedScriptDecls}

var __ctxData = ${ctxJson};
var __logs = [];

// Runtime request-body field tracking (#148): every ctx.http.* call is
// recorded (method, path, body-as-passed) and returned to the host. The
// host extracts field names only — raw bodies never leave script memory.
var __httpCalls = [];

var ctx = {
  env: __ctxData.env,
  vars: __ctxData.vars,
  request: __ctxData.request,
  response: __ctxData.response,
  sql: __ctxData.sqlContext,
  scripts: { ${scriptNames} },

  assert: function(condition, message) {
    if (!condition) {
      var err = new Error(message);
      err.name = 'ShogunAssertionError';
      throw err;
    }
  },

  log: function(message) {
    __logs.push(String(message));
    if (process.env.SHOGUN_DEBUG) { process.stderr.write('[script] ' + String(message) + '\\n'); }
  },

  http: {
    get: function(path, opts) { return __httpCall('GET', path, undefined, opts); },
    post: function(path, body, opts) { return __httpCall('POST', path, body, opts); },
    put: function(path, body, opts) { return __httpCall('PUT', path, body, opts); },
    patch: function(path, body, opts) { return __httpCall('PATCH', path, body, opts); },
    delete: function(path, opts) { return __httpCall('DELETE', path, undefined, opts); },
  },
};

async function __httpCall(method, path, body, _opts) {
  __httpCalls.push({ method: method, path: path, body: body });
  var baseUrl = (ctx.env && ctx.env.BASE_URL) ? ctx.env.BASE_URL : '';
  var url = path.startsWith('http') ? path : baseUrl + path;
  var headers = {
    'Content-Type': (ctx.defaultContentType || 'application/json'),
    'Accept': 'application/json',
  };
  if (ctx.env && ctx.env.AUTH_TOKEN) {
    var t = ctx.env.AUTH_TOKEN;
    headers['Authorization'] = t.startsWith('Bearer ') ? t : 'Bearer ' + t;
  }
  if (_opts && _opts.headers && typeof _opts.headers === 'object') {
    for (var k in _opts.headers) {
      if (_opts.headers[k] !== undefined && _opts.headers[k] !== null) {
        headers[k] = String(_opts.headers[k]);
      }
    }
  }
  // "none" sentinel in opts.headers: caller explicitly requests NO
  // Content-Type header (e.g. to pin absent-CT server behavior).
  // Strip it after the merge so the request carries no Content-Type at all.
  var _ctKeys = Object.keys(headers);
  var _ctSuppressed = false;
  for (var _ci = 0; _ci < _ctKeys.length; _ci++) {
    var _ck = _ctKeys[_ci];
    if (_ck.trim().toLowerCase() === 'content-type' && String(headers[_ck]).trim().toLowerCase() === 'none') {
      delete headers[_ck];
      _ctSuppressed = true;
    }
  }

  ctx.log(method + ' ' + url);

  // Detect multipart body (form_fields / form_files)
  var bodyObj = (body && typeof body === 'object') ? body : null;
  var isMultipart = bodyObj && (bodyObj.form_fields !== undefined || bodyObj.form_files !== undefined);

  if (isMultipart) {
    delete headers['Content-Type'];
    delete headers['content-type'];

    var formData = new FormData();
    if (bodyObj.form_fields) {
      for (var fk in bodyObj.form_fields) {
        formData.append(fk, bodyObj.form_fields[fk]);
      }
    }
    if (bodyObj.form_files) {
      var fs2 = await import('node:fs');
      var pathMod = await import('node:path');
      for (var ffk in bodyObj.form_files) {
        var fileInfo = bodyObj.form_files[ffk];
        if (!fs2.existsSync(fileInfo.path)) {
          throw new Error('Multipart file attachment "' + ffk + '" not found: ' + fileInfo.path);
        }
        var fileBuffer = fs2.readFileSync(fileInfo.path);
        var blob = new Blob([fileBuffer], { type: fileInfo.content_type || 'application/octet-stream' });
        var fname = fileInfo.filename || pathMod.basename(fileInfo.path);
        formData.append(ffk, blob, fname);
      }
    }
    var partCount = Array.from(formData.keys()).length;
    ctx.log('  request body: multipart/form-data (' + partCount + ' parts)');

    var res = await fetch(url, { method: method, headers: headers, body: formData });
    return __processResponse(res, ctx);
  }

  if (body !== undefined) {
    ctx.log('  request body: ' + JSON.stringify(body));
  }
  var safeHeaders = Object.assign({}, headers);
  if (safeHeaders['Authorization']) {
    safeHeaders['Authorization'] = safeHeaders['Authorization'].replace(/(Bearer\\s+)(.{4}).*/, '$1$2...');
  }
  ctx.log('  request headers: ' + JSON.stringify(safeHeaders));

  // Form-encoded: URL-encode the body instead of JSON.stringify.
  // Skip null/undefined fields — form-encoded can't represent true null.
  var _ct = (headers['Content-Type'] || headers['content-type'] || '');
  var _isFormEnc = _ct.toLowerCase().indexOf('application/x-www-form-urlencoded') !== -1;
  var _bodyToSend;
  if (_isFormEnc && body !== undefined && body !== null && typeof body === 'object' && !Array.isArray(body)) {
    var _formPairs = [];
    for (var _fk in body) {
      if (body[_fk] === null || body[_fk] === undefined) continue;
      _formPairs.push(encodeURIComponent(_fk) + '=' + encodeURIComponent(String(body[_fk])));
    }
    _bodyToSend = _formPairs.join('&');
  } else {
    _bodyToSend = body !== undefined ? JSON.stringify(body) : undefined;
  }

  var res = await fetch(url, {
    method: method,
    headers: headers,
    // fetch() auto-injects "text/plain;charset=UTF-8" for string bodies —
    // wrap in an empty-type Blob so the absent-CT sentinel stays absent.
    body: _ctSuppressed && typeof _bodyToSend === 'string' ? new Blob([_bodyToSend]) : _bodyToSend,
  });
  return __processResponse(res, ctx);
}

async function __processResponse(res, ctx) {
  var text = await res.text();
  var parsed = text;
  var events = undefined;
  var respHeaders = Object.fromEntries(res.headers.entries());
  var respCt = (respHeaders['content-type'] || respHeaders['Content-Type'] || '');
  if (respCt.toLowerCase().indexOf('text/event-stream') !== -1) {
    var sseBlocks = text.split(/\\r?\\n\\r?\\n/);
    var sseEvents = [];
    for (var bi = 0; bi < sseBlocks.length; bi++) {
      var block = sseBlocks[bi];
      if (!block.trim()) continue;
      var evt = 'message';
      var dataLines = [];
      var blockLines = block.split(/\\r?\\n/);
      for (var li = 0; li < blockLines.length; li++) {
        var line = blockLines[li];
        if (line.indexOf('event:') === 0) { evt = line.slice(6).trim(); }
        else if (line.indexOf('data:') === 0) { var d = line.slice(5); dataLines.push(d.charAt(0) === ' ' ? d.slice(1) : d); }
      }
      if (dataLines.length === 0) continue;
      var dataStr = dataLines.join('\\n');
      var dataVal = dataStr;
      try { dataVal = JSON.parse(dataStr); } catch (e2) { /* keep string */ }
      sseEvents.push({ event: evt, data: dataVal });
    }
    if (sseEvents.length === 1) { parsed = sseEvents[0].data; }
    else if (sseEvents.length > 1) { parsed = sseEvents[sseEvents.length - 1].data; }
    events = sseEvents;
  } else {
    try { parsed = JSON.parse(text); } catch (e) { /* keep string */ }
  }

  ctx.log('  <- ' + res.status);
  if (res.status < 200 || res.status >= 300) {
    var snippet = text.length > 500 ? text.slice(0, 500) + '...' : text;
    ctx.log('  response body: ' + snippet);
  }

  return {
    status: res.status,
    body: parsed,
    raw: text,
    headers: respHeaders,
    duration: 0,
    events: events,
  };
}

var __errorMessage = null;

try {
  await (async () => {
    ${userJsSource}
  })();
} catch (e) {
  if (e && e.name === 'ShogunAssertionError') {
    __errorMessage = e.message;
  } else {
    __errorMessage = (e && e.message) ? e.message : String(e);
  }
}

return {
  passed: __errorMessage === null,
  error: __errorMessage !== null ? __errorMessage : undefined,
  request: ctx.request,
  vars: ctx.vars,
  logs: __logs,
  httpCalls: __httpCalls,
};
`;
}

// ---------------------------------------------------------------------------
// Execution: Bun path (compiled binary)
// ---------------------------------------------------------------------------

/**
 * Executes the script using Bun.Transpiler + AsyncFunction.
 *
 * Two-step approach:
 * 1. Transpile ONLY the user's TypeScript snippet to JS (avoids ESM module
 *    treatment that would forbid top-level `return`).
 * 2. Wrap the transpiled JS in a plain JavaScript wrapper (no TS annotations)
 *    and execute via `new AsyncFunction()` where `return` is legal.
 *
 * This path avoids writing temp files entirely, working around the Bun
 * compiled binary's inability to resolve temp .mts file paths from its
 * virtual filesystem (B/~BUN/root/shogun-win-x64).
 */
async function runScriptBun(
  source: string,
  ctxData: SerializedContext,
  sharedScripts: Record<string, string>,
): Promise<ScriptRunResult> {
  const transpiler = getBunTranspiler();
  if (!transpiler) {
    return {
      passed: false,
      error: 'Bun.Transpiler is not available despite Bun runtime detection',
      logs: [],
    };
  }

  // Step 1: Transpile ONLY the user's TypeScript snippet to JavaScript.
  //
  // CRITICAL: Pre-wrap the source in an async IIFE before transpiling.
  // When Bun.Transpiler encounters top-level `await` in a snippet, it treats
  // it as an ECMAScript module. In ESM, top-level `return` is illegal — only
  // valid inside a function body. Many test authors use `return;` as an
  // early-exit pattern in post-scripts. Without pre-wrapping, the combination
  // of `return;` + `await` causes a transpilation error:
  //   "Top-level return cannot be used inside an ECMAScript module"
  //
  // By wrapping in `await (async () => { ...user code... })()`, we:
  //   - Make `return;` legal (inside a function body)
  //   - Keep `await` legal (inside an async function)
  //   - Preserve correct error propagation (re-thrown to the outer try/catch)
  //   - Prevent ESM module detection at the snippet level
  const wrappedSource = wrapUserSourceForTranspilation(source);

  let jsUserSource: string;
  try {
    jsUserSource = transpiler.transformSync(wrappedSource);
  } catch (err: any) {
    return {
      passed: false,
      error: `Failed to transpile script: ${err?.message || String(err)}`,
      logs: [],
    };
  }

  if (process.env.SHOGUN_DEBUG) {
    process.stderr.write(`[scripter] Bun path: transpiled user source (${source.length} → ${jsUserSource.length} chars)\n`);
  }

  // Step 2: Build a plain JS wrapper around the transpiled user source.
  // No TypeScript annotations → no ESM treatment → top-level return is legal.
  const jsWrapper = buildPlainJsWrapper(jsUserSource, ctxData, sharedScripts);

  if (process.env.SHOGUN_DEBUG) {
    process.stderr.write(`[scripter] Bun path: JS wrapper built (${jsWrapper.length} chars), executing via AsyncFunction\n`);
  }

  // Step 3: Execute via AsyncFunction (no temp files, no import()).
  let fn: (...args: any[]) => Promise<any>;
  try {
    fn = new AsyncFunctionCtor(jsWrapper) as typeof fn;
  } catch (err: any) {
    return {
      passed: false,
      error: `Failed to create async function from transpiled script: ${err?.message || String(err)}`,
      logs: [],
    };
  }

  try {
    const result = await fn();

    if (!result || typeof result !== 'object') {
      return {
        passed: false,
        error: 'Script returned an invalid result (expected object with passed/error/logs)',
        logs: [],
      };
    }

    if (process.env.SHOGUN_DEBUG) {
      process.stderr.write(`[scripter] Bun path: result passed=${result.passed}, error=${result.error ?? 'none'}, logs=${result.logs?.length ?? 0}\n`);
    }

    return {
      passed: result.passed,
      error: result.error,
      logs: result.logs ?? [],
      requestMutations: result.request,
      varMutations: result.vars,
      httpCalls: Array.isArray(result.httpCalls) ? result.httpCalls : [],
    };
  } catch (err: any) {
    if (process.env.SHOGUN_DEBUG) {
      process.stderr.write(`[scripter] Bun path: execution threw: ${err?.message || String(err)}\n`);
      process.stderr.write(`[scripter] stack: ${err?.stack ?? 'no stack'}\n`);
    }
    return {
      passed: false,
      error: `Script execution failed: ${err?.message || String(err)}`,
      logs: [],
    };
  }
}

// ---------------------------------------------------------------------------
// Execution: Node path (dev mode with tsx)
// ---------------------------------------------------------------------------

/**
 * Executes the script by writing a temp .mts file and using dynamic import().
 * Works in dev mode where tsx is registered as the ESM loader.
 */
async function runScriptNode(
  source: string,
  ctxData: SerializedContext,
  sharedScripts: Record<string, string>,
): Promise<ScriptRunResult> {
  const tmpId = randomBytes(6).toString('hex');
  const scriptFile = join(tmpdir(), `shogun-script-${tmpId}.mts`);

  const wrapper = buildScriptWrapper(source, ctxData, sharedScripts, 'export');
  writeFileSync(scriptFile, wrapper, 'utf8');

  if (process.env.SHOGUN_DEBUG) {
    process.stderr.write(`[scripter] Node path: scriptFile: ${scriptFile}\n`);
    process.stderr.write(`[scripter] Node path: wrapper length: ${wrapper.length} chars\n`);
    process.stderr.write(`[scripter] Node path: source snippet: ${source.slice(0, 120)}...\n`);
  }

  try {
    const result = await executeScriptViaImport(scriptFile);
    if (process.env.SHOGUN_DEBUG) {
      process.stderr.write(`[scripter] Node path: executeScript returned: passed=${result.passed}, error=${result.error ?? 'none'}, logs=${result.logs.length}\n`);
    }
    return result;
  } finally {
    cleanup(scriptFile);
  }
}

/**
 * Imports the temp .mts file via dynamic import().
 * The tsx loader (registered as ESM loader in dev mode) handles TypeScript.
 */
async function executeScriptViaImport(scriptFile: string): Promise<ScriptRunResult> {
  const scriptUrl = pathToFileURL(scriptFile).href;

  if (process.env.SHOGUN_DEBUG) {
    process.stderr.write(`[scripter] executeScriptViaImport: importing ${scriptUrl}\n`);
  }

  try {
    const mod = await import(scriptUrl);

    if (process.env.SHOGUN_DEBUG) {
      const exportKeys = mod ? Object.keys(mod) : [];
      process.stderr.write(`[scripter] import resolved, exports: ${JSON.stringify(exportKeys)}\n`);
      process.stderr.write(`[scripter] __result present: ${'__result' in (mod ?? {})}\n`);
    }

    const result = (mod as { __result?: any }).__result;

    if (!result) {
      if (process.env.SHOGUN_DEBUG) {
        process.stderr.write(`[scripter] __result is undefined — module loaded but export missing\n`);
      }
      return {
        passed: false,
        error: `Script module loaded but __result export was missing (possible stale module cache or import failure)`,
        logs: [],
      };
    }

    if (process.env.SHOGUN_DEBUG) {
      process.stderr.write(`[scripter] __result: passed=${result.passed}, error=${result.error ?? 'none'}, logs=${result.logs?.length ?? 0}\n`);
    }

    return {
      passed: result.passed,
      error: result.error,
      logs: result.logs ?? [],
      requestMutations: result.request,
      varMutations: result.vars,
      httpCalls: Array.isArray(result.httpCalls) ? result.httpCalls : [],
    };
  } catch (err: any) {
    if (process.env.SHOGUN_DEBUG) {
      process.stderr.write(`[scripter] import() threw: ${err?.message || String(err)}\n`);
      process.stderr.write(`[scripter] error stack: ${err?.stack ?? 'no stack'}\n`);
    }
    return {
      passed: false,
      error: `Script execution failed: ${err?.message || String(err)}`,
      logs: [],
    };
  }
}

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

function cleanup(path: string): void {
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Runs a pre or post script in-process.
 *
 * Automatically selects the appropriate execution path:
 * - Bun runtime: in-memory transpile (Bun.Transpiler) + AsyncFunction (no temp files)
 * - Node runtime: temp .mts file + import() (tsx loader handles TypeScript)
 *
 * @param scriptSource - The user's inline TypeScript source code
 * @param ctx          - Runtime context (env, vars, request, response, scriptsDir)
 */
export async function runScript(
  scriptSource: string,
  ctx: ScriptContext,
): Promise<ScriptRunResult> {
  const sharedScripts = loadSharedScriptPaths(ctx.scriptsDir);
  const ctxData = serializeContext(ctx);

  const transpiler = getBunTranspiler();
  if (transpiler) {
    if (process.env.SHOGUN_DEBUG) {
      process.stderr.write(`[scripter] Using Bun execution path (in-memory transpile + AsyncFunction)\n`);
    }
    return runScriptBun(scriptSource, ctxData, sharedScripts);
  }

  if (process.env.SHOGUN_DEBUG) {
    process.stderr.write(`[scripter] Using Node execution path (temp file + import)\n`);
  }
  return runScriptNode(scriptSource, ctxData, sharedScripts);
}
