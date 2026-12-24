/**
 * src/reporter.ts
 * Formats and prints run results to stdout.
 * Supports: pretty (default), json, tap formats.
 */

import path from 'node:path';
import type { RunSummary, TestResult, AssertionResults, ShogunRequest, ShogunResponse } from './types.js';

// ---------------------------------------------------------------------------
// ANSI colors (disabled when not a TTY)
// ---------------------------------------------------------------------------

const isTTY = process.stdout.isTTY;

export const c = {
  reset:  isTTY ? '\x1b[0m'  : '',
  bold:   isTTY ? '\x1b[1m'  : '',
  dim:    isTTY ? '\x1b[2m'  : '',
  green:  isTTY ? '\x1b[32m' : '',
  red:    isTTY ? '\x1b[31m' : '',
  yellow: isTTY ? '\x1b[33m' : '',
  cyan:   isTTY ? '\x1b[36m' : '',
  gray:   isTTY ? '\x1b[90m' : '',
};

// ---------------------------------------------------------------------------
// Live progress (printed during run)
// ---------------------------------------------------------------------------

export function printTestStart(name: string, method: string, path: string): void {
  process.stdout.write(`  ${c.cyan}→${c.reset} ${c.dim}${method}${c.reset} ${path} ${c.dim}(${name})${c.reset} ... `);
}

// ---------------------------------------------------------------------------
// SQL test output
// ---------------------------------------------------------------------------

/**
 * Print per-parameter-set details for an SQL test result.
 * Shows param index, row counts, durations, and snapshot match status.
 */
export function printSqlTestDetails(result: TestResult): void {
  const summary = result.sqlExecSummary;
  if (!summary) return;

  // On failure, show brief details
  if (result.status === 'failed') {
    if (result.error) {
      console.log(`    ${c.red}✗ ${result.error}${c.reset}`);
    }
    if (result.assertions.snapshotDiff) {
      const diffLines = result.assertions.snapshotDiff.split('\n').slice(0, 20);
      for (const line of diffLines) {
        if (line.startsWith('-')) {
          console.log(`    ${c.red}${line}${c.reset}`);
        } else if (line.startsWith('+')) {
          console.log(`    ${c.green}${line}${c.reset}`);
        } else {
          console.log(`    ${c.dim}${line}${c.reset}`);
        }
      }
    }
    if (summary.errors > 0) {
      console.log(`    ${c.red}✗ ${summary.errors}/${summary.totalParams} param sets had execution errors${c.reset}`);
    }
    console.log(`    ${c.dim}Total: ${summary.totalParams} params, ${summary.totalRows} rows${c.reset}`);
  }
}

// ---------------------------------------------------------------------------
// Agent test result display
// ---------------------------------------------------------------------------

/**
 * Prints agent test result details: grade, criteria, reasoning.
 * Called from printTestResult when assertions.evaluation is present.
 */
