/**
 * src/tests/lint-transpile.test.ts
 *
 * Unit tests for lint's transpile-before-analysis behavior (#162).
 *
 * lint Phases 4 (duplicate declarations) and 5 (unsafe path encoding) used to
 * analyze the RAW TypeScript source of inline scripts — findings could
 * reference type-only constructs that never execute. Every slot now runs
 * through transpileInlineScript(), which feeds the script through the SAME
 * wrap + transpile step the runtime executes (runScriptBun):
 *
 *   wrapUserSourceForTranspilation() → transformSync() → analyze the JS
 *
 * A script the transpiler rejects would FAIL LOUDLY at runtime
 * (`Failed to transpile script: <msg>`), so transpileInlineScript returns
 * `{ ok: false }` and lint reports it — never a silent raw-text fallback
 * (the #162 kickback: on the compiled binary the old chain degraded to raw
 * TS analysis for exactly the scripts the fix existed for).
 *
 * Tests run under Node where Bun is absent, so the binary pathway is driven
 * through the transpileWrappedSource() seam with injected transpilers
 * (InlineScriptTranspiler). Bun's actual verdicts for the throw cases were
 * probed empirically (Bun 1.4.5): enum↔const redeclaration → throws
 * `"X" has already been declared`; imports inside the IIFE body → throws;
 * top-level return/await (pre-wrapped) → transpiles cleanly.
 *
 * Run with:
 *   npx tsx --test src/tests/lint-transpile.test.ts
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ts from 'typescript';
import {
  transpileInlineScript,
  transpileWrappedSource,
  unwrapTranspiledWrapper,
} from '../scripter.js';
import type { InlineScriptTranspiler } from '../scripter.js';
import { findDuplicateDeclarations, findUnsafePathEncoding, lint } from '../commands/lint.js';

/** transpileModule-backed strip — stands in for a NON-throwing transpiler
 *  (the Node/dev pathway; same TS-erasure semantics Bun applies). */
function typescriptStripTranspiler(): InlineScriptTranspiler {
  return {
    transformSync: (code: string) =>
      ts.transpileModule(code, {
        compilerOptions: { target: ts.ScriptTarget.ES2020 },
      }).outputText,
  };
}

// ---------------------------------------------------------------------------
// transpileInlineScript — TS strip for analysis (union contract)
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
    const t = await transpileInlineScript(src);
    assert.ok(t.ok, 'clean TS must transpile (Node pathway: typescript strip)');
    const js = t.js;
    assert.ok(!js.includes('interface'), 'interface should be erased');
    assert.ok(!js.includes('const width: number'), 'annotation should be erased');
    assert.ok(!js.includes(' as string'), 'as-cast should be erased');
    assert.ok(js.includes('const width = 10;'), 'declaration should survive');
    assert.ok(js.includes('const pair = '), 'value should survive');
  });

  test('plain JS passes through with structure intact', async () => {
    const src = 'const a = 1;\nconst b = 2;\nctx.log(a + b);';
    const t = await transpileInlineScript(src);
    assert.ok(t.ok);
    // Unwrap + dedent restore script-relative text (transpilers re-indent
    // the body inside the IIFE: Bun +2 spaces, typescript +4).
    assert.equal(t.js.trim(), src);
  });

  test('top-level return/await (documented skip pattern) transpiles cleanly', async () => {
    // #162 kickback guard: these scripts run FINE at runtime (the runtime
    // pre-wraps in an async IIFE before transpiling) — they must NOT become
    // transpile findings. The old raw-source pathway rejected them.
    const src = [
      'const r: string = await ctx.http.get("/api/x");',
      'if (!r) { return; }',
      'ctx.log(r);',
    ].join('\n');
    const t = await transpileInlineScript(src);
    assert.ok(t.ok, 'pre-wrapped return/await is legal — no transpile failure');
    assert.ok(t.js.includes('return;'), 'early-exit must survive into the analyzed JS');
    assert.ok(t.js.includes('await ctx.http.get'), 'top-level await must survive');
  });
});

// ---------------------------------------------------------------------------
// transpileWrappedSource — the runtime-mirror seam (binary pathway)
// ---------------------------------------------------------------------------

