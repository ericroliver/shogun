/**
 * src/tests/absent-content-type.test.ts
 *
 * Unit tests for the "absent Content-Type" capability (#163).
 *
 * The sentinel value `none`:
 *   - request-block `content_type: none` → backends do NOT inject the
 *     default Content-Type (unix + powershell)
 *   - ctx.http opts `headers: { 'Content-Type': 'none' }` → the seeded
 *     Content-Type is stripped before the request goes out (TS + plain-JS
 *     wrappers)
 *
 * Loopback servers record received headers; 127.0.0.1 is used explicitly
 * because localhost may resolve IPv6-first while the server binds IPv4 only.
 *
 * Run with:
 *   npx tsx --test src/tests/absent-content-type.test.ts
 */

import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { executeRequest } from '../backends/unix-backend.js';
import { buildPsHeaders } from '../backends/powershell-backend.js';
import { runScript, buildPlainJsWrapper, serializeContext } from '../scripter.js';
import { isNoneContentType } from '../body-utils.js';
import type { ShogunRequest, EnvVars } from '../types.js';
import type { ScriptContext } from '../scripter.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface RecordedRequest {
  headers: Record<string, string | string[] | undefined>;
  body?: string;
}

async function startRecordingServer(): Promise<{
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const headerCopy: Record<string, string | string[] | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (!['host', 'connection', 'content-length', 'transfer-encoding'].includes(k)) {
          headerCopy[k] = v;
        }
      }
      requests.push({ headers: headerCopy, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return { baseUrl: `http://127.0.0.1:${port}`, requests, close };
}

function makeRequest(url: string, body?: unknown): ShogunRequest {
  return {
    method: 'POST',
    url,
    path: '/',
    headers: {},
    params: {},
    ...(body !== undefined ? { body } : {}),
  };
}

const env: EnvVars = {};

// ---------------------------------------------------------------------------
// isNoneContentType (sentinel helper)
// ---------------------------------------------------------------------------

describe('isNoneContentType()', () => {
  test('matches the sentinel case-insensitively with surrounding whitespace', () => {
    assert.equal(isNoneContentType('none'), true);
    assert.equal(isNoneContentType(' None '), true);
    assert.equal(isNoneContentType('NONE'), true);
  });

  test('real content types do not match', () => {
    assert.equal(isNoneContentType('application/json'), false);
    assert.equal(isNoneContentType('multipart/form-data'), false);
    assert.equal(isNoneContentType(undefined), false);
    assert.equal(isNoneContentType(null), false);
    assert.equal(isNoneContentType(''), false);
  });
});

// ---------------------------------------------------------------------------
// Request block: unix backend
// ---------------------------------------------------------------------------

describe('content_type: none — unix backend (curl)', () => {
  let server: Awaited<ReturnType<typeof startRecordingServer>>;

  beforeEach(async () => {
    server = await startRecordingServer();
  });

  afterEach(async () => {
    await server.close();
  });

  test('body request with contentType none carries NO Content-Type header', async () => {
    const res = await executeRequest(makeRequest(`${server.baseUrl}/echo`, { a: 1 }), env, {
      contentType: 'none',
    });
    assert.equal(res.status, 200);
    const req = server.requests[0];
    assert.ok(req);
    assert.equal(req.headers['content-type'], undefined, 'Content-Type must be absent');
    assert.deepEqual(JSON.parse(req.body ?? '{}'), { a: 1 });
  });

  test('default injection still applies when no sentinel is set', async () => {
    await executeRequest(makeRequest(`${server.baseUrl}/echo`, { a: 1 }), env, {});
    const req = server.requests[0];
    assert.ok(req);
    assert.equal(req.headers['content-type'], 'application/json');
  });

  test('explicit Content-Type header wins over the sentinel', async () => {
    const r = makeRequest(`${server.baseUrl}/echo`, { a: 1 });
    r.headers['Content-Type'] = 'text/plain';
    await executeRequest(r, env, { contentType: 'none' });
    const req = server.requests[0];
    assert.ok(req);
    assert.equal(req.headers['content-type'], 'text/plain');
  });
});

// ---------------------------------------------------------------------------
// Request block: powershell backend helper
// ---------------------------------------------------------------------------

describe('content_type: none — buildPsHeaders (powershell backend)', () => {
  const req: ShogunRequest = {
    method: 'POST', url: 'http://x', path: '/', headers: {}, params: {},
  };

  test('sentinel suppresses the seeded Content-Type', () => {
    const headers = buildPsHeaders(req, env, true, 'none'); // "none" sentinel handled inside buildPsHeaders
    assert.equal(headers['Content-Type'], undefined);
    assert.equal(headers['Accept'], 'application/json');
  });

  test('default still injected when no contentType passed explicitly', () => {
    const headers = buildPsHeaders(req, env); // default parameter unchanged for compat
    assert.equal(headers['Content-Type'], 'application/json');
  });

  test('request-level Content-Type header overrides the default', () => {
    const r = { ...req, headers: { 'Content-Type': 'text/plain' } };
    const headers = buildPsHeaders(r, env, true, undefined);
    assert.equal(headers['Content-Type'], 'text/plain');
  });
});

// ---------------------------------------------------------------------------
// ctx.http: scripter wrappers (TS + plain-JS)
// ---------------------------------------------------------------------------

describe('content_type: none — ctx.http wrappers', () => {
  let server: Awaited<ReturnType<typeof startRecordingServer>>;

  beforeEach(async () => {
    server = await startRecordingServer();
  });

  afterEach(async () => {
    await server.close();
  });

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
    } as ScriptContext;
  }

  test('TS wrapper: opts Content-Type "none" sentinel sends NO Content-Type', async () => {
    const result = await runScript(
      `const res = await ctx.http.post('/api/workspace/meta', { protected: true }, { headers: { 'Content-Type': 'none' } });
       return res;`,
      makeCtx(server.baseUrl)
    );
    assert.equal(result.error, undefined, result.error ?? '');
    const req = server.requests[0];
    assert.ok(req);
    assert.equal(req.headers['content-type'], undefined, 'Content-Type must be absent');
    assert.deepEqual(JSON.parse(req.body ?? '{}'), { protected: true });
  });

  test('TS wrapper: without the sentinel the default Content-Type is still sent', async () => {
    await runScript(
      `await ctx.http.post('/api/workspace/meta', { protected: true });`,
      makeCtx(server.baseUrl),
    );
    const req = server.requests[0];
    assert.ok(req);
    assert.equal(req.headers['content-type'], 'application/json');
  });

  test('TS wrapper: explicit real CT value in opts is honored', async () => {
    await runScript(
      `await ctx.http.post('/api/workspace/meta', { protected: true }, { headers: { 'Content-Type': 'text/plain' } });`,
      makeCtx(server.baseUrl),
    );
    const req = server.requests[0];
    assert.ok(req);
    assert.equal(req.headers['content-type'], 'text/plain');
  });

  test('plain-JS wrapper: sentinel stripped too', async () => {
    // The plain-JS wrapper is the Bun-binary execution path; execute it
    // directly here under Node via AsyncFunction (mirrors runScriptBun).
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
      ...args: string[]
    ) => () => Promise<unknown>;
    const ctxData = serializeContext(makeCtx(server.baseUrl));
    const wrapper = buildPlainJsWrapper(
      `var res = await ctx.http.post('/api/workspace/meta', { protected: true }, { headers: { 'Content-Type': 'NONE' } });`,
      ctxData,
      {},
    );
    const fn = new AsyncFunction(wrapper);
    await fn();
    const req = server.requests[0];
    assert.ok(req);
    assert.equal(req.headers['content-type'], undefined, 'Content-Type must be absent (case-insensitive sentinel)');
    assert.deepEqual(JSON.parse(req.body ?? '{}'), { protected: true });
  });
});
