/**
 * src/tests/test-timeout.test.ts
 *
 * #175: test/collection `timeout:` must actually reach the request layer.
 *
 * Before #175 a top-level `timeout:` in a test YAML or in _collection.yaml
 * was accepted by zod (unknown keys are stripped silently) and then dropped —
 * a test "relying" on it only passed by luck under the 10s HTTP default.
 * These tests pin the full precedence plumbed through resolveRequestTimeout()
 * in runner.ts:
 *
 *   test `timeout:` > collection `timeout:` > env TIMEOUT > config default
 *
 * - Schema/persistence: loadTestFile()/loadCollection() keep `timeout`
 *   (the silent-strip regression) and reject non-positive values.
 * - End-to-end (real unix backend, real loopback server): a test with
 *   `timeout: 1` against a 3s endpoint dies at ~1s — not at the server's
 *   3s, not at the 10s default. Collection default and precedence variants
 *   are proven the same way, by which side wins.
 * - Agent path: mock backend captures the resolved timeout handed to
 *   executeRequest (fallback 300 when nothing is set).
 *
 * The SQL chain (sql.timeout ?? test.timeout ?? connConfig.timeout ??
 * collectionTimeout ?? defaults ?? 30) mirrors the same resolution for
 * batch execution; it is not exercised live here (no DB driver in this
 * suite) — precedence is compile-checked and matches the paths above.
 *
 * Run with:
 *   npx tsx --test src/tests/test-timeout.test.ts
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as http from 'node:http';
import * as net from 'node:net';
import * as yaml from 'js-yaml';
import { loadTestFile, loadCollection, loadConfig, TestDefinitionSchema } from '../loader.js';
import { runTests, runAgentTest } from '../runner.js';
import { setActiveBackend, getActiveBackend } from '../backend-global.js';
import { UnixBackend } from '../backends/unix-backend.js';
import type { BackendExecutor, ExecutorOptions } from '../backend-interface.js';
import type {
  ShogunRequest, ShogunResponse, TestDefinition, EnvVars,
  ShogunConfig, SessionState,
} from '../types.js';
import { RunLogger } from '../logger.js';

// ---------------------------------------------------------------------------
// Temp repo scaffolding (config + envs + tests/collections layout)
// ---------------------------------------------------------------------------

interface TmpRepo { cwd: string; cleanup: () => void }

function makeTmpRepo(baseUrl: string, envLines: string[] = []): TmpRepo {
  const cwd = mkdtempSync(join(tmpdir(), 'shogun-timeout-'));
  mkdirSync(join(cwd, 'tests', 'collections'), { recursive: true });
  mkdirSync(join(cwd, 'envs'), { recursive: true });
  mkdirSync(join(cwd, 'runs'), { recursive: true });
  writeFileSync(join(cwd, 'envs', 'local.env'), `BASE_URL=${baseUrl}\n${envLines.join('\n')}\n`);
  writeFileSync(join(cwd, 'shogun.config.yaml'), yaml.dump({
    version: 1,
    defaults: { timeout: 10 },
  }));
  return { cwd, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
}

function makeCollectionDir(cwd: string, name: string, definition?: Record<string, unknown>): string {
  const dir = join(cwd, 'tests', 'collections', name);
  mkdirSync(dir, { recursive: true });
  if (definition) writeFileSync(join(dir, '_collection.yaml'), yaml.dump(definition));
  return dir;
}

function writeTestYaml(dir: string, filename: string, data: Record<string, unknown>): string {
  const path = join(dir, filename);
  writeFileSync(path, yaml.dump(data));
  return path;
}

function slowTest(name: string, path: string, timeout?: number): Record<string, unknown> {
  return {
    name,
    request: { method: 'GET', path },
    response: { status: 200 },
    ...(timeout !== undefined ? { timeout } : {}),
  };
}

// ---------------------------------------------------------------------------
// Loopback server: /slow holds the response `delayMs`; anything else answers
// immediately. Delay timers are unref'd so a curl --max-time abort can't hold
// the test process open, and response errors (client gone mid-delay) are
// swallowed — the abort is the point of the test.
// ---------------------------------------------------------------------------

const servers: http.Server[] = [];

function startServer(delayMs: number): Promise<number> {
  const server = http.createServer((req, res) => {
    res.on('error', () => { /* client aborted mid-delay — expected */ });
    const respond = () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    };
    if (req.url === '/slow') {
      setTimeout(respond, delayMs).unref();
      return;
    }
    respond();
  });
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as net.AddressInfo).port);
    });
  });
}

