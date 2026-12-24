/**
 * src/gates.ts — pre-flight gate evaluation
 *
 * Gates are named, ordered environment preconditions evaluated BEFORE any
 * test executes. A halting gate aborts the run (exit 2) with every
 * would-have-run test marked `blocked`. Contract: docs/design/gates-design.md.
 *
 * Key invariants:
 *  - Gate evaluation is sequential in declared order; the first `halt`
 *    failure short-circuits. Later gates are recorded as `skipped`.
 *  - `warn` gate failures do not short-circuit — the run continues, the
 *    report is marked degraded.
 *  - The ONLY producer of the `blocked` test status is this module (via the
 *    runner's blocked accounting). There is no ctx.block() — scripts can
 *    never block a run.
 *  - Probes run through the backend executor (curl on Unix,
 *    Invoke-RestMethod on Windows) with autoInjectAuth OFF — gates are
 *    explicit declarations; auth must be declared in the probe's headers.
 *  - Every evaluated gate writes an evidence log, redacted via redact.ts.
 *  - Check scripts run under a host-enforced watchdog. A trip is a NAMED
 *    gate failure — never a silent kill or a generic hang.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execSync } from 'node:child_process';

import type {
  EnvVars,
  GateOutcome,
  GateProbe,
  ShogunRequest,
} from './types.js';
import type { ScriptContext, ScriptRunResult } from './scripter.js';
import { executeRequest } from './executor.js';
import { runScript } from './scripter.js';
import { interpolateEnv } from './loader.js';
import { redactHeaderValue, redactUrl, redactText } from './redact.js';
import { safeFileName } from './logger.js';
import { c } from './reporter.js';

// ===========================================================================
// Legacy suite validation (moved from runner.ts — semantics unchanged)
// ===========================================================================

/**
 * Run the suite `validate:` shell command. Must exit 0 for the suite to
 * proceed. The command runs via the system shell with the loaded .env
 * merged into the child process environment.
 *
 * Console messaging lives in the caller (evaluateValidateGate) so json/tap
 * output stays parseable.
 */
export function runSuiteValidation(
  command: string,
  env: EnvVars,
  _suiteName: string,
): { ok: boolean; exitCode: number; stderr: string } {
  try {
    execSync(command, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
      timeout: 60_000,
    });
    return { ok: true, exitCode: 0, stderr: '' };
  } catch (err: any) {
    const stderr = err.stderr?.toString() ?? '';
    const exitCode = err.status ?? 1;
    return { ok: false, exitCode, stderr };
  }
}

// ===========================================================================
// Gate plan
// ===========================================================================

/** Name of the always-on (unless suppressed) implicit reachability gate. */
export const IMPLICIT_BASE_URL_GATE = 'base-url';

/** Default probe timeout (seconds) — curl --max-time. */
export const DEFAULT_PROBE_TIMEOUT_S = 5;

/** Default check-script watchdog timeout (seconds). */
export const DEFAULT_CHECK_TIMEOUT_S = 60;

interface PlannedGate {
  name: string;
  kind: 'implicit' | 'probe' | 'check' | 'validate';
  description?: string;
  onFail: 'halt' | 'warn';
  hint?: string;
  probe?: GateProbe;
  check?: string;
  timeoutSeconds?: number;
  command?: string;
  skipped: boolean;
}

export interface GatePhaseOptions {
  env: EnvVars;
  /** Shared run vars with suite vars already merged (gate check ctx.vars) */
  vars: Record<string, unknown>;
  baseUrl: string;
  scriptsDir: string;
  defaultContentType?: string;
  /** Directory for evidence logs (runs/{id}/gates). null disables logging. */
  gatesDir: string | null;
  /** Suppress live console output (json/tap formats — stdout stays parseable) */
  quiet: boolean;
  /** Resolved skip list: 'all' or gate names. Empty array = nothing skipped. */
  skipGates: 'all' | string[];
  /** Implicit base-url gate enabled (config suppression already applied) */
  implicitBaseUrlGate: boolean;
  suiteGates?: GateProbe extends never ? never : import('./types.js').GateDefinition[];
  validateCommand?: string;
}

export interface GatePhaseResult {
  outcomes: GateOutcome[];
  halted: boolean;
  halt?: { gate: string; message: string; hint?: string };
}