describe('transpileWrappedSource() — mirrors runScriptBun exactly', () => {
  const enumCollision = [
    'enum Collision { A, B }',
    "const Collision = 'duplicate-name';",
    'ctx.log(String(Collision));',
  ].join('\n');

  test('feeds the transpiler the PRE-WRAPPED source (same input as runtime)', () => {
    let seen = '';
    const recording: InlineScriptTranspiler = {
      transformSync: (code: string) => {
        seen = code;
        return typescriptStripTranspiler().transformSync(code);
      },
    };
    const r = transpileWrappedSource('const x = 1;', recording);
    assert.ok(r.ok);
    // wrapUserSourceForTranspilation() shape — what runScriptBun step 1 feeds
    // transformSync. Verdict parity with the runtime depends on this.
    assert.match(seen, /^await\s*\(async\s*\(\)\s*=>\s*\{\n/);
    assert.match(seen, /\n\}\)\(\);\s*$/);
  });

  test('transpiler rejection → ok:false with the runtime failure message', () => {
    // Bun.Transpiler (probed, 1.4.5) throws on the enum↔const redeclaration
    // even when pre-wrapped; runScriptBun fails the test with exactly this
    // message. Lint must mirror the verdict, not fall back to raw TS text.
    const bunLikeRejectsRedeclaration: InlineScriptTranspiler = {
      transformSync: () => {
        throw new Error('"Collision" has already been declared');
      },
    };
    const r = transpileWrappedSource(enumCollision, bunLikeRejectsRedeclaration);
    assert.ok(!r.ok, 'the binary pathway must surface the rejection');
    assert.equal(
      r.error,
      'Failed to transpile script: "Collision" has already been declared',
      'message mirrors runScriptBun verbatim',
    );
  });

  test('clean scripts on the binary pathway analyze unwrapped JS', () => {
    const r = transpileWrappedSource(
      'const width: number = 10;\nctx.log(width);',
      typescriptStripTranspiler(),
    );
    assert.ok(r.ok);
    assert.ok(!r.js.includes('async'), 'wrapper stripped — user code only');
    assert.match(r.js, /^const width = 10;/m);
  });

  test('imports inside the script → ok:false (they fail at runtime)', () => {
    // Bun.Transpiler (probed): `import type ...` inside the pre-wrapped IIFE
    // body is a parse error ("Unexpected type") — the script cannot run.
    const bunLikeRejectsImports: InlineScriptTranspiler = {
      transformSync: () => {
        throw new Error('Unexpected type');
      },
    };
    const r = transpileWrappedSource(
      'import type { Bounds } from "../types";\nconst Bounds = { min: 1 };',
      bunLikeRejectsImports,
    );
    assert.ok(!r.ok, 'import statements inside inline scripts fail at runtime');
  });
});

// ---------------------------------------------------------------------------
// unwrapTranspiledWrapper — wrapper strip + dedent (pure)
// ---------------------------------------------------------------------------

describe('unwrapTranspiledWrapper()', () => {
  test('Bun output format (2-space body indent) unwraps to depth-0 user code', () => {
    const bunOutput = 'await (async () => {\n  const a = 1;\n  const b = 2;\n  ctx.log(a + b);\n})();\n';
    assert.equal(
      unwrapTranspiledWrapper(bunOutput),
      'const a = 1;\nconst b = 2;\nctx.log(a + b);',
    );
  });

  test('typescript output format (4-space, no space after await) unwraps too', () => {
    const tsOutput = 'await(async () => {\n    const f = { a: "x" };\n    ctx.log(f.a);\n})();\n';
    assert.equal(
      unwrapTranspiledWrapper(tsOutput),
      'const f = { a: "x" };\nctx.log(f.a);',
    );
  });

  test('a user IIFE at the end of the script survives (only the wrapper is stripped)', () => {
    const bunOutput =
      'await (async () => {\n  const data = prepare();\n  const out = (() => {\n    return 1;\n  })();\n})();\n';
    const js = unwrapTranspiledWrapper(bunOutput);
    assert.ok(!js.includes('await (async'), 'wrapper opener gone');
    // Phase 4 depth accounting: user code back at depth 0, closer intact
    assert.deepEqual(js.split('\n'), [
      'const data = prepare();',
      'const out = (() => {',
      '  return 1;',
      '})();',
    ]);
    assert.equal(findDuplicateDeclarations(js).length, 0);
  });

  test('unexpected shape passes through (types already stripped — best effort)', () => {
    const weird = 'console.log("no wrapper here");';
    assert.equal(unwrapTranspiledWrapper(weird), weird);
  });
});

// ---------------------------------------------------------------------------
// Phase 4 — duplicate declarations: findings match what executes
// ---------------------------------------------------------------------------

