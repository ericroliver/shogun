/**
 * src/tests/gates.test.ts
 *
 * Pre-flight gates — full contract coverage (docs/design/gates-design.md):
 *
 *  - classifyTransportFailure: curl exit codes → named diagnoses
 *  - buildGatePlan: ordering (implicit → validate → declared), --skip-gates
 *    filters (all/selective), config suppression of the implicit gate
 *  - runGatePhase (real Unix backend, real loopback server):
 *      implicit gate passes on ANY response, fails classified on dead port
 *      probe gates: expect_status pass / mismatch fail
 *      check gates: pass / assert-fail / NAMED watchdog trip
 *      short-circuit: first halt stops evaluation, later gates 'skipped'
 *      warn gates: fail → 'warned', phase continues
 *      validate: legacy command folded in (pass / exit-3 halt)
 *      evidence logs: written per evaluated gate, auth headers REDACTED
 *  - buildBlockedResults: would-have-run accounting incl. tag filters
 *  - mapExitCode: 0 / 1 (incl. dependency_failed fix) / 2 (gate halt)
 *  - RunLogger: blocked accounting, run.txt BLOCKED + HALT lines, zero
 *    per-test .log files on a gated abort
 *  - End-to-end runTests: halted suite → gateHalt + blocked + mapExitCode 2;
 *    passing gates → tests execute normally (backward compat)
 *
 * Run with:
 *   npx tsx --test src/tests/gates.test.ts
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as http from 'node:http';
import * as net from 'node:net';
import * as yaml from 'js-yaml';

import { classifyTransportFailure, buildGatePlan, runGatePhase } from '../gates.js';
import { mapExitCode } from '../commands/run.js';
import { buildBlockedResults, runTests } from '../runner.js';
import { loadSuite, loadConfig } from '../loader.js';
import { RunLogger } from '../logger.js';
import { setActiveBackend } from '../backend-global.js';
import { UnixBackend } from '../backends/unix-backend.js';
import type { GatePhaseOptions } from '../gates.js';
import type { RunSummary, TestResult, GateDefinition } from '../types.js';

// ===========================================================================
// Fixture: loopback server
// ===========================================================================

const servers: http.Server[] = [];
let livePort = 0;
let deadPort = 0; // bound then released → connection refused

function startServer(): Promise<number> {
  const server = http.createServer((req, res) => {
    res.on('error', () => { /* client aborted — expected */ });
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    // Anything else: 404 from a LIVE server (implicit gate must still pass)
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as net.AddressInfo).port);
    });
  });
}

function reserveDeadPort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const port = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

before(async () => {
  livePort = await startServer();
  deadPort = await reserveDeadPort();
  setActiveBackend(new UnixBackend());
});

after(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => {
    s.close(() => resolve());
    (s as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
  })));
});

// ===========================================================================
// Fixture: tmp dirs
// ===========================================================================

let tmpRoot: string;

before(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'shogun-gates-'));
  mkdirSync(join(tmpRoot, 'scripts'), { recursive: true });
});

