/**
 * src/commands/coverage/matcher.ts
 * Three-tier path matching algorithm.
 */

import type { TestEntry, SpecEndpoint, UnregisteredRoute } from './types.js';

/**
 * Match all test entries to spec endpoints.
 *
 * Three matching strategies (in priority order):
 * 1. Explicit `covers` annotations — link test to declared endpoint(s)
 * 2. Normal method+path matching (three-tier algorithm)
 *    2b. If test asserts 405, also credit additional spec endpoints at
 *        child paths that document 405 (parent-path multi-child crediting)
 * 3. Method-agnostic 405 fallback — if the test asserts 405 and the normal
 *    matching found nothing, credit it to spec endpoints at the same path
 *    that document 405, regardless of method
 *
 * Tests that match nothing are NOT silently dropped: collectUnregisteredRoutes()
 * surfaces them as route-level observations ("Unregistered route" gaps) — a
 * test hitting a route absent from the spec is real signal, but it must never
 * be attributed to a spec endpoint it did not hit (that manufactures phantom
 * coverage and phantom spec drift; see the TIER 3 guard below).
 */
export function matchTests(testEntries: TestEntry[], specEndpoints: SpecEndpoint[]): void {
  for (const test of testEntries) {
    // 1. Handle explicit `covers` annotations
    if (test.covers && test.covers.length > 0) {
      for (const cover of test.covers) {
        const specKey = cover.endpoint;
        const ep = specEndpoints.find(e => `${e.method} ${e.path}` === specKey);
        if (ep) {
          ep.tests.push(test);
          // If this test hasn't been matched yet, use the first covers entry
          if (!test.matchedSpecKey) {
            test.matchedSpecKey = specKey;
          }
        }
      }
      // If covers matched at least one endpoint, we're done with this test
      if (test.matchedSpecKey) continue;
    }

    // 2. Normal method+path matching
    const match = matchTestToSpecEndpoint(test.method, test.staticPath, specEndpoints);
    if (match) {
      test.matchedSpecKey = `${match.method} ${match.path}`;
      match.tests.push(test);

      // 2b. If test asserts 405, also credit additional spec endpoints at
      // child paths that document 405 (parent-path multi-child crediting).
      // credit405MethodGuard avoids double-adding tests already in ep.tests.
      if (test.expectedStatus === 405) {
        credit405MethodGuard(test, specEndpoints);
      }
      continue;
    }

    // 3. Method-agnostic 405 fallback
    // If the test asserts 405 and normal matching found nothing (e.g. method
    // mismatch), credit it to all spec endpoints at the same path that
    // document 405, regardless of method.
    if (test.expectedStatus === 405) {
      const credited = credit405MethodGuard(test, specEndpoints);
      if (credited) continue;
    }
  }
}

/**
 * Credit a 405 method-guard test to spec endpoints at the same path that
 * document 405, regardless of method. This handles the common case of
 * method-guard tests that intentionally send a wrong HTTP method.
 *
 * Also handles parent-path tests: a test at PUT /api/admin/config asserting
 * 405 will credit 405 on all child spec endpoints (e.g. /api/admin/config/max-users)
 * that document 405.
 *
 * Returns true if at least one spec endpoint was credited.
 */
function credit405MethodGuard(
  test: TestEntry,
  specEndpoints: SpecEndpoint[],
): boolean {
  const testPath = test.staticPath;
  const testSegs = testPath.split('/');

  // Find all spec endpoints at the same path (or child paths) that document 405
  const matchingEndpoints = specEndpoints.filter(ep => {
    // Must document 405
    if (!ep.documentedResponseCodes.includes('405')) return false;

    // Match on path — same path or parent path
    // Use the same path matching logic: exact, template, or prefix
    if (pathsMatch(testPath, testSegs, ep.path)) return true;

    // Parent-path: test path is a prefix of spec path
    if (ep.path.startsWith(testPath + '/')) return true;

    return false;
  });

  if (matchingEndpoints.length === 0) return false;

  for (const ep of matchingEndpoints) {
    // Avoid double-adding if already in ep.tests
    if (!ep.tests.includes(test)) {
      ep.tests.push(test);
    }
  }

  // Set matchedSpecKey only if not already set (e.g. by normal matching)
  if (!test.matchedSpecKey) {
    test.matchedSpecKey = `${matchingEndpoints[0]!.method} ${matchingEndpoints[0]!.path}`;
  }
  return true;
}