after(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => {
    s.close(() => resolve());
    (s as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
  })));
});

// ---------------------------------------------------------------------------
// 1. Schema — `timeout` survives parsing (the #175 silent-strip regression)
// ---------------------------------------------------------------------------

describe('#175 schema — timeout is parsed, not stripped', () => {
  test('loadTestFile keeps a top-level timeout (seconds)', () => {
    const { cwd, cleanup } = makeTmpRepo('http://127.0.0.1:1');
    const dir = makeCollectionDir(cwd, 'httpbin');
    const file = writeTestYaml(dir, 'slow.yaml', slowTest('slow', '/slow', 2));
    const def = loadTestFile(file, {});
    assert.equal(def.timeout, 2);
    cleanup();
  });

  test('loadTestFile without timeout stays undefined (backward compat)', () => {
    const { cwd, cleanup } = makeTmpRepo('http://127.0.0.1:1');
    const dir = makeCollectionDir(cwd, 'httpbin');
    const file = writeTestYaml(dir, 'fast.yaml', slowTest('fast', '/'));
    const def = loadTestFile(file, {});
    assert.equal(def.timeout, undefined);
    cleanup();
  });

  test('TestDefinitionSchema rejects non-positive / non-numeric timeout', () => {
    const base = { name: 'x', request: { method: 'GET', path: '/' }, response: { status: 200 } };
    for (const bad of [0, -1, '2']) {
      const parsed = TestDefinitionSchema.safeParse({ ...base, timeout: bad });
      assert.equal(parsed.success, false, `timeout: ${JSON.stringify(bad)} must be rejected`);
    }
  });

  test('TestDefinitionSchema accepts fractional timeout (curl --max-time takes seconds)', () => {
    const parsed = TestDefinitionSchema.safeParse({
      name: 'x',
      request: { method: 'GET', path: '/' },
      response: { status: 200 },
      timeout: 2.5,
    });
    assert.equal(parsed.success, true);
    if (parsed.success) assert.equal((parsed.data as TestDefinition).timeout, 2.5);
  });

  test('loadCollection keeps _collection.yaml timeout as default for its tests', () => {
    const { cwd, cleanup } = makeTmpRepo('http://127.0.0.1:1');
    makeCollectionDir(cwd, 'agents', { name: 'Agents', timeout: 5 });
    const config = loadConfig(cwd);
    const { definition } = loadCollection('agents', config, cwd);
    assert.equal(definition.timeout, 5);
    cleanup();
  });

  test('loadCollection without timeout stays undefined (backward compat)', () => {
    const { cwd, cleanup } = makeTmpRepo('http://127.0.0.1:1');
    makeCollectionDir(cwd, 'plain', { name: 'Plain' });
    const config = loadConfig(cwd);
    const { definition } = loadCollection('plain', config, cwd);
    assert.equal(definition.timeout, undefined);
    cleanup();
  });
});

// ---------------------------------------------------------------------------
// 2. End-to-end — real unix backend + real loopback server.
//    A cut at ~1s proves the test/collection value reached curl --max-time;
//    a pass after a long delay proves it did NOT cut early.
// ---------------------------------------------------------------------------

