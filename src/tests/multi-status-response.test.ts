/**
 * src/tests/multi-status-response.test.ts
 *
 * Unit tests for multi-status response declarations: `status: [200, 202]`.
 *
 * An array asserts ANY-OF membership (the test passes when the actual
 * status is any listed code); a bare number keeps exact-equality semantics.
 * Motivated by the shield test-repo's probe pin for POST /api/workspace/reload,
 * whose OpenAPI contract documents BOTH 200 (sync) and 202 (async) success
 * responses — a single-value declaration cannot express that contract.
 *
 * Covers:
 *   - loader schema: arrays accepted, empty/invalid/out-of-range/mixed rejected
 *   - asserter: membership pass/fail, single-value equality unchanged
 *
 * Run with:
 *   node --import tsx --test src/tests/multi-status-response.test.ts
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadTestFile } from '../loader.js';
import { runAssertions } from '../asserter.js';
import { setActiveBackend, getActiveBackend } from '../backend-global.js';
import type { BackendExecutor } from '../backend-interface.js';
import type { AssertContext, ShogunConfig, ShogunResponse, TestDefinition } from '../types.js';

/** Write a minimal test YAML with the given response block; returns its path. */
function writeTestYaml(responseYaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'shogun-multistatus-'));
  const file = join(dir, 'multi.yaml');
  writeFileSync(
    file,
    [
      'name: multi-status probe',
      'request:',
      '  method: POST',
      '  path: /api/workspace/reload',
      'response:',
      ...responseYaml.split('\n').map((l) => `  ${l}`),
      '',
    ].join('\n')
  );
  return file;
}

function makeCtx(status: TestDefinition['response']): {
  ctx: AssertContext;
  cleanup: () => void;
} {
  const file = writeTestYaml('status: 200');
  const test = loadTestFile(file, {}) as TestDefinition;
  test.response = status;
  return {
    ctx: {
      test,
      response: { status: 200, headers: {}, body: {}, raw: '', durationMs: 1, curlMs: 1 } as unknown as ShogunResponse,
      config: {} as unknown as ShogunConfig,
      cwd: tmpdir(),
    },
    cleanup: () => rmSync(join(file, '..'), { recursive: true, force: true }),
  };
}

describe('multi-status: loader schema', () => {
  const cases: Array<{ label: string; yaml: string; expect?: number[] }> = [
    { label: 'accepts array of codes', yaml: 'status: [200, 202]', expect: [200, 202] },
    { label: 'accepts single code (unchanged)', yaml: 'status: 200', expect: undefined },
  ];
  const bad: Array<{ label: string; yaml: string }> = [
    { label: 'rejects empty array', yaml: 'status: []' },
    { label: 'rejects out-of-range member', yaml: 'status: [200, 600]' },
    { label: 'rejects sub-100 member', yaml: 'status: [200, 99]' },
    { label: 'rejects non-integer member', yaml: 'status: [200, 20.5]' },
    { label: 'rejects mixed array', yaml: 'status: [200, "202"]' },
  ];

  for (const { label, yaml, expect } of cases) {
    test(label, () => {
      const file = writeTestYaml(yaml);
      try {
        const def = loadTestFile(file, {});
        if (expect) assert.deepEqual(def.response?.status, expect);
        else assert.equal(def.response?.status, 200);
      } finally {
        rmSync(join(file, '..'), { recursive: true, force: true });
      }
    });
  }

  for (const { label, yaml } of bad) {
    test(label, () => {
      const file = writeTestYaml(yaml);
      try {
        assert.throws(() => loadTestFile(file, {}), /status/i);
      } finally {
        rmSync(join(file, '..'), { recursive: true, force: true });
      }
    });
  }
});

describe('multi-status: asserter membership', () => {
  // Status-only assertions never touch backend methods, but runAssertions
  // resolves the active backend up front — install a stub (mirroring the
  // save/set/restore pattern from agent-commands.test.ts).
  let savedBackend: BackendExecutor | null = null;
  before(() => {
    try { savedBackend = getActiveBackend(); } catch { savedBackend = null; }
    setActiveBackend({} as BackendExecutor);
  });
  after(() => {
    if (savedBackend) setActiveBackend(savedBackend);
  });

  test('array: actual 200 passes', async () => {
    const { ctx, cleanup } = makeCtx({ status: [200, 202] });
    try {
      const r = await runAssertions(ctx);
      assert.equal(r.status, true);
    } finally { cleanup(); }
  });

  test('array: actual 202 passes', async () => {
    const { ctx, cleanup } = makeCtx({ status: [200, 202] });
    (ctx.response as { status: number }).status = 202;
    try {
      const r = await runAssertions(ctx);
      assert.equal(r.status, true);
    } finally { cleanup(); }
  });

  test('array: actual 404 fails (not a member)', async () => {
    const { ctx, cleanup } = makeCtx({ status: [200, 202] });
    (ctx.response as { status: number }).status = 404;
    try {
      const r = await runAssertions(ctx);
      assert.equal(r.status, false);
    } finally { cleanup(); }
  });

  test('single number: exact equality unchanged (200 passes)', async () => {
    const { ctx, cleanup } = makeCtx({ status: 200 });
    try {
      const r = await runAssertions(ctx);
      assert.equal(r.status, true);
    } finally { cleanup(); }
  });

  test('single number: exact equality unchanged (202 fails)', async () => {
    const { ctx, cleanup } = makeCtx({ status: 200 });
    (ctx.response as { status: number }).status = 202;
    try {
      const r = await runAssertions(ctx);
      assert.equal(r.status, false);
    } finally { cleanup(); }
  });

  test('status absent: no status assertion recorded (undefined)', async () => {
    const { ctx, cleanup } = makeCtx(undefined);
    try {
      const r = await runAssertions(ctx);
      assert.equal(r.status, undefined);
    } finally { cleanup(); }
  });
});