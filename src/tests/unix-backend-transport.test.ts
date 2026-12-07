/**
 * src/tests/unix-backend-transport.test.ts
 *
 * Integration-style unit tests for the Unix backend HTTP transport:
 *
 *   - Transport failures (DNS failure, connection refused, timeout, TLS
 *     error) reject with CurlTransportError including exit code and stderr
 *   - exit 28 (--max-time) with a response already received resolves with
 *     the captured status + partial response (persistent SSE streams, #108);
 *     exit 28 with NO response (connect/silent timeout) still rejects
 *   - parseResponseHeaders parses CRLF-terminated curl -D - output (#109) —
 *     real curl responses yield parsed headers, which activates SSE
 *     auto-parse: text/event-stream responses expose a parsed structured
 *     body + events array (raw text stays on ctx.response.raw)
 *   - HTTP 4xx/5xx responses remain *valid responses* (no throw)
 *   - Authorization auto-injection detects existing headers case-insensitively
 *     and honors explicit empty values as opt-out
 *   - SHOGUN_DEBUG output never leaks secrets (headers, sensitive query params)
 *
 * Uses only local resources: loopback HTTP servers, a closed port, and a
 * reserved-invalid DNS name. Requires `curl` on PATH (CI runners have it).
 */

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as net from 'node:net';
import { executeRequest, CurlTransportError, parseResponseHeaders } from '../backends/unix-backend.js';
import type { ShogunRequest, ShogunResponse } from '../types.js';

// ---------------------------------------------------------------------------
// Local server helpers
// ---------------------------------------------------------------------------

const servers: Array<http.Server | net.Server> = [];

function trackServer<T extends http.Server | net.Server>(s: T): T {
  servers.push(s);
  return s;
}

/** Loopback HTTP server that echoes received headers as a JSON body. */
function startEchoServer(): Promise<number> {
  return new Promise((resolve) => {
    const server = trackServer(http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ headers: req.headers }));
    }));
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as net.AddressInfo).port);
    });
  });
}

/** Loopback HTTP server that accepts connections but never responds. */
function startSilentServer(): Promise<number> {
  return new Promise((resolve) => {
    const server = trackServer(http.createServer(() => {
      // Intentionally never respond — forces curl --max-time timeout
    }));
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as net.AddressInfo).port);
    });
  });
}

/**
 * Loopback SSE server: sends 200 + text/event-stream headers plus one event,
 * then holds the stream open forever (persistent stream). curl is killed by
 * --max-time mid-stream — exit 28 AFTER a response was received.
 */
function startPersistentSseServer(): Promise<number> {
  return new Promise((resolve) => {
    const server = trackServer(http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: connected\ndata: {"ok":true}\n\n');
      // Intentionally never end — the stream stays open until max-time kills curl
    }));
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as net.AddressInfo).port);
    });
  });
}

/** Find a free port, then stop listening — connections to it get refused. */
function getClosedPort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

after(async () => {
  await Promise.all(
    servers.map(
      (s) => new Promise<void>((resolve) => s.close(() => resolve())),
    ),
  );
});

function makeRequest(url: string, headers: Record<string, string> = {}): ShogunRequest {
  return {
    method: 'GET',
    url,
    path: '/',
    headers,
    params: {},
  };
}

// ---------------------------------------------------------------------------
// Transport failures reject with CurlTransportError (#31)
// ---------------------------------------------------------------------------

describe('executeRequest() — transport failures', () => {

  test('connection refused rejects with CurlTransportError (exit 7)', async () => {
    const port = await getClosedPort();
    await assert.rejects(
      executeRequest(makeRequest(`http://127.0.0.1:${port}/`), {}, { timeout: 5 }),
      (err: unknown) => {
        assert.ok(err instanceof CurlTransportError, `expected CurlTransportError, got: ${err}`);
        assert.equal(err.exitCode, 7);
        assert.match(err.message, /exit code 7/);
        return true;
      },
    );
  });

  test('DNS failure rejects with CurlTransportError (exit 6)', async () => {
    // .invalid TLD is reserved (RFC 2606) — resolution always fails
    const host = `shogun-dns-test-${Date.now()}.invalid`;
    await assert.rejects(
      executeRequest(makeRequest(`http://${host}/`), {}, { timeout: 5 }),
      (err: unknown) => {
        assert.ok(err instanceof CurlTransportError, `expected CurlTransportError, got: ${err}`);
        assert.equal(err.exitCode, 6);
        assert.match(err.message, /Could not resolve host/);
        return true;
      },
    );
  });

  test('timeout rejects with CurlTransportError (exit 28)', async () => {
    const port = await startSilentServer();
    await assert.rejects(
      executeRequest(makeRequest(`http://127.0.0.1:${port}/`), {}, { timeout: 1 }),
      (err: unknown) => {
        assert.ok(err instanceof CurlTransportError, `expected CurlTransportError, got: ${err}`);
        assert.equal(err.exitCode, 28);
        return true;
      },
    );
  });

  test('TLS error (https:// to plain HTTP server) rejects with CurlTransportError', async () => {
    const port = await startEchoServer();
    await assert.rejects(
      executeRequest(makeRequest(`https://127.0.0.1:${port}/`), {}, { timeout: 5 }),
      (err: unknown) => {
        assert.ok(err instanceof CurlTransportError, `expected CurlTransportError, got: ${err}`);
        // 35 = SSL connect error, 56 = recv failure during TLS handshake
        assert.ok(
          err.exitCode === 35 || err.exitCode === 56,
          `expected TLS-related exit code 35 or 56, got ${err.exitCode}`,
        );
        return true;
      },
    );
  });

  test('transport error message includes sanitized stderr and exit code', async () => {
    const port = await getClosedPort();
    await assert.rejects(
      executeRequest(makeRequest(`http://127.0.0.1:${port}/`), {}, { timeout: 5 }),
      (err: unknown) => {
        assert.ok(err instanceof CurlTransportError);
        assert.match(err.message, /curl transport failure \(exit code 7\)/);
        assert.match(err.message, /Failed to connect/);
        return true;
      },
    );
  });
});