function printAgentTestResult(result: TestResult): void {
  const evalResult = result.assertions.evaluation;
  if (!evalResult) return;

  const gradeStr = evalResult.grade !== undefined
    ? `${evalResult.grade}/100`
    : 'N/A';
  const statusStr = evalResult.status === 'indeterminate'
    ? `${c.yellow}INDETERMINATE${c.reset}`
    : evalResult.passed
      ? `${c.green}PASS${c.reset}`
      : `${c.red}FAIL${c.reset}`;

  console.log(`    ${statusStr}  ${c.bold}Grade: ${gradeStr}${c.reset}  ${c.dim}min_pass: ${evalResult.minPass ?? '(not set)'}${c.reset}`);
  console.log(`    ${c.dim}Evaluator: ${evalResult.evaluatorModel ?? 'unknown'}${c.reset}`);

  if (evalResult.reasoning) {
    console.log(`    ${c.dim}Reasoning:${c.reset}`);
    for (const line of evalResult.reasoning.split('\n')) {
      console.log(`      ${line}`);
    }
  }

  if (evalResult.criteriaResults?.length) {
    console.log(`    ${c.dim}Criteria:${c.reset}`);
    for (const cr of evalResult.criteriaResults) {
      const icon = cr.met ? `${c.green}✓${c.reset}` : `${c.red}✗${c.reset}`;
      console.log(`      ${icon} ${cr.criterion}`);
      if (cr.reasoning) {
        for (const line of cr.reasoning.split('\n')) {
          console.log(`        ${c.dim}${line}${c.reset}`);
        }
      }
    }
  }

  // On failure, show diagnostic request/response for both sides
  if (result.status === 'failed') {
    if (result.error) {
      console.log(`    ${c.red}Error: ${result.error}${c.reset}`);
    }

    // Show agent response (truncated)
    if (result.agentResponse) {
      console.log(`    ${c.dim}── agent response ──────────────────────────${c.reset}`);
      const res = result.agentResponse;
      const statusColor = res.status >= 400 ? c.red : c.green;
      console.log(`    ${c.dim}│ ${c.reset}${statusColor}${res.status}${c.reset}  ${c.dim}${res.curlMs}ms${c.reset}`);
      const rawBody = typeof res.raw === 'string' ? res.raw : JSON.stringify(res.body);
      const snippet = rawBody.length > 800 ? rawBody.slice(0, 800) + '…' : rawBody;
      if (snippet.trim()) {
        console.log(`    ${c.dim}│   body:${c.reset}`);
        for (const line of snippet.split('\n').slice(0, 15)) {
          console.log(`    ${c.dim}│     ${line}${c.reset}`);
        }
      }
    }

    // Show evaluation request + response
    if (result.evaluationRequest || result.evaluationResponse) {
      console.log(`    ${c.dim}── evaluation ────────────────────────────────${c.reset}`);
      if (result.evaluationRequest) {
        const req = result.evaluationRequest;
        console.log(`    ${c.dim}│ ${c.reset}${c.bold}${req.method}${c.reset} ${req.url}`);
        if (req.body !== undefined) {
          const bodyStr = typeof req.body === 'string'
            ? req.body
            : JSON.stringify(req.body, null, 2);
          const snippet = bodyStr.length > 800 ? bodyStr.slice(0, 800) + '…' : bodyStr;
          console.log(`    ${c.dim}│   body: ${snippet}${c.reset}`);
        }
      }
      if (result.evaluationResponse) {
        const res = result.evaluationResponse;
        const statusColor = res.status >= 400 ? c.red : c.green;
        console.log(`    ${c.dim}│ ${c.reset}${statusColor}${res.status}${c.reset}  ${c.dim}${res.curlMs}ms${c.reset}`);
        const rawBody = typeof res.raw === 'string' ? res.raw : JSON.stringify(res.body);
        const snippet = rawBody.length > 800 ? rawBody.slice(0, 800) + '…' : rawBody;
        if (snippet.trim()) {
          console.log(`    ${c.dim}│   body:${c.reset}`);
          for (const line of snippet.split('\n').slice(0, 15)) {
            console.log(`    ${c.dim}│     ${line}${c.reset}`);
          }
        }
      }
    }
    console.log(`    ${c.dim}──────────────────────────────────────────────${c.reset}`);
  }
}

/**
 * Prints request/response telemetry for a test result.
 * Used for failed tests (always) and passing tests (when verbose).
 * Authorization headers are redacted.
 */
function printRequestResponse(result: TestResult): void {
  if (!result.resolvedRequest && !result.resolvedResponse) return;

  console.log(`    ${c.dim}── request ────────────────────────────────────${c.reset}`);
  if (result.resolvedRequest) {
    const req: ShogunRequest = result.resolvedRequest;
    console.log(`    ${c.dim}│ ${c.reset}${c.bold}${req.method}${c.reset} ${req.url}`);
    // Headers — redact Authorization value
    const headers = { ...req.headers };
    if (headers['Authorization']) {
      headers['Authorization'] = headers['Authorization'].replace(/(Bearer\s+)(.{4}).*/, '$1$2…');
    }
    if (Object.keys(headers).length) {
      for (const [k, v] of Object.entries(headers)) {
        console.log(`    ${c.dim}│   ${k}: ${v}${c.reset}`);
      }
    }
    if (req.params && Object.keys(req.params).length) {
      console.log(`    ${c.dim}│   query: ${JSON.stringify(req.params)}${c.reset}`);
    }
    if (req.body !== undefined) {
      const bodyStr = typeof req.body === 'string'
        ? req.body
        : JSON.stringify(req.body, null, 2);
      const snippet = bodyStr.length > 800 ? bodyStr.slice(0, 800) + '…' : bodyStr;
      console.log(`    ${c.dim}│   body: ${snippet}${c.reset}`);
    }
  }

  if (result.resolvedResponse) {
    const res: ShogunResponse = result.resolvedResponse;
    const statusColor = res.status >= 400 ? c.red : res.status >= 300 ? c.yellow : c.green;
    console.log(`    ${c.dim}── response ───────────────────────────────────${c.reset}`);
    console.log(`    ${c.dim}│ ${c.reset}${statusColor}${c.bold}${res.status}${c.reset}  ${c.dim}${res.curlMs}ms${c.reset}`);
    // Response headers
    if (Object.keys(res.headers).length) {
      for (const [k, v] of Object.entries(res.headers)) {
        console.log(`    ${c.dim}│   ${k}: ${v}${c.reset}`);
      }
    }
    // Response body
    const rawBody = typeof res.raw === 'string' ? res.raw : JSON.stringify(res.body);
    const bodySnippet = rawBody.length > 1200 ? rawBody.slice(0, 1200) + '…' : rawBody;
    if (bodySnippet.trim()) {
      console.log(`    ${c.dim}│   body:${c.reset}`);
      for (const line of bodySnippet.split('\n')) {
        console.log(`    ${c.dim}│     ${line}${c.reset}`);
      }
    }
  }
  console.log(`    ${c.dim}──────────────────────────────────────────────${c.reset}`);
}