/**
 * Check if a test path matches a spec path using the same logic as the
 * three-tier matcher (exact, template, or prefix).
 */
function pathsMatch(testPath: string, testSegs: string[], specPath: string): boolean {
  // Exact match
  if (specPath === testPath) return true;

  // Template match with wildcards
  const specSegs = specPath.split('/').map(seg => /^\{.+\}$/.test(seg) ? '__W__' : seg);
  const testSegsNorm = testSegs.map(seg => isDynamic(seg) ? '__W__' : seg);

  // Same segment count with template matching
  if (specSegs.length === testSegsNorm.length) {
    let mismatch = false;
    for (let i = 0; i < testSegsNorm.length; i++) {
      const t = testSegsNorm[i]!;
      const s = specSegs[i]!;
      if (t === '__W__' || s === '__W__') continue;
      if (t !== s) { mismatch = true; break; }
    }
    if (!mismatch) return true;
  }

  // Prefix match (test path is a prefix of spec path or vice versa)
  return specPath === testPath ||
         specPath.startsWith(testPath + '/') ||
         testPath.startsWith(specPath + '/');
}

/**
 * Three-tier path matching algorithm.
 *
 * TIER 1: Exact match on method + path
 * TIER 2: Segment-count-equal template match (wildcard segment alignment)
 * TIER 2.5: Trailing-param template spanning — a spec template whose final
 *   segment is a {param} matches a concrete path with MORE segments when
 *   that route param legally contains slashes (slash-bearing params)
 * TIER 3: Prefix fallback for multi-segment dynamic tails
 */