// ---------------------------------------------------------------------------
// exit 28 (max-time) with a received response — partial capture (#108)
// ---------------------------------------------------------------------------

describe('executeRequest() — exit 28 with received response', () => {

  test('persistent SSE stream killed by max-time resolves with status + captured response', async () => {
    const port = await startPersistentSseServer();
    const response = await executeRequest(
      makeRequest(`http://127.0.0.1:${port}/stream`, { Accept: 'text/event-stream' }),
      {},
      { timeout: 1 },
    );
    // #108 contract: status captured from the sentinel, partial body
    // captured verbatim from the body file. Since #109 (CRLF header fix)
    // activates SSE auto-parse, the verbatim text lives on .raw and body
    // is the parsed structured data instead.
    assert.equal(response.status, 200);
    assert.ok(
      typeof response.raw === 'string' && response.raw.includes('event: connected'),
      `partial SSE body must be captured verbatim on .raw, got: ${JSON.stringify(response.raw).slice(0, 200)}`,
    );
    // #109 contract: real curl CRLF headers now parse, so content-type
    // reaches the SSE auto-parse path — body/events are structured.
    assert.match(response.headers['content-type'] ?? '', /text\/event-stream/);
    assert.notEqual(response.body, response.raw);
    assert.deepEqual(response.body, { ok: true });
  });

  test('captured exit-28 response exposes SSE events via auto-parse', async () => {
    // #109: with CRLF headers parsing, the text/event-stream content-type
    // reaches the auto-parse path — the captured partial stream is parsed
    // into a structured events array (available as ctx.response.events).
    const port = await startPersistentSseServer();
    const response = await executeRequest(
      makeRequest(`http://127.0.0.1:${port}/stream`, { Accept: 'text/event-stream' }),
      {},
      { timeout: 1 },
    );
    assert.equal(response.status, 200);
    assert.ok(Array.isArray(response.events), 'SSE events should be auto-parsed from the partial body');
    assert.ok(
      (response.events as Array<{ event?: string }>).some((e) => e.event === 'connected'),
      'the "connected" event must be present in the captured events',
    );
  });

  test('exit 28 with NO response (silent server) still rejects with CurlTransportError', async () => {
    // Companion to the exit-28 timeout test above: this pins the boundary of
    // the #108 fix — only timeouts that already received a response are
    // captured; a connect/silent timeout (sentinel status 000) stays a
    // genuine transport failure.
    const port = await startSilentServer();
    await assert.rejects(
      executeRequest(makeRequest(`http://127.0.0.1:${port}/`), {}, { timeout: 1 }),
      (err: unknown) => {
        assert.ok(err instanceof CurlTransportError, `expected CurlTransportError, got: ${err}`);
        assert.equal(err.exitCode, 28);
        return true;
      },
    );
  });
});

// ---------------------------------------------------------------------------
// parseResponseHeaders — CRLF handling (#109)
// ---------------------------------------------------------------------------