describe('#175 e2e — timeout reaches curl --max-time', () => {
  // The runner resolves the backend through the global (executor →
  // getActiveBackend), which only index.ts initializes in production.
  // Install the REAL unix backend for these tests — the point is proving
  // `timeout:` reaches curl --max-time end-to-end, not mocking the layer
  // that applies it.
  let savedBackend: BackendExecutor | null = null;

  before(() => {
    try {
      savedBackend = getActiveBackend();
    } catch {
      savedBackend = null;
    }
    setActiveBackend(new UnixBackend());
  });

  after(() => {
    if (savedBackend) setActiveBackend(savedBackend);
  });

  test('test timeout: 1 cuts a 3s endpoint at ~1s (not 3s, not the 10s default)', async () => {
    const port = await startServer(3000);
    const { cwd, cleanup } = makeTmpRepo(`http://127.0.0.1:${port}`);
    const dir = makeCollectionDir(cwd, 'slowc');
    writeTestYaml(dir, 'cut-me.yaml', slowTest('cut-me', '/slow', 1));

    const summary = await runTests({ cwd, collection: 'slowc', format: 'json' });
    assert.equal(summary.total, 1);
    assert.equal(summary.failed, 1);
    const result = summary.results[0];
    assert.equal(result.status, 'failed');
    assert.match(result.error ?? '', /transport failure/i);
    assert.match(result.error ?? '', /28|timed out|timeout/i);
    assert.ok(result.durationMs > 700, `expected a real request first, took ${result.durationMs}ms`);
    assert.ok(result.durationMs < 2600, `expected cut ~1s, took ${result.durationMs}ms`);
    cleanup();
  });

  test('no timeout keys → default lets a 2s endpoint pass (unchanged behavior)', async () => {
    const port = await startServer(2000);
    const { cwd, cleanup } = makeTmpRepo(`http://127.0.0.1:${port}`);
    const dir = makeCollectionDir(cwd, 'defaultc');
    writeTestYaml(dir, 'wait-it-out.yaml', slowTest('wait-it-out', '/slow'));

    const summary = await runTests({ cwd, collection: 'defaultc', format: 'json' });
    assert.equal(summary.passed, 1);
    assert.equal(summary.failed, 0);
    const result = summary.results[0];
    assert.equal(result.status, 'passed');
    // The request really waited out the 2s delay — the default did not shrink.
    assert.ok(result.durationMs >= 1700, `expected ~2s wait, took ${result.durationMs}ms`);
    cleanup();
  });

  test('collection timeout: 1 applies to tests without their own timeout', async () => {
    const port = await startServer(3000);
    const { cwd, cleanup } = makeTmpRepo(`http://127.0.0.1:${port}`);
    makeCollectionDir(cwd, 'colto', { name: 'colto', timeout: 1 });
    const dir = makeCollectionDir(cwd, 'colto');
    writeTestYaml(dir, 'inherit.yaml', slowTest('inherit', '/slow'));

    const summary = await runTests({ cwd, collection: 'colto', format: 'json' });
    assert.equal(summary.failed, 1);
    const result = summary.results[0];
    assert.match(result.error ?? '', /transport failure/i);
    assert.ok(result.durationMs < 2600, `collection default should cut ~1s, took ${result.durationMs}ms`);
    cleanup();
  });

  test('test timeout beats collection default (test 1 vs collection 8, 3s endpoint)', async () => {
    const port = await startServer(3000);
    const { cwd, cleanup } = makeTmpRepo(`http://127.0.0.1:${port}`);
    makeCollectionDir(cwd, 'prec', { name: 'prec', timeout: 8 });
    const dir = makeCollectionDir(cwd, 'prec');
    writeTestYaml(dir, 'mine.yaml', slowTest('mine', '/slow', 1));

    const summary = await runTests({ cwd, collection: 'prec', format: 'json' });
    assert.equal(summary.failed, 1);
    const result = summary.results[0];
    // If the collection's 8s had won, the request would complete at 3s → pass.
    assert.match(result.error ?? '', /transport failure/i);
    assert.ok(result.durationMs < 2600, `test timeout must beat collection default, took ${result.durationMs}ms`);
    cleanup();
  });

  test('test timeout beats env TIMEOUT (test 2 vs env 1, 1.5s endpoint)', async () => {
    const port = await startServer(1500);
    const { cwd, cleanup } = makeTmpRepo(`http://127.0.0.1:${port}`, ['TIMEOUT=1']);
    const dir = makeCollectionDir(cwd, 'envprec');
    writeTestYaml(dir, 'win.yaml', slowTest('win', '/slow', 2));

    const summary = await runTests({ cwd, collection: 'envprec', format: 'json' });
    assert.equal(
      summary.failed, 0,
      `env TIMEOUT=1 must not override explicit test timeout: ${summary.results[0]?.error ?? ''}`,
    );
    assert.equal(summary.passed, 1);
    const result = summary.results[0];
    assert.equal(result.status, 'passed');
    assert.ok(result.durationMs >= 1200, `expected the 1.5s response to land, took ${result.durationMs}ms`);
    cleanup();
  });

  test('env TIMEOUT still applies when test/collection set nothing (legacy path intact)', async () => {
    const port = await startServer(3000);
    const { cwd, cleanup } = makeTmpRepo(`http://127.0.0.1:${port}`, ['TIMEOUT=1']);
    const dir = makeCollectionDir(cwd, 'envonly');
    writeTestYaml(dir, 'legacy.yaml', slowTest('legacy', '/slow'));

    const summary = await runTests({ cwd, collection: 'envonly', format: 'json' });
    assert.equal(summary.failed, 1);
    const result = summary.results[0];
    assert.match(result.error ?? '', /transport failure/i);
    assert.ok(result.durationMs < 2600, `env TIMEOUT=1 should cut ~1s, took ${result.durationMs}ms`);
    cleanup();
  });
});

