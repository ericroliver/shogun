/**
 * src/tests/coverage-runtime-fields.test.ts
 *
 * Runtime request-body field tracking (#148):
 *   - joinRunResultsToTests merges TestResult.sentBodyFields into the
 *     entry's static requestBodyFields (union, deduped) + records
 *     runtimeBodyFields and httpCalls
 *   - collectHttpCallFieldCoverage attributes ctx.http.* call fields to the
 *     spec endpoint each call actually hit (tiered matcher — no phantoms)
 *   - computeBodyFieldCoverage merges the runtime-attributed fields so body
 *     field gaps close for dynamically-built bodies
 *
 * Feedback this closes: "the coverage scanner only reads static YAML body —
 * dynamic bodies (ctx.request.body in pre-scripts, ctx.http.*) are
 * invisible, so these field gaps can't close in the scanner despite real
 * test coverage."
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { joinRunResultsToTests } from '../commands/coverage/run-loader.js';
import { matchTests, collectHttpCallFieldCoverage } from '../commands/coverage/matcher.js';
import { computeBodyFieldCoverage } from '../commands/coverage/analyzer.js';
import type { TestEntry, SpecEndpoint, SpecBodyField } from '../commands/coverage/types.js';
import type { RunSummary, TestResult } from '../types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTestEntry(overrides: Partial<TestEntry> = {}): TestEntry {
  const base: TestEntry = {
    name: 'create-thing-dynamic',
    file: 'tests/collections/things/create-thing-dynamic.yaml',
    collection: 'things',
    staticPath: '/api/things',
    method: 'POST',
    tags: [],
    expectedStatusCodes: [],
    shapeAssertions: [],
    snapshotEnabled: false,
    postScriptAssertCount: 0,
    hasPreScript: true,
    hasPostScript: false,
    requestBodyFields: [],   // dynamic body — invisible to the static scanner
    requestParams: [],
  };
  return Object.assign(base, overrides);
}

function makeSpecEndpoint(
  method: string,
  path: string,
  bodyFields: SpecBodyField[] = [],
): SpecEndpoint {
  return {
    method,
    path,
    tests: [],
    documentedResponseCodes: ['200'],
    parameters: [],
    requestBodyFields: bodyFields,
  };
}

function makeRunSummary(results: TestResult[]): RunSummary {
  return {
    runId: '20261210-000000',
    env: 'local',
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: 1000,
    total: results.length,
    passed: results.filter(r => r.status === 'passed').length,
    failed: results.filter(r => r.status === 'failed').length,
    needsBaseline: 0,
    dependencyFailed: 0,
    results,
  };
}

function makeRunResult(overrides: Partial<TestResult> = {}): TestResult {
  return {
    name: 'create-thing-dynamic',
    file: 'tests/collections/things/create-thing-dynamic.yaml',
    status: 'passed',
    durationMs: 50,
    assertions: {},
    httpStatus: 200,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// joinRunResultsToTests — runtime field merge
// ---------------------------------------------------------------------------

describe('joinRunResultsToTests: runtime body field merge (#148)', () => {
  test('merges sentBodyFields into the entry requestBodyFields (union, deduped)', () => {
    const entry = makeTestEntry({ requestBodyFields: ['name'] });
    const summary = makeRunSummary([
      makeRunResult({ sentBodyFields: ['name', 'config', 'Name'] }),
    ]);

    joinRunResultsToTests([entry], summary);

    assert.ok(entry.runResult, 'runResult should be joined');
    assert.deepStrictEqual(entry.runtimeBodyFields, ['name', 'config', 'Name']);
    // Dedup + case preservation: 'name' (static) ∪ {'name','config','Name'}
    assert.deepStrictEqual(entry.requestBodyFields, ['name', 'config', 'Name']);
  });

  test('populates httpCalls from the run result (pre/post script ctx.http calls)', () => {
    const entry = makeTestEntry();
    const summary = makeRunSummary([
      makeRunResult({
        httpCalls: [{ method: 'POST', path: '/api/things/setup?x=1', fields: ['name'] }],
      }),
    ]);

    joinRunResultsToTests([entry], summary);

    assert.deepStrictEqual(entry.httpCalls, [
      { method: 'POST', path: '/api/things/setup?x=1', fields: ['name'] },
    ]);
  });

  test('leaves entries without runtime body data untouched', () => {
    const entry = makeTestEntry({ requestBodyFields: ['name'] });
    const summary = makeRunSummary([makeRunResult()]); // no sentBodyFields/httpCalls

    joinRunResultsToTests([entry], summary);

    assert.deepStrictEqual(entry.requestBodyFields, ['name']);
    assert.equal(entry.runtimeBodyFields, undefined);
    assert.equal(entry.httpCalls, undefined);
  });

  test('leaves entries with no matching run result untouched', () => {
    const entry = makeTestEntry({ name: 'other-test', requestBodyFields: ['a'] });
    const summary = makeRunSummary([makeRunResult()]); // different test name

    joinRunResultsToTests([entry], summary);

    assert.equal(entry.runResult, undefined);
    assert.deepStrictEqual(entry.requestBodyFields, ['a']);
  });
});

// ---------------------------------------------------------------------------
// collectHttpCallFieldCoverage — per-call endpoint attribution
// ---------------------------------------------------------------------------

describe('collectHttpCallFieldCoverage (#148)', () => {
  const specEndpoints: SpecEndpoint[] = [
    makeSpecEndpoint('POST', '/api/things', [{ name: 'name', required: true }, { name: 'config', required: false }]),
    makeSpecEndpoint('POST', '/api/graph/nodes/{path}', [{ name: 'content', required: true }]),
  ];

  test('attributes call fields to the endpoint the call actually hit (exact)', () => {
    const entry = makeTestEntry({
      httpCalls: [{ method: 'POST', path: '/api/things?verbose=1', fields: ['name'] }],
    });

    const coverage = collectHttpCallFieldCoverage([entry], specEndpoints);

    assert.deepStrictEqual([...coverage.keys()], ['POST /api/things']);
    assert.deepStrictEqual([...coverage.get('POST /api/things')!], ['name']);
  });

  test('attributes template-path calls via the tiered matcher (trailing span)', () => {
    const entry = makeTestEntry({
      httpCalls: [{ method: 'POST', path: '/api/graph/nodes/shogun-test/deep/node', fields: ['content'] }],
    });

    const coverage = collectHttpCallFieldCoverage([entry], specEndpoints);

    assert.deepStrictEqual([...coverage.keys()], ['POST /api/graph/nodes/{path}']);
    assert.deepStrictEqual([...coverage.get('POST /api/graph/nodes/{path}')!], ['content']);
  });

  test('skips unmatched calls — never manufactures phantom coverage', () => {
    const entry = makeTestEntry({
      httpCalls: [
        { method: 'POST', path: '/api/not-in-spec', fields: ['name'] },
        { method: 'DELETE', path: '/api/things', fields: ['name'] }, // method not in spec
      ],
    });

    const coverage = collectHttpCallFieldCoverage([entry], specEndpoints);

    assert.equal(coverage.size, 0);
  });

  test('skips calls with no fields (GETs, empty bodies)', () => {
    const entry = makeTestEntry({
      httpCalls: [{ method: 'GET', path: '/api/things', fields: [] }],
    });

    const coverage = collectHttpCallFieldCoverage([entry], specEndpoints);
    assert.equal(coverage.size, 0);
  });

  test('unions fields across multiple calls to the same endpoint', () => {
    const entry = makeTestEntry({
      httpCalls: [
        { method: 'POST', path: '/api/things', fields: ['name'] },
        { method: 'POST', path: '/api/things', fields: ['config'] },
      ],
    });

    const coverage = collectHttpCallFieldCoverage([entry], specEndpoints);
    assert.deepStrictEqual(
      [...coverage.get('POST /api/things')!].sort(),
      ['config', 'name'],
    );
  });
});

// ---------------------------------------------------------------------------
// computeBodyFieldCoverage — the gap closes
// ---------------------------------------------------------------------------

describe('computeBodyFieldCoverage with runtime fields (#148)', () => {
  // Fresh endpoints PER TEST — matchTests() mutates ep.tests, and entries
  // accumulate fields via the join, so sharing endpoints across tests leaks
  // state (that was the first draft's bug, not the implementation's).
  const freshThingsSpec = (): SpecEndpoint[] => [
    makeSpecEndpoint('POST', '/api/things', [
      { name: 'name', required: true },
      { name: 'config', required: false },
    ]),
  ];

  test('a dynamically-built body closes the field gap (sent via curl path)', () => {
    const specEndpoints = freshThingsSpec();
    // Test builds its body in a pre-script from variables — statically invisible.
    const entry = makeTestEntry({ requestBodyFields: [] });
    const summary = makeRunSummary([
      makeRunResult({ sentBodyFields: ['name', 'config'] }),
    ]);
    matchTests([entry], specEndpoints);

    // BEFORE the join: the static scanner sees no fields → gap
    const before = computeBodyFieldCoverage(specEndpoints);
    assert.equal(before[0]!.testedCount, 0);
    assert.equal(before[0]!.hasUntested, true);
    assert.equal(before[0]!.hasUntestedRequired, true);

    // Join the run → runtime-captured fields merge into the entry
    joinRunResultsToTests([entry], summary);

    // AFTER: fields covered → gap closed
    const after = computeBodyFieldCoverage(specEndpoints);
    assert.equal(after[0]!.testedCount, 2);
    assert.equal(after[0]!.hasUntested, false);
    assert.equal(after[0]!.hasUntestedRequired, false);
    assert.equal(after[0]!.coveragePct, 100);
  });

  test('ctx.http.* call fields credit the called endpoint, not the test endpoint', () => {
    const thingsEp = makeSpecEndpoint('POST', '/api/things', [
      { name: 'name', required: true },
      { name: 'config', required: false },
    ]);
    const graphEp = makeSpecEndpoint('POST', '/api/graph/nodes/{path}', [
      { name: 'content', required: true },
    ]);
    const eps = [thingsEp, graphEp];

    // Test POSTs /api/things with NO body fields; its pre-script setup call
    // POSTs /api/graph/nodes/{...} with content.
    const entry = makeTestEntry({
      staticPath: '/api/things',
      method: 'POST',
      requestBodyFields: [],
      httpCalls: [
        { method: 'POST', path: '/api/graph/nodes/a/b', fields: ['content'] },
      ],
    });
    matchTests([entry], eps);
    const coverage = collectHttpCallFieldCoverage([entry], eps);

    const bodyCoverage = computeBodyFieldCoverage(eps, coverage);

    const things = bodyCoverage.find(c => c.specKey === 'POST /api/things')!;
    const graph = bodyCoverage.find(c => c.specKey === 'POST /api/graph/nodes/{path}')!;

    // The call's fields credited the graph endpoint — NOT the test's endpoint
    assert.equal(graph.testedCount, 1);
    assert.equal(graph.hasUntested, false);
    assert.equal(things.testedCount, 0, 'call fields must not leak into the test own endpoint');
    assert.equal(things.hasUntested, true);
  });

  test('case-insensitive match: runtime Name covers spec name', () => {
    const specEndpoints = freshThingsSpec();
    const entry = makeTestEntry({ requestBodyFields: [] });
    const summary = makeRunSummary([
      makeRunResult({ sentBodyFields: ['Name'] }),
    ]);
    matchTests([entry], specEndpoints);
    joinRunResultsToTests([entry], summary);

    const coverage = computeBodyFieldCoverage(specEndpoints);
    const nameField = coverage[0]!.fields.find(f => f.name === 'name')!;
    assert.equal(nameField.tested, true);
  });

  test('without the runtime map argument the behavior is unchanged', () => {
    const specEndpoints = freshThingsSpec();
    const entry = makeTestEntry({ requestBodyFields: ['name'] });
    matchTests([entry], specEndpoints);

    const coverage = computeBodyFieldCoverage(specEndpoints);
    assert.equal(coverage[0]!.testedCount, 1);
    assert.equal(coverage[0]!.hasUntested, true); // config still untested
  });
});