describe('parseResponseHeaders() — CRLF header parsing', () => {

  test('parses CRLF-terminated headers from curl -D - output', () => {
    // curl -D - emits HTTP wire format: CRLF line endings. split('\n') left
    // a trailing \r on each header line that the regex could never match
    // (`.` does not match \r), so real curl responses parsed to {} (#109).
    const stdout = 'HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nX-Custom: a\r\n\r\n\n__SHOGUN_STATUS__200__SHOGUN_TIME__1.0';
    const headers = parseResponseHeaders(stdout);
    assert.equal(headers['content-type'], 'text/event-stream');
    assert.equal(headers['x-custom'], 'a');
    assert.equal(headers['http/1.1'], undefined);
    assert.equal(Object.keys(headers).length, 2);
  });

  test('still parses LF-only header output (non-curl callers)', () => {
    const stdout = 'HTTP/1.1 200 OK\nContent-Type: application/json\n\n__SHOGUN_STATUS__200__SHOGUN_TIME__0.1';
    const headers = parseResponseHeaders(stdout);
    assert.equal(headers['content-type'], 'application/json');
  });
});

// ---------------------------------------------------------------------------
// HTTP error responses are valid responses, not transport failures (#31)
// ---------------------------------------------------------------------------

describe('executeRequest() — HTTP error statuses remain valid responses', () => {

  test('HTTP 500 resolves normally with status 500', async () => {
    const server = trackServer(http.createServer((req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'boom' }));
    }));
    const port: number = await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
    });

    const response = await executeRequest(
      makeRequest(`http://127.0.0.1:${port}/`), {}, { timeout: 5 },
    );
    assert.equal(response.status, 500);
    assert.deepEqual(response.body, { error: 'boom' });
  });

  test('HTTP 404 resolves normally with status 404', async () => {
    const server = trackServer(http.createServer((req, res) => {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    }));
    const port: number = await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
    });

    const response = await executeRequest(
      makeRequest(`http://127.0.0.1:${port}/`), {}, { timeout: 5 },
    );
    assert.equal(response.status, 404);
    assert.equal(response.raw, 'not found');
  });
});

// ---------------------------------------------------------------------------
// Authorization auto-injection is case-insensitive (#35)
// ---------------------------------------------------------------------------

describe('executeRequest() — Authorization auto-injection', () => {
  const env = { AUTH_TOKEN: 'test-token-123' };

  test('injects Bearer token when no Authorization header is set', async () => {
    const port = await startEchoServer();
    const response = await executeRequest(
      makeRequest(`http://127.0.0.1:${port}/`), env, { timeout: 5 },
    );
    const body = response.body as { headers: Record<string, string> };
    assert.equal(body.headers['authorization'], 'Bearer test-token-123');
  });

  test('does not inject when lowercase authorization header is present', async () => {
    const port = await startEchoServer();
    const response = await executeRequest(
      makeRequest(`http://127.0.0.1:${port}/`, { authorization: 'Custom scheme' }),
      env,
      { timeout: 5 },
    );
    const body = response.body as { headers: Record<string, string> };
    assert.equal(body.headers['authorization'], 'Custom scheme');
  });

  test('does not inject when UPPERCASE AUTHORIZATION header is present', async () => {
    const port = await startEchoServer();
    const response = await executeRequest(
      makeRequest(`http://127.0.0.1:${port}/`, { AUTHORIZATION: 'Custom scheme' }),
      env,
      { timeout: 5 },
    );
    const body = response.body as { headers: Record<string, string> };
    assert.equal(body.headers['authorization'], 'Custom scheme');
  });

  test('explicit empty authorization header suppresses injection (opt-out)', async () => {
    const port = await startEchoServer();
    const response = await executeRequest(
      makeRequest(`http://127.0.0.1:${port}/`, { authorization: '' }),
      env,
      { timeout: 5 },
    );
    const body = response.body as { headers: Record<string, string> };
    assert.equal(body.headers['authorization'], undefined);
  });

  test('autoInjectAuth: false disables injection', async () => {
    const port = await startEchoServer();
    const response = await executeRequest(
      makeRequest(`http://127.0.0.1:${port}/`), env, { timeout: 5, autoInjectAuth: false },
    );
    const body = response.body as { headers: Record<string, string> };
    assert.equal(body.headers['authorization'], undefined);
  });

  test('explicit Authorization header (canonical casing) still suppresses injection', async () => {
    const port = await startEchoServer();
    const response = await executeRequest(
      makeRequest(`http://127.0.0.1:${port}/`, { Authorization: 'Basic abc' }),
      env,
      { timeout: 5 },
    );
    const body = response.body as { headers: Record<string, string> };
    assert.equal(body.headers['authorization'], 'Basic abc');
  });
});

// ---------------------------------------------------------------------------
// SHOGUN_DEBUG output never leaks secrets (#30)
// ---------------------------------------------------------------------------

