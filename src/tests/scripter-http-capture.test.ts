/**
 * src/tests/scripter-http-capture.test.ts
 *
 * Runtime request-body field tracking (#148): execute real scripts through
 * runScript() against a local 127.0.0.1 server and assert that every
 * ctx.http.* call is captured (method, path, body-as-passed) in
 * ScriptRunResult.httpCalls.
 *
 * Unlike scripter-pure.test.ts these tests DO execute scripts — but only
 * against an ephemeral loopback server (no external service).
 *
 * The wrapper's fetch targets BASE_URL from the injected env; 127.0.0.1 is
 * used explicitly because localhost may resolve IPv6-first while the
 * loopback server binds IPv4 only.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { runScript } from '../scripter.js';
import type { ScriptContext } from '../scripter.js';
import type { ShogunRequest } from '../types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Start an ephemeral loopback JSON server; returns its base URL. */
async function startLoopbackServer(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const close = () => new Promise<void>(resolve => server.close(() => resolve()));
  return { baseUrl: `http://127.0.0.1:${port}`, close };
}

function makeCtx(baseUrl: string): ScriptContext {
  const request: ShogunRequest = {
    method: 'GET',
    path: '/api/test',
    url: `${baseUrl}/api/test`,
    headers: { Accept: 'application/json' },
    params: {},
  };
  return {
    env: { BASE_URL: baseUrl },
    vars: {},
    request,
    scriptsDir: '/nonexistent-scripts-dir',
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('runScript() ctx.http.* call capture (#148)', () => {
  test('captures a ctx.http.post call with its object body', async () => {
    const { baseUrl, close } = await startLoopbackServer();
    try {
      const script = [
        "const payload = { name: 'dynamic-' + Date.now(), config: { mode: 'on' } };",
        'const res = await ctx.http.post("/api/things", payload);',
        'ctx.assert(res.status === 200, "post failed");',
      ].join('\n');
      const result = await runScript(script, makeCtx(baseUrl));

      assert.ok(result.passed, `script should pass: ${result.error}`);
      assert.equal(result.httpCalls?.length, 1);
      const call = result.httpCalls![0]!;
      assert.equal(call.method, 'POST'); // ctx.http.post routes to __httpCall('POST', …)
      assert.equal(call.path, '/api/things');
      // Body captured EXACTLY as passed (pre-serialisation, variable-built)
      const body = call.body as { name: string; config: { mode: string } };
      assert.ok(body.name.startsWith('dynamic-'), `name should be dynamic-*: ${body.name}`);
      assert.equal(typeof body.name.split('dynamic-')[1], 'string');
      assert.deepEqual(body.config, { mode: 'on' });
    } finally {
      await close();
    }
  });

  test('captures multiple calls and preserves order (post + patch + get)', async () => {
    const { baseUrl, close } = await startLoopbackServer();
    try {
      const script = [
        'await ctx.http.post("/api/a", { alpha: 1 });',
        'await ctx.http.patch("/api/b", { beta: 2 });',
        'await ctx.http.get("/api/c");',
      ].join('\n');
      const result = await runScript(script, makeCtx(baseUrl));

      assert.ok(result.passed, `script should pass: ${result.error}`);
      assert.equal(result.httpCalls?.length, 3);
      assert.deepEqual(result.httpCalls!.map(c => c.method), ['POST', 'PATCH', 'GET']);
      assert.deepEqual(result.httpCalls!.map(c => c.path), ['/api/a', '/api/b', '/api/c']);
      assert.deepEqual(result.httpCalls![0]!.body, { alpha: 1 });
      assert.deepEqual(result.httpCalls![1]!.body, { beta: 2 });
      assert.equal(result.httpCalls![2]!.body, undefined); // get → no body
    } finally {
      await close();
    }
  });

  test('captures a string body as passed (JSON.stringify in the script)', async () => {
    const { baseUrl, close } = await startLoopbackServer();
    try {
      const script = 'await ctx.http.post("/api/s", JSON.stringify({ gamma: 3 }));';
      const result = await runScript(script, makeCtx(baseUrl));

      assert.ok(result.passed, `script should pass: ${result.error}`);
      assert.equal(result.httpCalls?.length, 1);
      // The raw STRING is captured — field extraction happens host-side
      assert.equal(result.httpCalls![0]!.body, JSON.stringify({ gamma: 3 }));
    } finally {
      await close();
    }
  });

  test('captures calls with absolute URLs and query strings', async () => {
    const { baseUrl, close } = await startLoopbackServer();
    try {
      const script = `await ctx.http.put("${baseUrl}/api/abs?x=1", { delta: 4 });`;
      const result = await runScript(script, makeCtx(baseUrl));

      assert.ok(result.passed, `script should pass: ${result.error}`);
      assert.equal(result.httpCalls?.length, 1);
      assert.equal(result.httpCalls![0]!.method, 'PUT');
      assert.equal(result.httpCalls![0]!.path, `${baseUrl}/api/abs?x=1`);
      assert.deepEqual(result.httpCalls![0]!.body, { delta: 4 });
    } finally {
      await close();
    }
  });

  test('captures no calls for scripts that make none (httpCalls empty, not undefined)', async () => {
    const { baseUrl, close } = await startLoopbackServer();
    try {
      const result = await runScript('ctx.log("no calls");', makeCtx(baseUrl));
      assert.ok(result.passed);
      assert.deepEqual(result.httpCalls, []);
    } finally {
      await close();
    }
  });
});