/**
 * Assemble the ordered gate plan:
 *   1. implicit base-url gate (unless suppressed by config)
 *   2. legacy validate command (folded into gates — syntax kept)
 *   3. declared suite gates in YAML order
 * then apply the --skip-gates filter (all, or selective by name).
 */
export function buildGatePlan(opts: GatePhaseOptions): PlannedGate[] {
  const skip = opts.skipGates;
  const isSkipped = (name: string) => skip === 'all' || skip.includes(name);

  const plan: PlannedGate[] = [];

  if (opts.implicitBaseUrlGate) {
    plan.push({
      name: IMPLICIT_BASE_URL_GATE,
      kind: 'implicit',
      description: `Target server reachable at ${redactUrl(opts.baseUrl)}`,
      onFail: 'halt',
      skipped: isSkipped(IMPLICIT_BASE_URL_GATE),
    });
  }

  if (opts.validateCommand) {
    plan.push({
      name: 'validate',
      kind: 'validate',
      description: 'Legacy suite validate command',
      onFail: 'halt',
      command: opts.validateCommand,
      skipped: isSkipped('validate'),
    });
  }

  for (const gate of opts.suiteGates ?? []) {
    plan.push({
      name: gate.name,
      kind: gate.probe !== undefined ? 'probe' : 'check',
      description: gate.description,
      onFail: gate.on_fail ?? 'halt',
      hint: gate.hint,
      probe: gate.probe,
      check: gate.check,
      timeoutSeconds: gate.timeout_seconds,
      skipped: isSkipped(gate.name),
    });
  }

  return plan;
}

// ===========================================================================
// Gate phase runner
// ===========================================================================

/** What a gate evaluator returns: the summary outcome + evidence material. */
interface GateEvaluation {
  outcome: GateOutcome;
  extras: EvidenceExtras;
}

/** Material for the evidence log — never serialized into run.json. */
interface EvidenceExtras {
  /** Resolved probe target (method + URL), for request echo */
  requestEcho?: { method: string; url: string; headers: Record<string, string> };
  /** Captured HTTP response (probe failure diagnosis stays log-based) */
  response?: { status: number; headers: Record<string, string>; raw: string };
  /** Raw transport error (message redacted at write time) */
  transportError?: Error;
  /** Check-script source + ctx.log output */
  checkSource?: string;
  logs?: string[];
  /** Validate command + full stderr */
  validateCommand?: string;
  validateStderr?: string;
}

export async function runGatePhase(plan: PlannedGate[], opts: GatePhaseOptions): Promise<GatePhaseResult> {
  const outcomes: GateOutcome[] = [];
  let halted = false;
  let halt: GatePhaseResult['halt'];

  if (plan.length > 0 && !opts.quiet) {
    printGatesHeader();
  }

  for (const gate of plan) {
    // Short-circuit: once halted, later gates are recorded as skipped.
    if (halted) {
      const outcome = makeOutcome(gate, 'skipped', {
        reason: `not evaluated — run halted by gate '${halt!.gate}'`,
      });
      outcomes.push(outcome);
      printGateLine(outcome, gate, opts);
      continue;
    }

    // Explicit --skip-gates: loud warning, recorded as skipped.
    if (gate.skipped) {
      const outcome = makeOutcome(gate, 'skipped', { reason: 'skipped via --skip-gates' });
      outcomes.push(outcome);
      if (!opts.quiet) {
        process.stdout.write(
          `${c.yellow}⊘ SKIPPED${c.reset} ${c.bold}${gate.name}${c.reset} ` +
          `${c.yellow}— running WITHOUT this gate (--skip-gates)${c.reset}\n`
        );
      }
      continue;
    }

    const started = Date.now();
    let evaluation: GateEvaluation;

    try {
      switch (gate.kind) {
        case 'implicit':
        case 'probe':
          evaluation = await evaluateProbeGate(gate, opts);
          break;
        case 'check':
          evaluation = await evaluateCheckGate(gate, opts);
          break;
        case 'validate':
          evaluation = evaluateValidateGate(gate, opts);
          break;
      }
    } catch (err) {
      // Defensive: evaluators should not throw, but a gate failure must
      // never crash the runner.
      evaluation = {
        outcome: makeOutcome(gate, 'failed', {
          detail: gateTarget(gate, opts),
          reason: err instanceof Error ? err.message : String(err),
        }),
        extras: {},
      };
    }

    evaluation.outcome.durationMs = Date.now() - started;

    // Evidence log — every evaluated gate gets one (probes carry auth headers;
    // redaction is not optional).
    evaluation.outcome.evidencePath = writeGateEvidence(gate, evaluation, opts);

    // Warn gates record as 'warned' — a degraded run, not a halted one.
    // The gate failure is still visible (report + run.json); it just doesn't
    // stop the run.
    if (evaluation.outcome.status === 'failed' && gate.onFail === 'warn') {
      evaluation.outcome.status = 'warned';
    }

    // halt failure flips the phase to halted.
    if (evaluation.outcome.status === 'failed' && gate.onFail === 'halt') {
      halted = true;
      halt = {
        gate: gate.name,
        message: evaluation.outcome.reason ?? `gate '${gate.name}' failed`,
        hint: gate.hint,
      };
    }

    printGateLine(evaluation.outcome, gate, opts);
    outcomes.push(evaluation.outcome);
  }

  return { outcomes, halted, halt };
}