describe('executeRequest() — debug output redaction', () => {

  test('SHOGUN_DEBUG curl-args output redacts Authorization and sensitive query params', async () => {
    const port = await startEchoServer();

    // Capture process.stderr and console.error output
    const chunks: string[] = [];
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    const origConsoleError = console.error;
    (process.stderr.write as unknown) = ((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
      return true;
    }) as typeof process.stderr.write;
    console.error = (...args: unknown[]) => {
      chunks.push(args.map(String).join(' ') + '\n');
    };

    const prevDebug = process.env.SHOGUN_DEBUG;
    process.env.SHOGUN_DEBUG = '1';

    try {
      const response: ShogunResponse = await executeRequest(
        makeRequest(
          `http://127.0.0.1:${port}/?token=sekret-token-value`,
          { Authorization: 'Bearer sekret-token-value', 'X-API-Key': 'sekret-api-key' },
        ),
        { AUTH_TOKEN: 'sekret-token-value' },
        { timeout: 5 },
      );
      assert.equal(response.status, 200);
    } finally {
      if (prevDebug === undefined) delete process.env.SHOGUN_DEBUG;
      else process.env.SHOGUN_DEBUG = prevDebug;
      (process.stderr.write as unknown) = origStderrWrite;
      console.error = origConsoleError;
    }

    const debugOutput = chunks.join('');
    assert.ok(debugOutput.includes('curl-args'), 'debug output should include curl-args line');
    assert.ok(!debugOutput.includes('sekret-token-value'), `secret leaked in debug output:\n${debugOutput}`);
    assert.ok(!debugOutput.includes('sekret-api-key'), `api key leaked in debug output:\n${debugOutput}`);
    assert.ok(debugOutput.includes('[REDACTED]'), 'redaction marker should appear in debug output');
  });
});

// ---------------------------------------------------------------------------
// Multipart / Content-Type regression (manual vs native multipart)
// ---------------------------------------------------------------------------

/** Loopback HTTP server that echoes headers AND raw body back. */
function startBodyEchoServer(): Promise<number> {
  return new Promise((resolve) => {
    const server = trackServer(http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      });
    }));
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
  });
}

describe('executeRequest() — manual multipart body preserves Content-Type and body', () => {
  test('manual multipart string body: header + body sent verbatim', async () => {
    const port = await startBodyEchoServer();
    const boundary = 'shogun123';
    const manualBody =
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="text"\r\n\r\n` +
      `hello\r\n` +
      `--${boundary}--\r\n`;
    const req: ShogunRequest = {
      method: 'POST',
      url: `http://127.0.0.1:${port}/upload`,
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      body: manualBody,
    } as unknown as ShogunRequest;
    const res = await executeRequest(req, {}, {});
    const parsed = JSON.parse(String(res.raw)) as {
      headers: Record<string, string>;
      body: string;
    };
    assert.match(parsed.headers['content-type'] ?? '', /multipart\/form-data/);
    assert.match(parsed.headers['content-type'] ?? '', new RegExp(boundary));
    assert.ok(parsed.body.includes('--shogun123'), 'manual multipart body must be sent');
    assert.ok(parsed.body.includes('hello'));
  });

  test('manual multipart with lowercase content-type header also preserved', async () => {
    const port = await startBodyEchoServer();
    const req: ShogunRequest = {
      method: 'POST',
      url: `http://127.0.0.1:${port}/upload`,
      headers: { 'content-type': 'multipart/form-data; boundary=x' },
      body: 'not-empty',
    } as unknown as ShogunRequest;
    const res = await executeRequest(req, {}, {});
    const parsed = JSON.parse(String(res.raw)) as { headers: Record<string, string> };
    assert.match(parsed.headers['content-type'] ?? '', /multipart\/form-data/);
    assert.ok((JSON.parse(String(res.raw)) as { body: string }).body.includes('not-empty'));
  });

  test('pre-script Content-Type is not clobbered by default for non-multipart', async () => {
    const port = await startBodyEchoServer();
    const req: ShogunRequest = {
      method: 'POST',
      url: `http://127.0.0.1:${port}/thing`,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: 'raw text',
    } as unknown as ShogunRequest;
    const res = await executeRequest(req, {}, {});
    const parsed = JSON.parse(String(res.raw)) as { headers: Record<string, string> };
    assert.match(parsed.headers['content-type'] ?? '', /^text\/plain/);
    assert.ok(!String(parsed.headers['content-type']).includes('application/json'));
  });

  test('native form_fields multipart still works (curl -F path)', async () => {
    const port = await startBodyEchoServer();
    const req: ShogunRequest = {
      method: 'POST',
      url: `http://127.0.0.1:${port}/upload`,
      content_type: 'multipart/form-data',
      body: { form_fields: { text: 'hi', file: 'x' } },
    } as unknown as ShogunRequest;
    const res = await executeRequest(req, {}, {});
    const parsed = JSON.parse(String(res.raw)) as {
      headers: Record<string, string>;
      body: string;
    };
    assert.match(parsed.headers['content-type'] ?? '', /multipart\/form-data/);
    assert.match(parsed.body, /name="text"/);
    assert.match(parsed.body, /hi/);
  });
});