after(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function phaseOpts(overrides: Partial<GatePhaseOptions> = {}): GatePhaseOptions {
  return {
    env: {},
    vars: {},
    baseUrl: `http://127.0.0.1:${livePort}`,
    scriptsDir: join(tmpRoot, 'scripts'),
    gatesDir: join(tmpRoot, 'runs', 'gates'),
    quiet: true,
    skipGates: [],
    implicitBaseUrlGate: true,
    ...overrides,
  };
}

// ===========================================================================
// 1. classifyTransportFailure — refused vs timeout vs DNS vs TLS
// ===========================================================================

describe('classifyTransportFailure', () => {
  test('curl exit 7 → connection refused', () => {
    assert.equal(
      classifyTransportFailure({ name: 'CurlTransportError', exitCode: 7 }, 5),
      'connection refused',
    );
  });

  test('curl exit 28 → timed out with the probe timeout named', () => {
    assert.equal(
      classifyTransportFailure({ name: 'CurlTransportError', exitCode: 28 }, 5),
      'timed out (no response within 5s)',
    );
  });

  test('curl exit 6 → DNS resolution failed', () => {
    assert.equal(
      classifyTransportFailure({ name: 'CurlTransportError', exitCode: 6 }, 5),
      'DNS resolution failed',
    );
  });

  test('curl exit 35 → TLS handshake failed', () => {
    assert.equal(
      classifyTransportFailure({ name: 'CurlTransportError', exitCode: 35 }, 5),
      'TLS handshake failed',
    );
  });

  test('unknown curl exit → transport failure with exit code', () => {
    assert.equal(
      classifyTransportFailure({ name: 'CurlTransportError', exitCode: 77 }, 5),
      'transport failure (curl exit 77)',
    );
  });

  test('non-curl errors degrade to the message, never genericize', () => {
    assert.equal(
      classifyTransportFailure(new Error('Invoke-RestMethod: unable to connect'), 5),
      'transport failure: Invoke-RestMethod: unable to connect',
    );
  });
});

// ===========================================================================
// 2. buildGatePlan — ordering and filters
// ===========================================================================

describe('buildGatePlan', () => {
  const suiteGates: GateDefinition[] = [
    { name: 'api-server', probe: { path: '/health', expect_status: 200 } },
    { name: 'agent-ready', check: 'ctx.assert(true);' },
  ];

  test('order: implicit base-url → validate → declared gates', () => {
    const plan = buildGatePlan(phaseOpts({ suiteGates, validateCommand: 'true' }));
    assert.deepEqual(plan.map(g => g.name), ['base-url', 'validate', 'api-server', 'agent-ready']);
    assert.deepEqual(plan.map(g => g.kind), ['implicit', 'validate', 'probe', 'check']);
  });

  test('declared gates keep YAML order and on_fail defaults to halt', () => {
    const plan = buildGatePlan(phaseOpts({ implicitBaseUrlGate: false, suiteGates }));
    assert.deepEqual(plan.map(g => g.name), ['api-server', 'agent-ready']);
    assert.ok(plan.every(g => g.onFail === 'halt'));
    assert.equal(plan[0].skipped, false);
  });

  test('config suppression removes the implicit gate entirely', () => {
    const plan = buildGatePlan(phaseOpts({ implicitBaseUrlGate: false, suiteGates }));
    assert.ok(!plan.some(g => g.kind === 'implicit'));
  });

  test('skipGates: all marks every gate skipped', () => {
    const plan = buildGatePlan(phaseOpts({ skipGates: 'all', suiteGates, validateCommand: 'true' }));
    assert.ok(plan.length > 0);
    assert.ok(plan.every(g => g.skipped));
  });

  test('skipGates: selective by name', () => {
    const plan = buildGatePlan(phaseOpts({ skipGates: ['agent-ready'], suiteGates }));
    const byName = new Map(plan.map(g => [g.name, g.skipped]));
    assert.equal(byName.get('base-url'), false);
    assert.equal(byName.get('api-server'), false);
    assert.equal(byName.get('agent-ready'), true);
  });
});

// ===========================================================================
// 3. runGatePhase — evaluation, short-circuit, watchdog, evidence
// ===========================================================================

describe('runGatePhase', () => {
  test('implicit gate passes on ANY response (404 from a live server is healthy)', async () => {
    // baseUrl root has no route — server answers 404 — still a pass.
    const plan = buildGatePlan(phaseOpts());
    const phase = await runGatePhase(plan, phaseOpts());
    assert.equal(phase.halted, false);
    assert.equal(phase.outcomes[0].status, 'passed');
    assert.ok(phase.outcomes[0].detail?.includes('404'));
  });

  test('implicit gate on a dead port fails classified as refused and halts', async () => {
    const opts = phaseOpts({ baseUrl: `http://127.0.0.1:${deadPort}` });
    const plan = buildGatePlan(opts);
    const phase = await runGatePhase(plan, opts);
    assert.equal(phase.halted, true);
    assert.equal(phase.halt?.gate, 'base-url');
    assert.equal(phase.outcomes[0].status, 'failed');
    assert.equal(phase.outcomes[0].reason, 'connection refused');
  });

  test('probe gate: expect_status match passes; mismatch fails with expected named', async () => {
    const gates: GateDefinition[] = [
      { name: 'health', probe: { path: '/health', expect_status: 200, timeout_seconds: 2 } },
      { name: 'wrong-expect', probe: { path: '/health', expect_status: 418, timeout_seconds: 2 } },
    ];
    const opts = phaseOpts({ implicitBaseUrlGate: false, suiteGates: gates });
    const plan = buildGatePlan(opts);
    const phase = await runGatePhase(plan, opts);

    const health = phase.outcomes.find(o => o.name === 'health')!;
    const wrong = phase.outcomes.find(o => o.name === 'wrong-expect')!;

    assert.equal(health.status, 'passed');
    assert.equal(wrong.status, 'failed');
    assert.equal(wrong.reason, 'status 200, expected 418');
    // Short-circuit: the halt on wrong-expect stopped nothing after it
    assert.equal(phase.halted, true);
    assert.equal(phase.halt?.gate, 'wrong-expect');
  });

  test('probe gate interpolates ${VARS} from env', async () => {
    const gates: GateDefinition[] = [
      { name: 'interpolated', probe: { url: 'http://127.0.0.1:${GATES_PORT}/health', expect_status: 200, timeout_seconds: 2 } },
    ];
    const opts = phaseOpts({
      implicitBaseUrlGate: false,
      suiteGates: gates,
      env: { GATES_PORT: String(livePort) },
    });
    const plan = buildGatePlan(opts);
    const phase = await runGatePhase(plan, opts);
    assert.equal(phase.outcomes[0].status, 'passed');
  });

  test('check gate: passing script passes; assert failure fails with reason', async () => {
    const gates: GateDefinition[] = [
      { name: 'ok-check', check: 'ctx.log("gate ran"); ctx.assert(1 + 1 === 2, "math broke");' },
      { name: 'bad-check', check: 'ctx.assert(false, "deliberate gate failure");' },
    ];
    const opts = phaseOpts({ implicitBaseUrlGate: false, suiteGates: gates });
    const plan = buildGatePlan(opts);
    const phase = await runGatePhase(plan, opts);

    const ok = phase.outcomes.find(o => o.name === 'ok-check')!;
    const bad = phase.outcomes.find(o => o.name === 'bad-check')!;

    assert.equal(ok.status, 'passed');
    assert.equal(bad.status, 'failed');
    assert.ok(bad.reason?.includes('deliberate gate failure'));
  });

  test('watchdog: a hanging check script trips a NAMED failure — never silent', async () => {
    const gates: GateDefinition[] = [
      { name: 'hangs', check: 'await new Promise(() => {});', timeout_seconds: 0.3, on_fail: 'halt' },
      { name: 'never-reached', check: 'ctx.assert(true);' },
    ];
    const opts = phaseOpts({ implicitBaseUrlGate: false, suiteGates: gates });
    const plan = buildGatePlan(opts);
    const phase = await runGatePhase(plan, opts);

    const hangs = phase.outcomes.find(o => o.name === 'hangs')!;
    assert.equal(hangs.status, 'failed');
    assert.equal(
      hangs.reason,
      "gate 'hangs' exceeded timeout_seconds: 0.3 — watchdog tripped, gate marked failed",
    );

    // Short-circuit: the next gate was never evaluated
    const never = phase.outcomes.find(o => o.name === 'never-reached')!;
    assert.equal(never.status, 'skipped');
    assert.ok(never.reason?.includes("halted by gate 'hangs'"));
    assert.equal(phase.halted, true);
  });

  test('warn gate: failure marks warned, phase continues to the next gate', async () => {
    const gates: GateDefinition[] = [
      { name: 'soft', check: 'ctx.assert(false, "degraded but meaningful");', on_fail: 'warn' },
      { name: 'after-warn', probe: { path: '/health', expect_status: 200 } },
    ];
    const opts = phaseOpts({ implicitBaseUrlGate: false, suiteGates: gates });
    const plan = buildGatePlan(opts);
    const phase = await runGatePhase(plan, opts);

    const soft = phase.outcomes.find(o => o.name === 'soft')!;
    const after = phase.outcomes.find(o => o.name === 'after-warn')!;

    assert.equal(soft.status, 'warned');
    assert.equal(phase.halted, false);
    assert.equal(after.status, 'passed'); // evaluation continued
  });

  test('validate gate: exit 0 passes; non-zero halts with exit code named', async () => {
    const passOpts = phaseOpts({ implicitBaseUrlGate: false, validateCommand: 'true' });
    const passPhase = await runGatePhase(buildGatePlan(passOpts), passOpts);
    assert.equal(passPhase.outcomes[0].status, 'passed');
    assert.equal(passPhase.halted, false);

    const failOpts = phaseOpts({ implicitBaseUrlGate: false, validateCommand: 'echo boom >&2 && exit 3' });
    const failPhase = await runGatePhase(buildGatePlan(failOpts), failOpts);
    assert.equal(failPhase.outcomes[0].status, 'failed');
    assert.ok(failPhase.outcomes[0].reason?.includes('exited 3'));
    assert.ok(failPhase.outcomes[0].reason?.includes('boom'));
    assert.equal(failPhase.halted, true);
    assert.equal(failPhase.halt?.gate, 'validate');
  });

  test('evidence logs: one per evaluated gate, auth headers REDACTED, transport reason present', async () => {
    const gatesDir = join(tmpRoot, 'runs', 'evidence-test', 'gates');
    const gates: GateDefinition[] = [
      {
        name: 'authed-probe',
        probe: {
          path: '/health',
          headers: { Authorization: 'Bearer tok_secret_gates_123' },
          expect_status: 200,
        },
        hint: 'check the token',
      },
    ];
    const opts = phaseOpts({
      implicitBaseUrlGate: false,
      suiteGates: gates,
      gatesDir,
      // probe request carries the token → evidence must not
    });
    const phase = await runGatePhase(buildGatePlan(opts), opts);

    const evidencePath = phase.outcomes[0].evidencePath!;
    assert.ok(existsSync(evidencePath), 'evidence log written');
    const content = readFileSync(evidencePath, 'utf8');
    assert.ok(content.includes('Authorization: [REDACTED]'), 'auth header redacted');
    assert.ok(!content.includes('tok_secret_gates_123'), 'raw token never lands in runs/');
    assert.ok(content.includes('HINT: check the token'));
  });

  test('dead-port probe evidence log contains the classified transport failure', async () => {
    const gatesDir = join(tmpRoot, 'runs', 'evidence-dead', 'gates');
    const gates: GateDefinition[] = [
      { name: 'dead-probe', probe: { url: `http://127.0.0.1:${deadPort}/x`, expect_status: 200, timeout_seconds: 2 } },
    ];
    const opts = phaseOpts({ implicitBaseUrlGate: false, suiteGates: gates, gatesDir });
    const phase = await runGatePhase(buildGatePlan(opts), opts);
    const content = readFileSync(phase.outcomes[0].evidencePath!, 'utf8');
    assert.ok(content.includes('connection refused'));
  });
});

// ===========================================================================
// 4. buildBlockedResults — would-have-run accounting
// ===========================================================================

describe('buildBlockedResults', () => {
  let repo: { cwd: string; cleanup: () => void };

  before(() => {
    const cwd = mkdtempSync(join(tmpdir(), 'shogun-blocked-'));
    mkdirSync(join(cwd, 'tests', 'collections', 'agents'), { recursive: true });
    mkdirSync(join(cwd, 'tests', 'collections', 'graph'), { recursive: true });
    writeFileSync(join(cwd, 'tests', 'collections', 'agents', '_collection.yaml'), yaml.dump({ name: 'agents' }));
    writeFileSync(join(cwd, 'tests', 'collections', 'graph', '_collection.yaml'), yaml.dump({ name: 'graph', tags: ['slow'] }));
    const mkTest = (collection: string, name: string, tags?: string[]) => {
      writeFileSync(
        join(cwd, 'tests', 'collections', collection, `${name}.yaml`),
        yaml.dump({ name, request: { method: 'GET', path: '/health' }, response: { status: 200 }, ...(tags ? { tags } : {}) }),
      );
    };
    mkTest('agents', 'get-agents');
    mkTest('agents', 'get-agent-by-id');
    mkTest('graph', 'get-graph', ['fast']);
    mkTest('graph', 'get-slow-graph', ['slow']);
    repo = { cwd, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
  });

  after(() => repo.cleanup());

  test('marks every test in the plan blocked, with gate named', () => {
    const config = loadConfig(repo.cwd);
    const blocked = buildBlockedResults(['agents', 'graph'], {}, {}, config, repo.cwd, 'model-server-spark');
    assert.equal(blocked.length, 4);
    for (const { result } of blocked) {
      assert.equal(result.status, 'blocked');
      assert.equal(result.blockedByGate, 'model-server-spark');
      assert.ok(result.error?.includes("Gate 'model-server-spark' halted"));
    }
  });

  test('respects test-level tag filtering (same semantics as the run loop)', () => {
    const config = loadConfig(repo.cwd);
    const blocked = buildBlockedResults(['agents', 'graph'], { tags: ['slow'] }, {}, config, repo.cwd, 'g');
    assert.deepEqual(
      blocked.map(b => b.result.name).sort(),
      ['get-slow-graph'],
    );
  });

  test('a collection that cannot load is skipped, not fatal', () => {
    const config = loadConfig(repo.cwd);
    const blocked = buildBlockedResults(['no-such-collection'], {}, {}, config, repo.cwd, 'g');
    assert.equal(blocked.length, 0);
  });
});

// ===========================================================================
// 5. mapExitCode — 0 / 1 / 2
// ===========================================================================

describe('mapExitCode', () => {
  const summary = (fields: Partial<RunSummary>): RunSummary => ({
    runId: 'x', env: 'local', startedAt: '', finishedAt: '', durationMs: 0,
    total: 0, passed: 0, failed: 0, needsBaseline: 0, dependencyFailed: 0,
    results: [],
    ...fields,
  });

  test('clean pass → 0', () => {
    assert.equal(mapExitCode(summary({ passed: 3, total: 3 })), 0);
  });

  test('test failures → 1', () => {
    assert.equal(mapExitCode(summary({ failed: 2, passed: 1, total: 3 })), 1);
  });

  test('BUG FIX: dependency_failed-only runs → 1 (previously exited 0)', () => {
    assert.equal(mapExitCode(summary({ dependencyFailed: 5, total: 5 })), 1);
  });

  test('gate halt → 2 — even with zero executed tests', () => {
    assert.equal(mapExitCode(summary({ blocked: 798, gateHalt: { gate: 'spark', message: 'refused' } })), 2);
  });

  test('gate halt wins over test failures (halt runs have zero executed anyway)', () => {
    assert.equal(
      mapExitCode(summary({ failed: 3, gateHalt: { gate: 'spark', message: 'refused' } })),
      2,
    );
  });
});

// ===========================================================================
// 6. RunLogger — blocked accounting, run.txt, zero per-test logs
// ===========================================================================

describe('RunLogger — gated abort accounting', () => {
  test('blocked results: counted separately, excluded from total, no log files, run.txt tells the story', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'shogun-gatedrun-'));
    writeFileSync(join(cwd, 'shogun.config.yaml'), yaml.dump({ version: 1 }));
    const runsDir = join(cwd, 'runs');
    const config = loadConfig(cwd);

    const logger = new RunLogger(config, cwd);

    for (const name of ['t1', 't2', 't3']) {
      const result: TestResult = {
        name,
        file: `tests/${name}.yaml`,
        status: 'blocked',
        durationMs: 0,
        assertions: {},
        error: "Gate 'spark' halted the run before any test executed",
        blockedByGate: 'spark',
      };
      logger.recordTest(result, 'agents');
    }

    logger.recordGates(
      [{ name: 'spark', kind: 'probe', status: 'failed', onFail: 'halt', durationMs: 5000, reason: 'connection refused', hint: 'restore spark' }],
      { gate: 'spark', message: 'connection refused', hint: 'restore spark' },
    );

    const summary = logger.finalize({ env: 'local', baseUrl: 'http://x' });

    assert.equal(summary.blocked, 3);
    assert.equal(summary.total, 0); // executed tests only
    assert.equal(summary.gateHalt?.gate, 'spark');
    assert.equal(summary.gates?.length, 1);

    // ZERO per-test .log files on a gated abort — the requestor's tooling
    // reads blocked-run accounting from run.json / run.txt instead.
    const files = readdirSync(runsDir).flatMap(d =>
      readdirSync(join(runsDir, d)).map(f => join(runsDir, d, f)),
    );
    assert.ok(files.every(f => !f.endsWith('.log') || f.includes('gates')), 'no per-test logs');

    const runTxt = readFileSync(join(runsDir, summary.runId, 'run.txt'), 'utf8');
    assert.ok(runTxt.includes("HALT: gate 'spark' failed — 3 blocked, 0 executed"));
    assert.ok(runTxt.includes('HINT: restore spark'));
    assert.ok(runTxt.includes('BLOCKED'));
    assert.ok(runTxt.includes('Blocked: 3'));

    rmSync(cwd, { recursive: true, force: true });
  });
});

