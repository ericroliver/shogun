/**
 * src/tests/failures-collection.test.ts
 *
 * Unit tests for the auto-managed _failures_ collection:
 *
 *   - updateFailuresCollection(): writer output must be schema-valid YAML for
 *     BOTH clean runs and failing runs. Regression: clean runs used to emit a
 *     bare `order:` key (comment-only), which YAML parses as `order: null` —
 *     and `shogun lint` rejected it ("[order] Expected array, received null").
 *   - loadCollection(): tolerates legacy `order: null` files (pre-0.5.20
 *     clean-run output still on disk in test repos) — treated as absent so the
 *     directory-scan fallback applies.
 *
 * Run with:
 *   npx tsx --test src/tests/failures-collection.test.ts
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as yaml from 'js-yaml';
import { updateFailuresCollection } from '../runner.js';
import { loadCollection } from '../loader.js';
import type { TestResult, ShogunConfig } from '../types.js';

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------

const config = {} as ShogunConfig;

function makeCwd(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'shogun-failures-'));
  mkdirSync(join(cwd, 'tests', 'collections'), { recursive: true });
  return cwd;
}

function makeResult(cwd: string, collection: string, test: string, status: TestResult['status']): TestResult {
  return {
    name: test,
    file: join(cwd, 'tests', 'collections', collection, `${test}.yaml`),
    status,
    durationMs: 5,
    assertions: {},
  };
}

/** Write a minimal runnable test file so cross-collection order refs resolve. */
function writeTestFile(cwd: string, collection: string, test: string): void {
  const dir = join(cwd, 'tests', 'collections', collection);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${test}.yaml`), [
    `name: ${test}`,
    'method: GET',
    'path: /health',
    '',
  ].join('\n'), 'utf8');
}

function readFailuresFile(cwd: string): Record<string, unknown> {
  const raw = readFileSync(join(cwd, 'tests', 'collections', '_failures_', '_collection.yaml'), 'utf8');
  return yaml.load(raw) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// updateFailuresCollection — clean run
// ---------------------------------------------------------------------------

describe('updateFailuresCollection() — clean run', () => {

  test('writes order: [] — never a bare (null) order key', () => {
    const cwd = makeCwd();
    try {
      updateFailuresCollection(
        [
          makeResult(cwd, 'agents', 'get-agents', 'passed'),
          makeResult(cwd, 'graph', 'create-node', 'passed'),
        ],
        config,
        cwd,
      );

      const parsed = readFailuresFile(cwd);
      // The regression: a bare `order:` key parses as null and lint rejects it.
      assert.notEqual(parsed.order, null);
      assert.ok(Array.isArray(parsed.order), `order should be an array, got ${typeof parsed.order}`);
      assert.deepEqual(parsed.order, []);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('written file passes loadCollection (lint phase 2 path)', () => {
    const cwd = makeCwd();
    try {
      updateFailuresCollection([makeResult(cwd, 'agents', 'get-agents', 'passed')], config, cwd);

      const { definition, testFiles } = loadCollection('_failures_', config, cwd);
      assert.equal(definition.name, 'Failures');
      assert.deepEqual(definition.order, []);
      assert.deepEqual(testFiles, []);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('raw file contains the explicit empty flow list', () => {
    const cwd = makeCwd();
    try {
      updateFailuresCollection([makeResult(cwd, 'agents', 'get-agents', 'passed')], config, cwd);
      const raw = readFileSync(join(cwd, 'tests', 'collections', '_failures_', '_collection.yaml'), 'utf8');
      assert.match(raw, /^order: \[\]/m);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

});

// ---------------------------------------------------------------------------
// updateFailuresCollection — failing run
// ---------------------------------------------------------------------------

describe('updateFailuresCollection() — failing run', () => {

  test('lists failed + dependency_failed refs as cross-collection order entries', () => {
    const cwd = makeCwd();
    try {
      writeTestFile(cwd, 'agents', 'get-agents');
      writeTestFile(cwd, 'graph', 'create-node');

      updateFailuresCollection(
        [
          makeResult(cwd, 'agents', 'get-agents', 'passed'),
          makeResult(cwd, 'graph', 'create-node', 'failed'),
          makeResult(cwd, 'agents', 'get-agent-status', 'dependency_failed'),
        ],
        config,
        cwd,
      );
      // Referenced tests must exist for loadCollection to resolve them
      writeTestFile(cwd, 'agents', 'get-agent-status');

      const parsed = readFailuresFile(cwd);
      assert.deepEqual(parsed.order, ['graph/create-node', 'agents/get-agent-status']);

      const { testFiles } = loadCollection('_failures_', config, cwd);
      assert.equal(testFiles.length, 2);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('deduplicates repeated failures', () => {
    const cwd = makeCwd();
    try {
      writeTestFile(cwd, 'agents', 'get-agents');
      updateFailuresCollection(
        [
          makeResult(cwd, 'agents', 'get-agents', 'failed'),
          makeResult(cwd, 'agents', 'get-agents', 'failed'),
        ],
        config,
        cwd,
      );
      const parsed = readFailuresFile(cwd);
      assert.deepEqual(parsed.order, ['agents/get-agents']);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

});

// ---------------------------------------------------------------------------
// loadCollection — legacy `order: null` tolerance
// ---------------------------------------------------------------------------

describe('loadCollection() — legacy order: null files', () => {

  test('bare order key (pre-0.5.20 clean-run output) loads without error', () => {
    const cwd = makeCwd();
    try {
      const failuresDir = join(cwd, 'tests', 'collections', '_failures_');
      mkdirSync(failuresDir, { recursive: true });
      // Exact legacy shape produced before 0.5.20: bare key + comment line.
      writeFileSync(join(failuresDir, '_collection.yaml'), [
        'name: Failures',
        'description: Legacy clean-run file',
        'order:',
        '  # (empty — last run was clean)',
        'tags:',
        '  - failures',
        '',
      ].join('\n'), 'utf8');

      const { definition, testFiles } = loadCollection('_failures_', config, cwd);
      // null normalizes to absent (directory-scan fallback) — the _failures_
      // dir holds no loose test YAML, so the test list is empty either way.
      assert.equal(definition.order, undefined);
      assert.deepEqual(testFiles, []);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('order: [] still honours explicit empty list semantics', () => {
    const cwd = makeCwd();
    try {
      const failuresDir = join(cwd, 'tests', 'collections', '_failures_');
      mkdirSync(failuresDir, { recursive: true });
      writeFileSync(join(failuresDir, '_collection.yaml'), [
        'name: Failures',
        'order: []',
        '',
      ].join('\n'), 'utf8');

      const { definition, testFiles } = loadCollection('_failures_', config, cwd);
      assert.deepEqual(definition.order, []);
      assert.deepEqual(testFiles, []);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

});

// ---------------------------------------------------------------------------
// updateFailuresCollection — generated header documents run scope
// ---------------------------------------------------------------------------

describe('updateFailuresCollection() — generated header documents run scope', () => {

  test('header says collection/suite runs rewrite; single-file runs exempt', () => {
    const cwd = makeCwd();
    try {
      updateFailuresCollection([makeResult(cwd, 'agents', 'get-agents', 'failed')], config, cwd);
      const raw = readFileSync(join(cwd, 'tests', 'collections', '_failures_', '_collection.yaml'), 'utf8');

      // Docs regression (TinyTask #172): the header claimed "After any run",
      // but single-file runs never rewrite the list — the early return in
      // runTests' opts.file path predates this feature and is deliberate
      // (targeted verification must not clobber the recorded failures).
      assert.doesNotMatch(raw, /After any run/);
      assert.match(raw, /After any collection or suite run/);
      assert.match(raw, /shogun run --file/);
      // Forensics aid: the timestamp identifies the run that last rewrote.
      assert.match(raw, /Last updated:/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

});