export function printTestResult(result: TestResult, verbose = false): void {
  // Agent tests have their own display format
  if (result.assertions.evaluation) {
    const httpCode = result.httpStatus != null ? `${result.httpStatus} ` : '';
    switch (result.status) {
      case 'passed':
        process.stdout.write(`${c.green}${httpCode}OK${c.reset} ${c.dim}${result.durationMs}ms${c.reset}${formatTimings(result)}\n`);
        // Print a brief evaluation summary for passing agent tests
        {
          const evalResult = result.assertions.evaluation;
          if (evalResult) {
            const gradeStr = evalResult.grade !== undefined ? `${evalResult.grade}/100` : 'N/A';
            console.log(`    ${c.green}✓${c.reset} Grade: ${gradeStr}  ${c.dim}(${evalResult.evaluatorModel})${c.reset}`);
          }
        }
        // When verbose, show agent + evaluation request/response diagnostics
        if (verbose && (result.agentResponse || result.resolvedRequest || result.evaluationRequest)) {
          printAgentTestResult(result);
        }
        break;
      case 'failed':
        process.stdout.write(`${c.red}${httpCode}FAIL${c.reset}\n`);
        printAgentTestResult(result);
        break;
      case 'dependency_failed':
        process.stdout.write(`${c.yellow}SKIPPED${c.reset} ${c.dim}(dependency failed)${c.reset}\n`);
        if (result.failedDependency) {
          console.log(`    ${c.dim}↳ blocked by: ${result.failedDependency}${c.reset}`);
        }
        break;
      case 'needs_baseline':
        process.stdout.write(`${c.yellow}NEEDS BASELINE${c.reset}\n`);
        break;
    }

    // Script output (same as existing)
    const showScriptOutput =
      result.status === 'failed'
        ? result.scriptOutput?.length
        : (process.env.SHOGUN_DEBUG || verbose) && result.scriptOutput?.length;
    if (showScriptOutput) {
      console.log(`    ${c.dim}── script output ─────────────────────────${c.reset}`);
      for (const msg of result.scriptOutput!) {
        console.log(`    ${c.dim}│ ${msg}${c.reset}`);
      }
      console.log(`    ${c.dim}─────────────────────────────────────────${c.reset}`);
    }
    return;
  }

  const httpCode = result.httpStatus != null ? `${result.httpStatus} ` : '';
  switch (result.status) {
    case 'passed':
      process.stdout.write(`${c.green}${httpCode}OK${c.reset} ${c.dim}${result.durationMs}ms${c.reset}${formatTimings(result)}\n`);
      if (verbose) {
        printRequestResponse(result);
      }
      break;
    case 'failed': {
      process.stdout.write(`${c.red}${httpCode}FAIL${c.reset}\n`);
      const reasons = getFailureReasons(result.assertions);
      for (const r of reasons) {
        console.log(`    ${c.red}✗${c.reset} ${r}`);
      }
      if (result.assertions.snapshotDiff) {
        const diffLines = result.assertions.snapshotDiff.split('\n').slice(0, 20);
        for (const line of diffLines) {
          if (line.startsWith('-')) {
            console.log(`    ${c.red}${line}${c.reset}`);
          } else if (line.startsWith('+')) {
            console.log(`    ${c.green}${line}${c.reset}`);
          } else {
            console.log(`    ${c.dim}${line}${c.reset}`);
          }
        }
      }
      if (result.error) {
        console.log(`    ${c.red}Error: ${result.error}${c.reset}`);
      }

      // Request / Response telemetry
      printRequestResponse(result);
      break;
    }
    case 'needs_baseline':
      process.stdout.write(`${c.yellow}NEEDS BASELINE${c.reset}\n`);
      console.log(`    ${c.yellow}Run: shogun snapshot to capture baseline${c.reset}`);
      break;
    case 'dependency_failed':
      // Concise: one line names the blocking dep; full detail is on the dep's own output line
      process.stdout.write(`${c.yellow}SKIPPED${c.reset} ${c.dim}(dependency failed)${c.reset}\n`);
      if (result.failedDependency) {
        console.log(`    ${c.dim}↳ blocked by: ${result.failedDependency}${c.reset}`);
      }
      break;
    case 'blocked':
      // Blocked = a gate halted the run before this test executed. It makes
      // no claim about the API — the gate failure is the named signal.
      process.stdout.write(`${c.yellow}BLOCKED${c.reset} ${c.dim}(gate halt)${c.reset}\n`);
      if (result.blockedByGate) {
        console.log(`    ${c.dim}↳ gate: ${result.blockedByGate}${c.reset}`);
      }
      break;
  }

  // Always show script output for failed tests; gate on SHOGUN_DEBUG or verbose for passing
  const showScriptOutput =
    result.status === 'failed'
      ? result.scriptOutput?.length
      : (process.env.SHOGUN_DEBUG || verbose) && result.scriptOutput?.length;

  if (showScriptOutput) {
    console.log(`    ${c.dim}── script output ─────────────────────────${c.reset}`);
    for (const msg of result.scriptOutput!) {
      console.log(`    ${c.dim}│ ${msg}${c.reset}`);
    }
    console.log(`    ${c.dim}─────────────────────────────────────────${c.reset}`);
  }
}

