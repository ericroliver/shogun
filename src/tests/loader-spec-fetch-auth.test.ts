/**
 * src/tests/loader-spec-fetch-auth.test.ts
 *
 * Unit tests for authenticated remote spec fetch (#161).
 *
 * Executes fetchSpec() against an ephemeral 127.0.0.1 loopback server that
 * records received request headers. The server returns 401 when no
 * Authorization header is present, mirroring an authed spec endpoint —
 * 127.0.0.1 is used explicitly because localhost may resolve IPv6-first
 * while the loopback server binds IPv4 only.
 *
 * Covers:
 *   - Authorization derived from env AUTH_TOKEN (Bearer normalization)
 *   - config.spec.headers layered over AUTH_TOKEN (takes precedence)
 *   - no auth header when AUTH_TOKEN absent
 *   - local-file spec sources bypass HTTP entirely
 *
 * Run with:
 *   npx tsx --test src/tests/loader-spec-fetch-auth.test.ts
 */

import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchSpec } from '../loader.js';
import type { ShogunConfig, EnvVars } from '../types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface RecordedRequest {
  headers: Record<string, string | string[] | undefined>;
  url: string;
}

/**
 * Start an ephemeral loopback server that records request headers.
 * Returns 401 unless the request carries an Authorization header —
 * a miniature "authed spec endpoint".
 */
async function startAuthedSpecServer(): Promise<{
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const headerCopy: Record<string, string | string[] | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!['host', 'connection', 'content-length', 'transfer-encoding'].includes(k)) {
        headerCopy[k] = v;
      }
    }
    requests.push({ headers: headerCopy, url: req.url ?? '/' });
    if (!req.headers['authorization']) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ openapi: '3.0.0', info: { title: 'loopback', version: '1' }, paths: {} }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const close = () =>
    new Promise<void>((resolve) => server.close(() => resolve()));
  return { baseUrl: `http://127.0.0.1:${port}`, requests, close };
}

function makeEnv(overrides: Partial<EnvVars> = {}): EnvVars {
  return { BASE_URL: 'http://unused', ...overrides };
}

function makeConfig(overrides: Partial<ShogunConfig> = {}): ShogunConfig {
  return { version: 1, ...overrides } as ShogunConfig;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('authenticated remote spec fetch (#161)', () => {
  let server: Awaited<ReturnType<typeof startAuthedSpecServer>>;

  beforeEach(async () => {
    server = await startAuthedSpecServer();
  });

  afterEach(async () => {
    await server.close();
  });

  test('full-URL fetch attaches Authorization from AUTH_TOKEN (normalized to Bearer)', async () => {
    const result = await fetchSpec(
      `${server.baseUrl}/openapi/v1.json`,
      makeConfig(),
      makeEnv({ AUTH_TOKEN: 'tok_secret123' }),
    );
    assert.equal(result.sourceType, 'full-url');
    assert.equal(result.resolvedUrl, `${server.baseUrl}/openapi/v1.json`);
    const req = server.requests.find((r) => r.url === '/openapi/v1.json');
    assert.ok(req, 'request should have reached the server');
    assert.equal(req.headers['authorization'], 'Bearer tok_secret123');
  });

  test('AUTH_TOKEN already carrying a Bearer prefix passes through unchanged', async () => {
    await fetchSpec(
      `${server.baseUrl}/openapi/v1.json`,
      makeConfig(),
      makeEnv({ AUTH_TOKEN: 'Bearer tok_prefixed' }),
    );
    const req = server.requests.find((r) => r.url === '/openapi/v1.json');
    assert.ok(req);
    assert.equal(req.headers['authorization'], 'Bearer tok_prefixed');
  });

  test('spec.path from config + BASE_URL resolution attaches Authorization', async () => {
    const config = makeConfig({ spec: { path: 'openapi/v1.json' } });
    const result = await fetchSpec(
      undefined, // no positional source — exercises config.spec.path fallback
      config,
      makeEnv({ BASE_URL: server.baseUrl, AUTH_TOKEN: 'tok_cfg' }),
    );
    assert.equal(result.sourceType, 'relative-url');
    assert.equal(result.resolvedUrl, `${server.baseUrl}/openapi/v1.json`);
    const req = server.requests.find((r) => r.url === '/openapi/v1.json');
    assert.ok(req);
    assert.equal(req.headers['authorization'], 'Bearer tok_cfg');
  });

  test('relative-URL spec path with AUTH_TOKEN sends Authorization on the resolved URL', async () => {
    const result = await fetchSpec(
      'openapi/v1.json',
      makeConfig(),
      makeEnv({ BASE_URL: server.baseUrl, AUTH_TOKEN: 'tok_rel' }),
    );
    assert.equal(result.sourceType, 'relative-url');
    assert.equal(result.resolvedUrl, `${server.baseUrl}/openapi/v1.json`);
    const req = server.requests.find((r) => r.url === '/openapi/v1.json');
    assert.ok(req);
    assert.equal(req.headers['authorization'], 'Bearer tok_rel');
  });

  test('spec.headers config headers are sent and override AUTH_TOKEN-derived Authorization', async () => {
    const config = makeConfig({
      spec: {
        path: 'openapi/v1.json',
        headers: {
          'Authorization': 'ApiKey custom-key',
          'X-Custom-Header': 'custom-value',
        },
      },
    });
    await fetchSpec('openapi/v1.json', config, makeEnv({ BASE_URL: server.baseUrl, AUTH_TOKEN: 'tok_overridden' }));
    const req = server.requests.find((r) => r.url === '/openapi/v1.json');
    assert.ok(req);
    assert.equal(req.headers['authorization'], 'ApiKey custom-key');
    assert.equal(req.headers['x-custom-header'], 'custom-value');
  });

  test('401 is thrown when the endpoint rejects the request (no AUTH_TOKEN set)', async () => {
    await assert.rejects(
      () => fetchSpec(`${server.baseUrl}/openapi/v1.json`, makeConfig(), makeEnv()),
      /401/,
    );
  });

  test('local-file spec source never goes through HTTP', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shogun-spec-'));
    const specPath = join(dir, 'spec.json');
    writeFileSync(specPath, JSON.stringify({ openapi: '3.0.0', paths: {} }));
    try {
      const result = await fetchSpec(specPath, makeConfig(), makeEnv());
      assert.equal(result.sourceType, 'local-file');
      assert.equal(server.requests.length, 0, 'no HTTP requests should have been made');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