// ===========================================================================
// Gate evaluators
// ===========================================================================

/**
 * Probe / implicit gate: one request through the backend executor.
 * Transport failures are classified (refused vs timeout vs DNS vs TLS);
 * HTTP status is compared against expect_status.
 *
 * The implicit base-url gate asserts transport reachability only — any
 * HTTP response means the server is up (a 404 from a live server is a
 * healthy environment; we don't know which route BASE_URL root serves).
 */
async function evaluateProbeGate(gate: PlannedGate, opts: GatePhaseOptions): Promise<GateEvaluation> {
  const probe = gate.kind === 'implicit' ? implicitProbe(opts) : gate.probe!;
  const method = probe.method ?? 'GET';
  const timeoutS = probe.timeout_seconds ?? DEFAULT_PROBE_TIMEOUT_S;

  // Interpolate env the same way test files do.
  const path = probe.path ? interpolateEnv(probe.path, opts.env) : undefined;
  const absoluteUrl = probe.url ? interpolateEnv(probe.url, opts.env) : undefined;
  const url = absoluteUrl ?? `${opts.baseUrl}${path ?? '/'}`;
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(probe.headers ?? {})) {
    headers[key] = interpolateEnv(value, opts.env);
  }

  const request: ShogunRequest = {
    method,
    url,
    path: path ?? url,
    headers,
    params: {},
  };

  const detail = `${method} ${redactUrl(url)}`;
  const requestEcho = { method, url, headers };

  try {
    const response = await executeRequest(request, opts.env, {
      timeout: timeoutS,
      // Gates are explicit declarations — no ambient auth injection.
      autoInjectAuth: false,
      // Probes have no body; suppress default Content-Type injection.
      contentType: 'none',
    });

    const captured = {
      status: response.status,
      headers: response.headers,
      raw: response.raw,
    };

    // Implicit gate: any HTTP response is a pass (transport reachability).
    // Declared probes: compare against expect_status (any-of for arrays).
    if (gate.kind === 'implicit') {
      return {
        outcome: makeOutcome(gate, 'passed', { detail: `${detail} → ${response.status}` }),
        extras: { requestEcho, response: captured },
      };
    }

    const expected = Array.isArray(probe.expect_status) ? probe.expect_status : [probe.expect_status];
    if (expected.includes(response.status)) {
      return {
        outcome: makeOutcome(gate, 'passed', { detail: `${detail} → ${response.status}` }),
        extras: { requestEcho, response: captured },
      };
    }

    return {
      outcome: makeOutcome(gate, 'failed', {
        detail: `${detail} → ${response.status}`,
        reason: `status ${response.status}, expected ${expected.length === 1 ? expected[0] : expected.join(' | ')}`,
      }),
      extras: { requestEcho, response: captured },
    };
  } catch (err) {
    const classification = classifyTransportFailure(err, timeoutS);
    return {
      outcome: makeOutcome(gate, 'failed', { detail, reason: classification }),
      extras: { requestEcho, transportError: err instanceof Error ? err : new Error(String(err)) },
    };
  }
}

/**
 * Check gate: a script in the same runtime as pre:/post:/setup: scripts,
 * racing a host-enforced watchdog. Poll-until-ready is legitimate here —
 * the script self-limits below the declared timeout.
 */