// ---------------------------------------------------------------------------
// Timing breakdown formatter
// ---------------------------------------------------------------------------

export function formatTimings(result: TestResult): string {
  const t = result.timings;
  if (!t) return '';

  const parts: string[] = [];

  parts.push(`curl:${t.curlMs}ms`);

  if (t.preMs > 0) {
    parts.push(`pre:${t.preMs}ms`);
  }

  if (t.assertMs > 0) {
    parts.push(`assert:${t.assertMs}ms`);
  }

  if (t.postMs > 0) {
    parts.push(`post:${t.postMs}ms`);
  }

  if (t.otherMs > 0) {
    parts.push(`other:${t.otherMs}ms`);
  }

  return ` ${c.dim}(${parts.join(', ')})${c.reset}`;
}

export function printCollectionHeader(name: string): void {
  console.log(`\n${c.bold}${c.cyan}◆ ${name}${c.reset}`);
}

/**
 * One-line banner printed at the start of a run. Echoes the resolved env
 * name and BASE_URL so it's always visible which server the run is hitting —
 * invaluable when multiple env files (local / QA / QA-2) are in play.
 * Machine formats (json/tap) skip it to keep stdout parseable; those
 * consumers get the same information via RunSummary.baseUrl.
 */
export function printRunHeader(envName: string, baseUrl: string): void {
  console.log(`\n${c.bold}${c.cyan}◆ shogun run${c.reset} ${c.dim}env:${c.reset} ${envName} ${c.dim}BASE_URL:${c.reset} ${baseUrl}`);
}

// ---------------------------------------------------------------------------
// Final summary
// ---------------------------------------------------------------------------

