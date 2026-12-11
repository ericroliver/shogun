/**
 * src/tests/lint-transpile.test.ts
 *
 * Unit tests for lint's transpile-before-analysis behavior (#162).
 *
 * lint Phases 4 (duplicate declarations) and 5 (unsafe path encoding) used to
 * analyze the RAW TypeScript source of inline scripts — findings could
 * reference type-only constructs that never execute. Now every slot is run
 * through transpileInlineScript() (same TS→JS strip pathway as the runtime)
 * before analysis.
 *
 * Run with:
 *   npx tsx --test src/tests/lint-transpile.test.ts
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transpileInlineScript } from '../scripter.js';
import { findDuplicateDeclarations, findUnsafePathEncoding, lint } from '../commands/lint.js';

// ---------------------------------------------------------------------------
// transpileInlineScript — TS strip for analysis
// ---------------------------------------------------------------------------

describe('transpileInlineScript() — TS→JS strip for lint analysis', () => {
  test('strips type annotations, interfaces, and as-casts', async () => {
    const src = [
      'interface Frame { id: string }',
      'const width: number = 10;',
      'const name = raw as string;',
      'const list: Array<{ a: string }> = [];',
      'const pair: [string, number] = ["x", 1];',
    ].join('\n');
    const js = await transpileInlineScript(src);
    assert.ok(!js.includes('interface'), 'interface should be erased');
    assert.ok(!js.includes('const width: number'), 'annotation should be erased');
    assert.ok(!js.includes(' as string'), 'as-cast should be erased');
    assert.ok(js.includes('const width = 10;'), 'declaration should survive');
    assert.ok(js.includes('const pair = '), 'value should survive');
  });

  test('plain JS passes through with structure intact', async () => {
    const src = 'const a = 1;\nconst b = 2;\nctx.log(a + b);';
    const js = await transpileInlineScript(src);
    assert.equal(js.trim(), src);
  });
});

// ---------------------------------------------------------------------------
// Phase 4 — duplicate declarations: findings match what executes
// ---------------------------------------------------------------------------

describe('lint Phase 4 — transpiled analysis', () => {
  test('enum member collisions: raw analysis misses them, transpiled analysis catches them', async () => {
    // A TS enum compiles to a real `var` — a top-level const of the same name
    // collides at runtime. Raw-text analysis never sees the enum as a
    // declaration (no const/let/var), so the real collision is missed.
    const src = [
      'enum Mode { Fast, Slow }',
      'const Mode = "collision";',
    ].join('\n');
    const rawDupes = findDuplicateDeclarations(src);
    assert.ok(!rawDupes.some((d) => d.name === 'Mode'),
      'raw analysis misses the enum→var collision');
    const js = await transpileInlineScript(src);
    const transpiledDupes = findDuplicateDeclarations(js);
    assert.ok(transpiledDupes.some((d) => d.name === 'Mode'),
      'transpiled analysis catches the runtime collision (enum is a var)');
  });

  test('type-only imports: erased before analysis, not runtime declarations', async () => {
    const src = [
      'import type { Bounds } from "../types";',
      'const Bounds = { min: 1 };',
    ].join('\n');
    const js = await transpileInlineScript(src);
    assert.ok(!js.includes('import type'), 'type-only import should be erased');
    const rawDupes = findDuplicateDeclarations(src);
    const transpiledDupes = findDuplicateDeclarations(js);
    assert.ok(!rawDupes.some((d) => d.name === 'Bounds'));
    assert.ok(!transpiledDupes.some((d) => d.name === 'Bounds'));
  });

  test('real duplicates in TS-typed scripts are still flagged after transpile', async () => {
    const src = [
      'interface Holder { id: string }',
      'const total: number = 1;',
      'const total: number = 2;',
      'const holder: Holder = { id: "a" };',
    ].join('\n');
    const js = await transpileInlineScript(src);
    const dupes = findDuplicateDeclarations(js);
    assert.ok(dupes.some((d) => d.name === 'total'),
      'real runtime duplicate must still be flagged');
    assert.ok(!dupes.some((d) => d.name === 'Holder'),
      'the interface name must not be treated as a runtime declaration');
  });

  test('plain-JS duplicate detection is unchanged by transpilation', async () => {
    const src = [
      'const first = 1;',
      'let second = 2;',
      'const first = 3;',
    ].join('\n');
    const js = await transpileInlineScript(src);
    const rawDupes = findDuplicateDeclarations(src);
    const jsDupes = findDuplicateDeclarations(js);
    assert.deepEqual(rawDupes, jsDupes);
    assert.ok(rawDupes.some((d) => d.name === 'first'));
  });
});

// ---------------------------------------------------------------------------
// Phase 5 — unsafe path encoding works on transpiled source
// ---------------------------------------------------------------------------

describe('lint Phase 5 — transpiled analysis', () => {
  test('unsafe path encoding still detected on TS-typed script', async () => {
    const src = [
      'const filePath: string = ctx.vars.path as string;',
      "ctx.request.path = `/api/files/${encodeURIComponent(filePath)}`;",
    ].join('\n');
    const js = await transpileInlineScript(src);
    const hits = findUnsafePathEncoding(js);
    assert.equal(hits.length, 1);
  });
});

// ---------------------------------------------------------------------------
// End-to-end lint on a temp repo
// ---------------------------------------------------------------------------

describe('lint end-to-end — TS script findings match runtime', () => {
  test('lint flags a real duplicate in a TS-typed pre-script', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shogun-lint-'));
    try {
      writeFileSync(join(dir, 'shogun.config.yaml'), 'version: 1\n');
      const testsDir = join(dir, 'tests');
      mkdirSync(testsDir, { recursive: true });
      writeFileSync(join(testsDir, 'demo.yaml'), [
        'name: TS script demo',
        'request:',
        '  method: GET',
        '  path: /api/x',
        'pre: |',
        '  // TS-typed script with a real runtime duplicate',
        '  const count: number = 0;',
        '  interface Row { id: string }',
        '  const count = 1;',
        'response:',
        '  status: 200',
      ].join('\n'));
      const code = await lint({ file: join(testsDir, 'demo.yaml') });
      assert.equal(code, 1, 'lint must exit 1 (real duplicate in transpiled JS)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('lint does not flag type-only constructs after transpile', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shogun-lint-'));
    try {
      writeFileSync(join(dir, 'shogun.config.yaml'), 'version: 1\n');
      const testsDir = join(dir, 'tests');
      mkdirSync(testsDir, { recursive: true });
      writeFileSync(join(testsDir, 'clean.yaml'), [
        'name: TS script clean',
        'request:',
        '  method: GET',
        '  path: /api/x',
        'pre: |',
        '  // TS-typed script whose types collide with nothing at runtime',
        '  declare const API_VERSION: string;',
        '  const API_VERSION = "1";',
        '  interface Row { id: string }',
        '  const row: Row = { id: "a" };',
        'response:',
        '  status: 200',
      ].join('\n'));
      const code = await lint({ file: join(testsDir, 'clean.yaml') });
      assert.equal(code, 0, 'lint must pass — declare-const collision is type-only');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