async function evaluateCheckGate(gate: PlannedGate, opts: GatePhaseOptions): Promise<GateEvaluation> {
  const timeoutMs = (gate.timeoutSeconds ?? DEFAULT_CHECK_TIMEOUT_S) * 1000;

  // Same context shape as collection setup scripts — check scripts have no
  // request/response semantics (dummy request provided, as with setup).
  const scriptCtx: ScriptContext = {
    env: opts.env,
    vars: opts.vars,
    request: {
      method: 'GET',
      path: '/',
      url: opts.baseUrl,
      headers: {},
      params: {},
    },
    scriptsDir: opts.scriptsDir,
    defaultContentType: opts.defaultContentType,
  };

  const result = await runScriptWithWatchdog(gate.check!, scriptCtx, timeoutMs, gate.name);

  if (result.watchdogTripped) {
    return {
      outcome: makeOutcome(gate, 'failed', { detail: 'check script', reason: result.error! }),
      extras: { checkSource: gate.check },
    };
  }

  if (result.passed) {
    return {
      outcome: makeOutcome(gate, 'passed', { detail: 'check passed' }),
      extras: { checkSource: gate.check, logs: result.logs },
    };
  }

  return {
    outcome: makeOutcome(gate, 'failed', { detail: 'check script', reason: result.error ?? 'check failed' }),
    extras: { checkSource: gate.check, logs: result.logs },
  };
}

/** Legacy suite validate command — folded in; failure is halt accounting. */
function evaluateValidateGate(gate: PlannedGate, opts: GatePhaseOptions): GateEvaluation {
  const result = runSuiteValidation(gate.command!, opts.env, gate.name);

  if (result.ok) {
    return {
      outcome: makeOutcome(gate, 'passed', { detail: 'validate command exited 0' }),
      extras: { validateCommand: gate.command },
    };
  }

  return {
    outcome: makeOutcome(gate, 'failed', {
      detail: 'validate command',
      reason: `exited ${result.exitCode}${result.stderr.trim() ? `: ${result.stderr.trim().split('\n')[0]}` : ''}`,
    }),
    extras: { validateCommand: gate.command, validateStderr: result.stderr },
  };
}

// ===========================================================================
// Watchdog — named, never silent
// ===========================================================================

class GateWatchdogError extends Error {
  constructor(gateName: string, timeoutSeconds: number) {
    super(`gate '${gateName}' exceeded timeout_seconds: ${timeoutSeconds} — watchdog tripped, gate marked failed`);
    this.name = 'GateWatchdogError';
  }
}

interface WatchdogScriptResult {
  passed: boolean;
  error?: string;
  logs: string[];
  watchdogTripped: boolean;
}

/**
 * Race the script against the declared timeout. On trip the gate fails with
 * a NAMED watchdog message (console + evidence log) — a host-enforced
 * timeout nobody can diagnose defeats its purpose.
 *
 * Scripts execute in-process; a tripped watchdog abandons the script promise
 * (rejection swallowed below) rather than killing it mid-flight. The CLI's
 * process.exit at end-of-run guarantees an abandoned script cannot hang the
 * process. The declared timeout is the contract; scripts self-limit below it.
 */
async function runScriptWithWatchdog(
  source: string,
  ctx: ScriptContext,
  timeoutMs: number,
  gateName: string,
): Promise<WatchdogScriptResult> {
  let timer: NodeJS.Timeout | undefined;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(
      // No rounding — fractional timeouts (0.3s in tests, 0.5s in real life)
      // must be reported as declared, not rounded to 0.
      () => reject(new GateWatchdogError(gateName, timeoutMs / 1000)),
      timeoutMs,
    );
  });

  const scriptPromise: Promise<ScriptRunResult> = runScript(source, ctx);
  // Swallow a late rejection from the abandoned script — the watchdog already
  // decided; an unhandled rejection must not crash the runner afterwards.
  scriptPromise.catch(() => { /* watchdog won the race — abandonment is intentional */ });

  try {
    const result = await Promise.race([scriptPromise, timeoutPromise]);
    return { passed: result.passed, error: result.error, logs: result.logs, watchdogTripped: false };
  } catch (err) {
    if (err instanceof GateWatchdogError) {
      return { passed: false, error: err.message, logs: [], watchdogTripped: true };
    }
    // Non-watchdog failure — surface the script's own error.
    const message = err instanceof Error ? err.message : String(err);
    return { passed: false, error: message, logs: [], watchdogTripped: false };
  } finally {
    clearTimeout(timer);
  }
}

// ===========================================================================
// Transport failure classification (probe gates)
// ===========================================================================