export function printSummary(summary: RunSummary): void {
  const { total, passed, failed, needsBaseline, dependencyFailed, durationMs } = summary;

  console.log(`\n${'─'.repeat(60)}`);
  console.log(
    `${c.bold}Run:${c.reset} ${summary.runId}  ` +
    `${c.dim}env: ${summary.env}${c.reset}  ` +
    `${c.dim}${(durationMs / 1000).toFixed(2)}s${c.reset}`,
  );
  console.log('');

  const hasProblem = failed > 0 || dependencyFailed > 0;
  const gateWarnings = summary.gates?.filter(g => g.status === 'warned') ?? [];

  if (summary.gateHalt) {
    // Gated abort: zero tests executed. Blocked says "did not run" — nothing
    // about the API. The named gate failure is the story; CI reads exit 2.
    console.log(
      `  ${c.red}${c.bold}HALT: gate '${summary.gateHalt.gate}' failed${c.reset}  ` +
      `${c.yellow}${summary.blocked ?? 0} blocked${c.reset}  ${c.dim}${total} executed${c.reset}`
    );
    if (summary.gateHalt.message) {
      console.log(`    ${c.red}${summary.gateHalt.message}${c.reset}`);
    }
    if (summary.gateHalt.hint) {
      console.log(`    ${c.yellow}HINT: ${summary.gateHalt.hint}${c.reset}`);
    }
  } else if (summary.gatesOnly) {
    const passedGates = summary.gates?.filter(g => g.status === 'passed').length ?? 0;
    const skippedGates = summary.gates?.filter(g => g.status === 'skipped').length ?? 0;
    const parts = [`${c.green}${c.bold}Gates-only run${c.reset}`];
    parts.push(`${c.green}${passedGates} gate(s) passed${c.reset}`);
    if (skippedGates > 0) parts.push(`${c.yellow}${skippedGates} skipped${c.reset}`);
    if (gateWarnings.length > 0) parts.push(`${c.yellow}${gateWarnings.length} warning(s)${c.reset}`);
    parts.push(`${c.dim}0 tests executed${c.reset}`);
    console.log(`  ${parts.join('  ')}`);
  } else if (hasProblem) {
    // Build a concise status line: only show non-zero counts
    const parts: string[] = [];
    if (failed > 0) parts.push(`${c.red}${c.bold}✗ ${failed} failed${c.reset}`);
    if (dependencyFailed > 0) parts.push(`${c.yellow}${dependencyFailed} skipped (dep failed)${c.reset}`);
    parts.push(`${c.green}${passed} passed${c.reset}`);
    parts.push(`${c.dim}${total} total${c.reset}`);
    console.log(`  ${parts.join('  ')}`);
    console.log('');

    // List root-cause failures (not dependency_failed — those are secondary)
    const rootFailures = summary.results.filter(r => r.status === 'failed');
    if (rootFailures.length > 0) {
      console.log(`  ${c.red}Root cause failures:${c.reset}`);
      for (const result of rootFailures) {
        const rel = path.relative(process.cwd(), result.file);
        console.log(`    ${c.red}✗${c.reset} ${result.name} ${c.dim}(${rel})${c.reset}`);
      }
    }

    // Summarize dependency-blocked tests separately — grouped by blocking dep
    if (dependencyFailed > 0) {
      console.log('');
      console.log(`  ${c.yellow}Blocked by failing dependency:${c.reset}`);
      const byDep = new Map<string, string[]>();
      for (const r of summary.results.filter(res => res.status === 'dependency_failed')) {
        const dep = r.failedDependency ?? '(unknown)';
        if (!byDep.has(dep)) byDep.set(dep, []);
        byDep.get(dep)!.push(r.name);
      }
      for (const [dep, names] of byDep) {
        console.log(`    ${c.dim}${dep}${c.reset} blocked:`);
        for (const n of names) {
          console.log(`      ${c.yellow}⊙${c.reset} ${n}`);
        }
      }
    }
  } else if (needsBaseline > 0) {
    console.log(`  ${c.yellow}${needsBaseline} need baseline${c.reset}  ${c.green}${passed} passed${c.reset}  ${c.dim}${total} total${c.reset}`);
  } else {
    console.log(`  ${c.green}${c.bold}✓ All ${passed} tests passed${c.reset}  ${c.dim}${total} total${c.reset}`);
  }

  // Degraded-run marker: a warn gate failed but the run proceeded anyway.
  // Deliberately shown on every non-halt outcome (including all-pass — a
  // passing run with a failed soft gate is still a degraded environment).
  if (!summary.gateHalt && gateWarnings.length > 0) {
    const names = gateWarnings.map(g => g.name).join(', ');
    console.log(`  ${c.yellow}⚠ ${gateWarnings.length} gate warning(s) — degraded run: ${names}${c.reset}`);
  }
  console.log('');
}

// ---------------------------------------------------------------------------
// Full report (shogun report command)
// ---------------------------------------------------------------------------