export function matchTestToSpecEndpoint(
  method: string,
  testPath: string,
  specEndpoints: SpecEndpoint[],
): SpecEndpoint | undefined {
  const methodUpper = method.toUpperCase();
  const sameMethod = specEndpoints.filter(e => e.method === methodUpper);

  // TIER 1 — exact match
  const exact = sameMethod.find(e => e.path === testPath);
  if (exact) return exact;

  // Normalize test path segments — replace dynamic tokens with sentinel __W__
  const testSegs = testPath.split('/').map(seg => isDynamic(seg) ? '__W__' : seg);

  // TIER 2 — same segment count, template match with scoring
  let bestCandidate: SpecEndpoint | undefined;
  let bestScore = -1;

  for (const endpoint of sameMethod) {
    const specSegs = endpoint.path.split('/').map(seg => /^\{.+\}$/.test(seg) ? '__W__' : seg);
    if (specSegs.length !== testSegs.length) continue;

    let score = 0;
    let mismatch = false;

    for (let i = 0; i < testSegs.length; i++) {
      const t = testSegs[i]!;
      const s = specSegs[i]!;
      if (t === '__W__' || s === '__W__') {
        // wildcard — counts but no score
        continue;
      }
      if (t === s) {
        score++;
      } else {
        mismatch = true;
        break;
      }
    }

    if (!mismatch && score > bestScore) {
      bestScore = score;
      bestCandidate = endpoint;
    }
  }

  if (bestCandidate) return bestCandidate;

  // TIER 2.5 — trailing-param template spanning
  // A spec template whose FINAL segment is a {param} may match a concrete
  // path with MORE segments when the param legally contains slashes — e.g.
  // GET /api/fs/exists/{filePath} matches
  // GET /api/fs/exists/nonexistent/path/xyz.txt (the {filePath} route param
  // absorbs the whole multi-segment tail). Only TRAILING params span
  // segments — middle params stay single-segment (TIER 2 territory) — and
  // equal segment counts remain TIER 2's. Without this tier, every concrete
  // path under a slash-bearing route param fails TIER 1/2, is (correctly)
  // refused phantom attribution by the TIER 3 guard, and then gets filed as
  // an "Unregistered route" false positive by collectUnregisteredRoutes().
  let spanCandidate: SpecEndpoint | undefined;
  let spanScore = -1;

  for (const endpoint of sameMethod) {
    const specSegs = endpoint.path.split('/').map(seg => /^\{.+\}$/.test(seg) ? '__W__' : seg);
    const lastSpecSeg = specSegs[specSegs.length - 1];
    // Must end in a {param} and have FEWER segments than the test path
    if (lastSpecSeg !== '__W__' || specSegs.length >= testSegs.length) continue;

    let score = 0;
    let mismatch = false;
    for (let i =  0; i < specSegs.length - 1; i++) {
      const t = testSegs[i]!;
      const s = specSegs[i]!;
      if (t === '__W__' || s === '__W__') continue;
      if (t === s) {
        score++;
      } else {
        mismatch = true;
        break;
      }
    }

    if (!mismatch && score > spanScore) {
      spanScore = score;
      spanCandidate = endpoint;
    }
  }

  if (spanCandidate) return spanCandidate;

  // TIER 3 — prefix fallback for multi-segment dynamic tails
  // Find the static prefix: segments before the first __W__
  const firstWild = testSegs.indexOf('__W__');

  // Guard: the prefix fallback exists for DYNAMIC tails — a test path like
  // /api/vc/workspaces/{id}/extra whose wildcard swallows spec segments.
  // A FULLY-STATIC path with no exact (TIER 1) or template (TIER 2) match is
  // an unregistered route (e.g. GET /api/stimulus where only
  // GET /api/stimulus/schema exists): attributing it to the spec child under
  // the same prefix manufactures phantom coverage and phantom spec drift —
  // a 405 observed on the unregistered route would be reported as an
  // undocumented code of the child endpoint. Leave it unmatched instead; it
  // surfaces via collectUnregisteredRoutes().
  if (firstWild < 0) return undefined;

  const staticSegs = testSegs.slice(0, firstWild);
  const staticPrefix = staticSegs.join('/');

  if (!staticPrefix) return undefined;

  const prefixCandidates = sameMethod.filter(e => {
    return e.path === staticPrefix ||
           e.path.startsWith(staticPrefix + '/');
  });

  if (prefixCandidates.length === 0) return undefined;

  // Pick spec path whose segment count is closest to testPath segment count
  const testSegCount = testSegs.length;
  prefixCandidates.sort((a, b) => {
    const aDiff = Math.abs(a.path.split('/').length - testSegCount);
    const bDiff = Math.abs(b.path.split('/').length - testSegCount);
    return aDiff - bDiff;
  });

  return prefixCandidates[0];
}

export function isDynamic(seg: string): boolean {
  return seg === '__placeholder__' ||
         seg.startsWith('${') ||
         (seg.includes('{') && seg.includes('}'));
}

/**
 * True when specPath's template matches testPath, allowing a TRAILING
 * {param} to absorb multiple concrete segments (slash-bearing route
 * params — TIER 2.5 semantics). Equal-segment-count template matches
 * (single-segment params) also count; middle params stay single-segment.
 */
export function templateMatchesPath(testPath: string, specPath: string): boolean {
  const specSegs = specPath.split('/').map(seg => /^\{.+\}$/.test(seg) ? '__W__' : seg);
  const testSegs = testPath.split('/').map(seg => isDynamic(seg) ? '__W__' : seg);

  const segsMatch = (count: number): boolean => {
    for (let i = 0; i < count; i++) {
      const t = testSegs[i]!;
      const s = specSegs[i]!;
      if (t === '__W__' || s === '__W__') continue;
      if (t !== s) return false;
    }
    return true;
  };

  // Equal segment count — TIER 2 template semantics
  if (specSegs.length === testSegs.length) return segsMatch(specSegs.length);

  // Trailing-param spanning — TIER 2.5 semantics
  if (specSegs.length < testSegs.length &&
      specSegs[specSegs.length - 1] === '__W__') {
    return segsMatch(specSegs.length - 1);
  }

  return false;
}