/**
 * Map a transport-level failure to a human diagnosis. curl exit codes carry
 * the signal on the Unix backend; other backends degrade to the error message.
 * On Dec 24 the difference between "connection refused" and "timed out" was
 * real diagnosis time — classify, never genericize.
 */
export function classifyTransportFailure(err: unknown, timeoutSeconds: number): string {
  const e = err as { name?: string; exitCode?: number | null; signal?: string | null; message?: string };
  if (e && typeof e.name === 'string' && e.name === 'CurlTransportError') {
    if (e.exitCode === 7) return 'connection refused';
    if (e.exitCode === 28) return `timed out (no response within ${timeoutSeconds}s)`;
    if (e.exitCode === 6) return 'DNS resolution failed';
    if (e.exitCode === 35) return 'TLS handshake failed';
    if (e.exitCode === 5) return 'proxy failure';
    if (e.signal) return `terminated by signal ${e.signal}`;
    return `transport failure (curl exit ${e.exitCode ?? '?'})`;
  }
  const message = e?.message ?? String(err);
  return `transport failure: ${message}`;
}

// ===========================================================================
// Outcome construction + evidence logs
// ===========================================================================

interface OutcomeExtras {
  detail?: string;
  reason?: string;
}

function makeOutcome(gate: PlannedGate, status: GateOutcome['status'], extras: OutcomeExtras = {}): GateOutcome {
  return {
    name: gate.name,
    kind: gate.kind,
    status,
    onFail: gate.onFail,
    durationMs: 0,
    detail: extras.detail,
    reason: extras.reason,
    hint: status === 'failed' || status === 'warned' ? gate.hint : undefined,
  };
}

function gateTarget(gate: PlannedGate, opts: GatePhaseOptions): string {
  if (gate.kind === 'implicit') return `GET ${redactUrl(opts.baseUrl)}`;
  if (gate.kind === 'probe' && gate.probe) {
    const method = gate.probe.method ?? 'GET';
    const target = gate.probe.url ?? gate.probe.path ?? '/';
    return `${method} ${target}`;
  }
  if (gate.kind === 'validate') return 'validate command';
  return 'check script';
}

const MAX_EVIDENCE_BODY_BYTES = 4096;

/**
 * Write the gate's evidence log: runs/{id}/gates/{name}.log.
 * Everything passes through the redact pipeline — probe headers commonly
 * carry Authorization tokens; unredacted tokens in runs/ are a security
 * hole, not an option.
 */
function writeGateEvidence(gate: PlannedGate, evaluation: GateEvaluation, opts: GatePhaseOptions): string | undefined {
  if (!opts.gatesDir) return undefined;

  const { outcome, extras } = evaluation;
  const lines: string[] = [];

  lines.push(`# Gate: ${gate.name} (${gate.kind})`);
  if (gate.description) lines.push(`# ${gate.description}`);
  lines.push(`# Status: ${outcome.status}${outcome.reason ? ` — ${outcome.reason}` : ''}`);
  lines.push(`# Duration: ${outcome.durationMs}ms`);
  lines.push('');

  if (extras.requestEcho) {
    lines.push(`Request: ${extras.requestEcho.method} ${extras.requestEcho.url}`);
    lines.push('Headers:');
    const headerEntries = Object.entries(extras.requestEcho.headers);
    if (headerEntries.length === 0) {
      lines.push('  (none)');
    }
    for (const [key, value] of headerEntries) {
      lines.push(`  ${key}: ${redactHeaderValue(key, value)}`);
    }
    lines.push('');
  }

  if (extras.checkSource) {
    lines.push('--- check script ---');
    lines.push(extras.checkSource);
    lines.push('');
  }

  if (extras.validateCommand) {
    lines.push(`Command: ${extras.validateCommand}`);
    lines.push('');
  }

  if (outcome.reason) {
    lines.push(`Failure: ${outcome.reason}`);
    lines.push('');
  }

  // Captured response — probe failure diagnosis stays log-based, not re-run-based.
  if (extras.response) {
    lines.push(`Response status: ${extras.response.status}`);
    lines.push('Response headers:');
    for (const [key, value] of Object.entries(extras.response.headers)) {
      lines.push(`  ${key}: ${redactHeaderValue(key, value)}`);
    }
    const raw = extras.response.raw ?? '';
    lines.push(`Response body (first ${MAX_EVIDENCE_BODY_BYTES} bytes):`);
    lines.push(raw.slice(0, MAX_EVIDENCE_BODY_BYTES));
    lines.push('');
  }

  // Transport failure detail (sanitized)
  if (extras.transportError) {
    lines.push('Transport error (sanitized):');
    lines.push(redactText(extras.transportError.message));
    lines.push('');
  }

  // Validate stderr (sanitized)
  if (extras.validateStderr?.trim()) {
    lines.push('Validate stderr (sanitized):');
    lines.push(redactText(extras.validateStderr));
    lines.push('');
  }

  // Check-script logs
  if (extras.logs?.length) {
    lines.push('Script output:');
    for (const line of extras.logs) {
      lines.push(`  ${line}`);
    }
    lines.push('');
  }

  if (gate.hint) {
    lines.push(`HINT: ${gate.hint}`);
  }

  try {
    mkdirSync(opts.gatesDir, { recursive: true });
    const evidencePath = join(opts.gatesDir, `${safeFileName(gate.name)}.log`);
    writeFileSync(evidencePath, lines.join('\n') + '\n', 'utf8');
    return evidencePath;
  } catch {
    // Evidence logging must never fail a run.
    return undefined;
  }
}