export function printReport(summary: RunSummary, format: 'pretty' | 'json' | 'tap' = 'pretty'): void {
  switch (format) {
    case 'json':
      console.log(JSON.stringify(summary, null, 2));
      break;
    case 'tap':
      printTap(summary);
      break;
    default:
      printPrettyReport(summary);
      break;
  }
}

function printPrettyReport(summary: RunSummary): void {
  printSummary(summary);

  console.log(`${c.bold}Test Results:${c.reset}`);
  console.log('');

  for (const result of summary.results) {
    const icon = result.status === 'passed'
      ? `${c.green}✓${c.reset}`
      : result.status === 'failed'
        ? `${c.red}✗${c.reset}`
        : result.status === 'dependency_failed'
          ? `${c.yellow}⊙${c.reset}`
          : result.status === 'blocked'
            ? `${c.yellow}⊘${c.reset}`
            : /* needs_baseline */ `${c.yellow}○${c.reset}`;

    const dur = `${c.dim}${result.durationMs}ms${c.reset}`;
    console.log(`  ${icon} ${result.name} ${dur}`);

    if (result.status === 'failed') {
      const reasons = getFailureReasons(result.assertions);
      for (const r of reasons) {
        console.log(`      ${c.red}${r}${c.reset}`);
      }
    } else if (result.status === 'dependency_failed' && result.failedDependency) {
      console.log(`      ${c.dim}↳ blocked by: ${result.failedDependency}${c.reset}`);
    } else if (result.status === 'blocked' && result.blockedByGate) {
      console.log(`      ${c.dim}↳ gate halt: ${result.blockedByGate} — test never executed${c.reset}`);
    }
  }
  console.log('');
}

function printTap(summary: RunSummary): void {
  console.log(`TAP version 14`);
  // Plan counts every result line — blocked results ARE emitted (with a SKIP
  // directive), but `summary.total` counts executed tests only.
  console.log(`1..${summary.results.length}`);
  let i = 1;
  for (const result of summary.results) {
    const ok = result.status === 'passed';
    // TAP: dependency_failed tests are reported as "not ok" with a SKIP directive
    // so CI parsers show them as skipped rather than failures, preserving the
    // root-cause/impact distinction.
    if (result.status === 'dependency_failed') {
      const dep = result.failedDependency ?? 'unknown dependency';
      console.log(`not ok ${i++} - ${result.name} # SKIP blocked by failing dependency: ${dep}`);
    } else if (result.status === 'blocked') {
      // Blocked = a gate halted the run before this test executed. The halt
      // itself is carried by exit code 2; TAP marks the test skipped.
      const gate = result.blockedByGate ?? 'unknown gate';
      console.log(`not ok ${i++} - ${result.name} # SKIP gate halt: ${gate}`);
    } else {
      console.log(`${ok ? 'ok' : 'not ok'} ${i++} - ${result.name}`);
      if (!ok && result.error) {
        console.log(`  ---`);
        console.log(`  message: '${result.error}'`);
        console.log(`  ...`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function getFailureReasons(assertions: AssertionResults): string[] {
  const reasons: string[] = [];

  if (assertions.status === false) {
    reasons.push('Status code mismatch');
  }

  const failedShapes = assertions.shape?.filter(s => !s.passed) ?? [];
  for (const s of failedShapes) {
    reasons.push(`Shape assertion failed: ${s.expr}${s.error ? ` — ${s.error}` : ''}`);
  }

  if (assertions.snapshot === false) {
    reasons.push('Snapshot mismatch');
  }

  if (assertions.postScript === false) {
    reasons.push(`Post-script: ${assertions.postScriptError ?? 'assertion failed'}`);
  }

  // Evaluation failure (agent tests)
  if (assertions.evaluation && !assertions.evaluation.passed) {
    if (assertions.evaluation.status === 'indeterminate') {
      reasons.push('Evaluation: indeterminate (manual review required)');
    } else {
      const grade = assertions.evaluation.grade ?? 'N/A';
      reasons.push(`Evaluation: grade ${grade} below threshold`);
    }
    // Add unmet criteria
    const unmet = assertions.evaluation.criteriaResults?.filter(cr => !cr.met) ?? [];
    for (const cr of unmet) {
      reasons.push(`  Criterion not met: ${cr.criterion}`);
    }
  }

  return reasons;
}