// ---------------------------------------------------------------------------
// 3. Agent path — mock backend captures the resolved timeout (fallback 300)
// ---------------------------------------------------------------------------

interface CapturedCall { req: ShogunRequest; env: EnvVars; opts: ExecutorOptions | undefined }

let captured: CapturedCall[] = [];

const captureBackend: BackendExecutor = {
  name: 'unix',
  async executeRequest(req: ShogunRequest, env: EnvVars, opts?: ExecutorOptions): Promise<ShogunResponse> {
    captured.push({ req, env, opts });
    const body = JSON.stringify({ choices: [{ message: { role: 'assistant', content: '4' } }] });
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body,
      raw: body,
      curlMs: 5,
      duration: 5,
    };
  },
  async runJsonQuery() { return { passed: true }; },
  async runShapeAssertions() { return []; },
  async normalizeJson(json: string) { return json; },
  async runDiff() { return ''; },
  async checkDependencies() { return []; },
};

describe('#175 agent path — resolveRequestTimeout, fallback 300', () => {
  let savedBackend: BackendExecutor | null = null;
  let cwd: string;
  let cleanup: () => void;

  before(() => {
    try {
      savedBackend = getActiveBackend();
    } catch {
      savedBackend = null;
    }
    setActiveBackend(captureBackend);
    ({ cwd, cleanup } = makeTmpRepo('http://127.0.0.1:9'));
  });

  after(() => {
    if (savedBackend) setActiveBackend(savedBackend);
    cleanup();
  });

  function makeAgentTest(timeout?: number): TestDefinition {
    return {
      name: 'agent timeout probe',
      type: 'agent',
      agent: {
        endpoint: 'http://localhost:11434/v1/chat/completions',
        model: 'gpt-4',
        prompt: 'What is 2+2?',
      },
      expected: { description: 'returns 4' },
      ...(timeout !== undefined ? { timeout } : {}),
    };
  }

  function makeAgentOpts(overrides?: { env?: EnvVars; collectionTimeout?: number }): Parameters<typeof runAgentTest>[2] {
    const config: ShogunConfig = { version: 1, defaults: { timeout: 300 } };
    const session: SessionState = {
      testsRun: new Map(),
      collectionsSetup: new Set(),
      collectionsTornDown: new Set(),
      fixturesRun: new Set(),
    };
    return {
      env: overrides?.env ?? { BASE_URL: 'http://localhost:3000' },
      vars: {},
      baseUrl: 'http://localhost:3000',
      config,
      scriptsDir: join(cwd, 'scripts'),
      cwd,
      collectionsDir: join(cwd, 'tests', 'collections'),
      session,
      logger: new RunLogger(config, cwd),
      collectionTimeout: overrides?.collectionTimeout,
    };
  }

  test('test timeout reaches the agent endpoint request', async () => {
    captured = [];
    await runAgentTest(makeAgentTest(7), join(cwd, 'a.yaml'), makeAgentOpts());
    assert.equal(captured.length, 1);
    assert.equal(captured[0].opts?.timeout, 7);
  });

  test('collectionTimeout applies when the test sets none', async () => {
    captured = [];
    await runAgentTest(makeAgentTest(), join(cwd, 'a.yaml'), makeAgentOpts({ collectionTimeout: 9 }));
    assert.equal(captured.length, 1);
    assert.equal(captured[0].opts?.timeout, 9);
  });

  test('env TIMEOUT applies when test/collection set none', async () => {
    captured = [];
    await runAgentTest(
      makeAgentTest(),
      join(cwd, 'a.yaml'),
      makeAgentOpts({ env: { BASE_URL: 'http://localhost:3000', TIMEOUT: '12' } }),
    );
    assert.equal(captured.length, 1);
    assert.equal(captured[0].opts?.timeout, 12);
  });

  test('nothing set → 300s agent fallback', async () => {
    captured = [];
    await runAgentTest(makeAgentTest(), join(cwd, 'a.yaml'), makeAgentOpts());
    assert.equal(captured.length, 1);
    assert.equal(captured[0].opts?.timeout, 300);
  });

  test('test timeout beats env TIMEOUT on the agent path', async () => {
    captured = [];
    await runAgentTest(
      makeAgentTest(7),
      join(cwd, 'a.yaml'),
      makeAgentOpts({ env: { BASE_URL: 'http://localhost:3000', TIMEOUT: '12' } }),
    );
    assert.equal(captured.length, 1);
    assert.equal(captured[0].opts?.timeout, 7);
  });
});