/** The implicit gate: transport reachability of BASE_URL, nothing more. */
function implicitProbe(_opts: GatePhaseOptions): GateProbe {
  return {
    method: 'GET',
    // Never consulted — the implicit branch passes on any HTTP response.
    // Satisfies the required field for in-code construction only.
    expect_status: [],
    timeout_seconds: DEFAULT_PROBE_TIMEOUT_S,
  };
}

// ===========================================================================
// Console output (pretty format only — json/tap get gates via run.json)
// ===========================================================================

function printGatesHeader(): void {
  console.log(`\n${c.bold}── Pre-flight gates ${'─'.repeat(42)}${c.reset}`);
}

function printGateLine(outcome: GateOutcome, gate: PlannedGate, opts: GatePhaseOptions): void {
  if (opts.quiet) return;

  const name = outcome.name.padEnd(20).slice(0, 20);
  // NO truncation on the detail line — a 30-char column sliced status digits
  // off real URLs ("→ 200" rendered as "→ 2", an outright lie). Long targets
  // push the duration right; nothing is ever hidden.
  const target = outcome.detail ?? gateTarget(gate, opts);
  const dur = `(${(outcome.durationMs / 1000).toFixed(1)}s)`;
  const kindTag = `${c.dim}[${gate.kind}]${c.reset}`;

  switch (outcome.status) {
    case 'passed':
      console.log(`${c.green}✓${c.reset} ${c.bold}${name}${c.reset} ${target} ${c.green}ok${c.reset}          ${c.dim}${dur}${c.reset} ${kindTag}`);
      break;
    case 'warned':
      console.log(`${c.yellow}⚠${c.reset} ${c.bold}${name}${c.reset} ${target} ${c.yellow}failed${c.reset}      ${c.dim}${dur}${c.reset} ${kindTag} ${c.yellow}— continuing (on_fail: warn)${c.reset}`);
      if (outcome.reason) console.log(`    ${c.yellow}${outcome.reason}${c.reset}`);
      if (outcome.hint) console.log(`    ${c.dim}HINT: ${outcome.hint}${c.reset}`);
      break;
    case 'failed':
      console.log(`${c.red}✗${c.reset} ${c.bold}${name}${c.reset} ${target} ${c.red}failed${c.reset}      ${c.dim}${dur}${c.reset} ${kindTag}`);
      if (outcome.reason) console.log(`    ${c.red}${outcome.reason}${c.reset}`);
      if (outcome.hint) console.log(`    ${c.yellow}HINT: ${outcome.hint}${c.reset}`);
      break;
    case 'skipped':
      console.log(`${c.gray}⊘${c.reset} ${c.bold}${name}${c.reset} ${target} ${c.gray}skipped${c.reset}      ${c.dim}${dur}${c.reset} ${kindTag}`);
      break;
  }
}

/** The named HALT line — printed by the runner once blocked counts are known. */
export function printGateHalt(
  halt: NonNullable<GatePhaseResult['halt']>,
  blockedCount: number,
  executedCount: number,
): void {
  console.log(`\n${c.red}${c.bold}── HALT: gate '${halt.gate}' failed — ${blockedCount} blocked, ${executedCount} executed${c.reset}`);
  if (halt.hint) {
    console.log(`${c.yellow}  HINT: ${halt.hint}${c.reset}`);
  }
}