describe('lint Phase 4 — transpiled analysis', () => {
  test('enum member collisions: raw analysis misses them, transpiled analysis catches them', async () => {
    // A TS enum compiles to a real binding — a top-level const of the same
    // name collides at runtime. Raw-text analysis never sees the enum as a
    // declaration (no const/let/var), so the real collision is missed.
    const src = [
      'enum Mode { Fast, Slow }',
      'const Mode = "collision";',
    ].join('\n');
    const rawDupes = findDuplicateDeclarations(src);
    assert.ok(!rawDupes.some((d) => d.name === 'Mode'),
      'raw analysis misses the enum→var collision');
    const t = await transpileInlineScript(src);
    assert.ok(t.ok);
    const transpiledDupes = findDuplicateDeclarations(t.js);
    assert.ok(transpiledDupes.some((d) => d.name === 'Mode'),
      'transpiled analysis catches the runtime collision (enum is a real binding)');
    // On the compiled binary the Bun transpiler rejects the redeclaration
    // outright (see transpileWrappedSource suite) — either pathway, lint
    // produces a finding for this script; neither blesses it.
  });

  test('type-only imports do not create FALSE duplicate findings (Node pathway)', async () => {
    // Under Node the typescript strip keeps the (unexecutable) import line
    // verbatim — it is not a const/let/var declaration, so Phase 4 must not
    // treat `Bounds` as declared twice. (On the binary pathway this script
    // fails Bun's parse — flagged as a transpile finding instead. Both
    // verdicts match their runtimes; neither is a false positive.)
    const src = [
      'import type { Bounds } from "../types";',
      'const Bounds = { min: 1 };',
    ].join('\n');
    const t = await transpileInlineScript(src);
    assert.ok(t.ok);
    const dupes = findDuplicateDeclarations(t.js);
    assert.ok(!dupes.some((d) => d.name === 'Bounds'),
      'type-only import must not be counted as a runtime declaration');
  });

  test('real duplicates in TS-typed scripts are still flagged after transpile', async () => {
    const src = [
      'interface Holder { id: string }',
      'const total: number = 1;',
      'const total: number = 2;',
      'const holder: Holder = { id: "a" };',
    ].join('\n');
    const t = await transpileInlineScript(src);
    assert.ok(t.ok);
    const dupes = findDuplicateDeclarations(t.js);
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
    const t = await transpileInlineScript(src);
    assert.ok(t.ok);
    const rawDupes = findDuplicateDeclarations(src);
    const jsDupes = findDuplicateDeclarations(t.js);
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
    const t = await transpileInlineScript(src);
    assert.ok(t.ok);
    const hits = findUnsafePathEncoding(t.js);
    assert.equal(hits.length, 1);
  });
});

// ---------------------------------------------------------------------------
// End-to-end lint on a temp repo
// ---------------------------------------------------------------------------

describe('lint end-to-end — TS script findings match runtime', () => {
  const makeRepo = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'shogun-lint-'));
    mkdirSync(join(dir, 'tests'), { recursive: true });
    writeFileSync(join(dir, 'shogun.config.yaml'), 'version: 1\n');
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, 'tests', name), content);
    }
    return dir;
  };

  const testYaml = (pre: string) => [
    'name: TS script demo',
    'request:',
    '  method: GET',
    '  path: /api/x',
    'pre: |',
    ...pre.split('\n').map(l => `  ${l}`),
    'response:',
    '  status: 200',
  ].join('\n');

  test('lint flags a real duplicate in a TS-typed pre-script', async () => {
    const dir = makeRepo({
      'demo.yaml': testYaml([
        '// TS-typed script with a real runtime duplicate',
        'const count: number = 0;',
        'interface Row { id: string }',
        'const count = 1;',
      ].join('\n')),
    });
    try {
      const code = await lint({ file: join(dir, 'tests', 'demo.yaml') });
      assert.equal(code, 1, 'lint must exit 1 (real duplicate in transpiled JS)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('lint does not flag type-only constructs after transpile', async () => {
    const dir = makeRepo({
      'clean.yaml': testYaml([
        '// TS-typed script whose types collide with nothing at runtime',
        'declare const API_VERSION: string;',
        'const API_VERSION = "1";',
        'interface Row { id: string }',
        'const row: Row = { id: "a" };',
      ].join('\n')),
    });
    try {
      const code = await lint({ file: join(dir, 'tests', 'clean.yaml') });
      assert.equal(code, 0, 'lint must pass — declare-const collision is type-only');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('lint does NOT flag the documented top-level return/await skip pattern', async () => {
    // #162 kickback guard (shield point 4): scripts using top-level
    // return/await run fine at runtime (pre-wrapped) — lint must stay clean.
    const dir = makeRepo({
      'early-exit.yaml': testYaml([
        'const r = await ctx.http.get("/api/system/health");',
        'if (!r) { return; }',
        'ctx.log(r);',
      ].join('\n')),
    });
    try {
      const code = await lint({ file: join(dir, 'tests', 'early-exit.yaml') });
      assert.equal(code, 0, 'skip pattern must lint clean — it executes fine');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