// ===========================================================================
// 7. End-to-end — runTests with a gated suite
// ===========================================================================

describe('runTests — gates end-to-end', () => {
  let repo: { cwd: string; cleanup: () => void };

  before(() => {
    const cwd = mkdtempSync(join(tmpdir(), 'shogun-e2e-gates-'));
    mkdirSync(join(cwd, 'tests', 'collections', 'agents'), { recursive: true });
    mkdirSync(join(cwd, 'tests', 'suites'), { recursive: true });
    mkdirSync(join(cwd, 'envs'), { recursive: true });
    writeFileSync(join(cwd, 'shogun.config.yaml'), yaml.dump({
      version: 1,
      defaults: { timeout: 5 },
    }));
    writeFileSync(join(cwd, 'envs', 'local.env'), `BASE_URL=http://127.0.0.1:${livePort}\n`);
    writeFileSync(
      join(cwd, 'tests', 'collections', 'agents', '_collection.yaml'),
      yaml.dump({ name: 'agents' }),
    );
    writeFileSync(
      join(cwd, 'tests', 'collections', 'agents', 'get-health.yaml'),
      yaml.dump({
        name: 'get-health',
        request: { method: 'GET', path: '/health' },
        response: { status: 200 },
      }),
    );
    writeFileSync(
      join(cwd, 'tests', 'suites', 'smoke.yaml'),
      yaml.dump({
        name: 'smoke',
        collections: ['agents'],
        gates: [
          {
            name: 'spark',
            description: 'LLM backend',
            probe: { url: `http://127.0.0.1:${deadPort}/v1/models`, expect_status: 200, timeout_seconds: 2 },
            on_fail: 'halt',
            hint: 'spark is down — restore before testing',
          },
        ],
      }),
    );
    repo = { cwd, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
  });

  after(() => repo.cleanup());

  test('halting gate: summary.gateHalt set, all tests blocked, exit code 2, evidence log written', async () => {
    const summary = await runTests({ suite: 'smoke', env: 'local', cwd: repo.cwd });

    assert.equal(summary.gateHalt?.gate, 'spark');
    assert.equal(summary.gateHalt?.hint, 'spark is down — restore before testing');
    assert.equal(summary.blocked, 1);
    assert.equal(summary.total, 0);
    assert.equal(summary.passed, 0);
    assert.equal(mapExitCode(summary), 2);

    const blockedResult = summary.results.find(r => r.status === 'blocked');
    assert.ok(blockedResult);
    assert.equal(blockedResult.blockedByGate, 'spark');

    // Evidence log for the failed gate
    const gatesDir = join(repo.cwd, 'runs', summary.runId, 'gates');
    const evidence = readdirSync(gatesDir).map(f => readFileSync(join(gatesDir, f), 'utf8')).join('');
    assert.ok(evidence.includes('connection refused'));
    assert.ok(evidence.includes('HINT: spark is down'));
  });

  test('passing gates: suite runs normally — zero behavior change (backward compat)', async () => {
    // Rewrite the suite gate to point at the live server
    writeFileSync(
      join(repo.cwd, 'tests', 'suites', 'smoke.yaml'),
      yaml.dump({
        name: 'smoke',
        collections: ['agents'],
        gates: [
          { name: 'spark', probe: { path: '/health', expect_status: 200, timeout_seconds: 2 } },
        ],
      }),
    );

    const summary = await runTests({ suite: 'smoke', env: 'local', cwd: repo.cwd });

    assert.equal(summary.gateHalt, undefined);
    assert.equal(summary.blocked, 0);
    assert.equal(summary.total, 1);
    assert.equal(summary.passed, 1);
    assert.equal(mapExitCode(summary), 0);
    assert.equal(summary.gates?.filter(g => g.status === 'passed').length, 2); // base-url + spark
  });

  test('--gates-only: gates evaluated, zero tests executed, exit 0 on pass', async () => {
    const summary = await runTests({ suite: 'smoke', env: 'local', cwd: repo.cwd, gatesOnly: true });
    assert.equal(summary.gatesOnly, true);
    assert.equal(summary.total, 0);
    assert.equal(summary.results.length, 0);
    assert.equal(mapExitCode(summary), 0);
  });

  test('--gates-only on a halting gate: exit 2, zero blocked (nothing was about to run in this mode)', async () => {
    writeFileSync(
      join(repo.cwd, 'tests', 'suites', 'smoke.yaml'),
      yaml.dump({
        name: 'smoke',
        collections: ['agents'],
        gates: [
          { name: 'spark', probe: { url: `http://127.0.0.1:${deadPort}/v1/models`, expect_status: 200, timeout_seconds: 2 } },
        ],
      }),
    );
    const summary = await runTests({ suite: 'smoke', env: 'local', cwd: repo.cwd, gatesOnly: true });
    assert.equal(summary.gateHalt?.gate, 'spark');
    assert.equal(mapExitCode(summary), 2);
    assert.equal(summary.total, 0);
    // Gates-only never intended to run tests — nothing "would have run",
    // so there is no blocked accounting (zero test results, period).
    assert.equal(summary.results.length, 0);
    assert.equal(summary.blocked, 0);
  });

  test('--skip-gates selective: named gate skipped loudly, run proceeds', async () => {
    writeFileSync(
      join(repo.cwd, 'tests', 'suites', 'smoke.yaml'),
      yaml.dump({
        name: 'smoke',
        collections: ['agents'],
        gates: [
          { name: 'spark', probe: { url: `http://127.0.0.1:${deadPort}/v1/models`, expect_status: 200, timeout_seconds: 2 } },
        ],
      }),
    );
    const summary = await runTests({ suite: 'smoke', env: 'local', cwd: repo.cwd, skipGates: ['spark'] });

    assert.equal(summary.gateHalt, undefined);
    assert.equal(summary.total, 1);
    assert.equal(summary.passed, 1);
    const spark = summary.gates?.find(g => g.name === 'spark');
    assert.equal(spark?.status, 'skipped');
    assert.equal(mapExitCode(summary), 0);
  });

  test('legacy validate failure: folded into gates — halts with exit 2, named accounting', async () => {
    writeFileSync(
      join(repo.cwd, 'tests', 'suites', 'smoke.yaml'),
      yaml.dump({
        name: 'smoke',
        collections: ['agents'],
        validate: 'exit 7',
      }),
    );
    const summary = await runTests({ suite: 'smoke', env: 'local', cwd: repo.cwd });

    assert.equal(summary.gateHalt?.gate, 'validate');
    assert.equal(summary.blocked, 1);
    assert.equal(summary.total, 0);
    assert.equal(mapExitCode(summary), 2);
    const validateOutcome = summary.gates?.find(g => g.name === 'validate');
    assert.equal(validateOutcome?.status, 'failed');
    assert.ok(validateOutcome?.reason?.includes('exited 7'));
  });
});

// ===========================================================================
// 8. Suite schema — gates parse, malformed gates reject
// ===========================================================================

describe('SuiteSchema — gates', () => {
  let repo: { cwd: string; cleanup: () => void };

  before(() => {
    const cwd = mkdtempSync(join(tmpdir(), 'shogun-suite-schema-'));
    mkdirSync(join(cwd, 'tests', 'suites'), { recursive: true });
    repo = { cwd, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
  });

  after(() => repo.cleanup());

  function writeSuite(name: string, data: Record<string, unknown>): void {
    writeFileSync(join(repo.cwd, 'tests', 'suites', `${name}.yaml`), yaml.dump(data));
  }

  test('valid gates (probe + check) parse', () => {
    writeSuite('valid', {
      name: 'valid',
      collections: ['agents'],
      gates: [
        { name: 'api-server', probe: { path: '/health', expect_status: 200 }, hint: 'restart it' },
        { name: 'agent-ready', check: 'ctx.assert(true);', timeout_seconds: 90, on_fail: 'warn' },
      ],
    });
    const suite = loadSuite('valid', loadConfig(repo.cwd), repo.cwd);
    assert.equal(suite.gates?.length, 2);
    assert.equal(suite.gates![1].on_fail, 'warn');
    assert.equal(suite.gates![1].timeout_seconds, 90);
  });

  test('gate with BOTH probe and check rejects', () => {
    writeSuite('both', {
      name: 'both',
      collections: [],
      gates: [{ name: 'bad', probe: { path: '/x', expect_status: 200 }, check: 'ctx.assert(true);' }],
    });
    assert.throws(() => loadSuite('both', loadConfig(repo.cwd), repo.cwd), /exactly one/);
  });

  test('gate with NEITHER probe nor check rejects', () => {
    writeSuite('neither', {
      name: 'neither',
      collections: [],
      gates: [{ name: 'empty' }],
    });
    assert.throws(() => loadSuite('neither', loadConfig(repo.cwd), repo.cwd), /exactly one/);
  });

  test('probe without expect_status rejects (explicit declarations)', () => {
    writeSuite('noexpect', {
      name: 'noexpect',
      collections: [],
      gates: [{ name: 'vague', probe: { path: '/x' } }],
    });
    assert.throws(() => loadSuite('noexpect', loadConfig(repo.cwd), repo.cwd));
  });
});