// ---------------------------------------------------------------------------
// Runtime ctx.http.* call attribution (#148)
// ---------------------------------------------------------------------------

/**
 * Attribute ctx.http.* call body fields to the spec endpoint each call
 * ACTUALLY hit — runtime request-body field tracking (#148).
 *
 * Test entries carry `httpCalls` (joined from run results): each call has a
 * method, a path, and the top-level field names of the body it sent. The
 * call's path (query string stripped) is matched with the same tiered
 * algorithm as real tests, so a call to `/api/graph/nodes/{concrete}/deep`
 * credits `POST /api/graph/nodes/{path}` — never a phantom endpoint.
 * Unmatched calls are skipped: route-level noise stays with the real test
 * entries via collectUnregisteredRoutes().
 *
 * Returns specKey ("METHOD /path") → set of field names sent to that endpoint.
 * computeBodyFieldCoverage() merges these into each endpoint's tested-field set.
 */
export function collectHttpCallFieldCoverage(
  testEntries: TestEntry[],
  specEndpoints: SpecEndpoint[],
): Map<string, Set<string>> {
  const coverage = new Map<string, Set<string>>();
  for (const test of testEntries) {
    if (!test.httpCalls) continue;
    for (const call of test.httpCalls) {
      if (!call.fields || call.fields.length === 0) continue;
      const qIdx = call.path.indexOf('?');
      const stripped = qIdx >= 0 ? call.path.slice(0, qIdx) : call.path;
      const ep = matchTestToSpecEndpoint(call.method, stripped, specEndpoints);
      if (!ep) continue;
      const key = `${ep.method} ${ep.path}`;
      let fields = coverage.get(key);
      if (!fields) {
        fields = new Set<string>();
        coverage.set(key, fields);
      }
      for (const field of call.fields) fields.add(field);
    }
  }
  return coverage;
}

/**
 * Collect tests that matched no spec endpoint — they hit routes absent from
 * the spec (unregistered method+path). These are route-level observations,
 * NOT per-endpoint spec drift: the observed status belongs to a route the
 * spec does not describe, so attaching it to any spec endpoint would be
 * fabricated (that was the phantom-drift bug — see the TIER 3 guard).
 *
 * `registeredMethods` lists the spec methods that DO exist for the path:
 *   - exact methods first (same literal path), e.g. ['POST'] for a
 *     405 method-guard test on a POST-only route;
 *   - otherwise template matches (same trailing-span semantics as the
 *     matcher), noted as "GET (template /api/graph/nodes/{path})" so a
 *     method-guard residual on a registered route pattern stays honest
 *     about what the spec actually registers;
 *   - [] → the path is entirely unknown to the spec.
 *
 * MCP / JSON-RPC tests (jsonrpcMethod set) are excluded — they are reported
 * by the dedicated MCP coverage section.
 */
export function collectUnregisteredRoutes(
  testEntries: TestEntry[],
  specEndpoints: SpecEndpoint[],
): UnregisteredRoute[] {
  const routes: UnregisteredRoute[] = [];
  for (const test of testEntries) {
    if (test.matchedSpecKey) continue;
    if (test.jsonrpcMethod) continue;
    const exactMethods = specEndpoints
      .filter(ep => ep.path === test.staticPath)
      .map(ep => ep.method);
    const registeredMethods = exactMethods.length > 0
      ? exactMethods
      : specEndpoints
          .filter(ep => templateMatchesPath(test.staticPath, ep.path))
          .map(ep => `${ep.method} (template ${ep.path})`);
    routes.push({
      method: test.method,
      path: test.staticPath,
      testName: test.name,
      testFile: test.file,
      expectedStatus: test.expectedStatus,
      observedStatus: test.runResult?.httpStatus,
      registeredMethods,
    });
  }
  return routes;
}
