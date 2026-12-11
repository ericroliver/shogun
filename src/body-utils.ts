/**
 * src/body-utils.ts
 * Shared body resolution and encoding utilities for HTTP request bodies.
 *
 * Used by both the Unix (curl) and PowerShell backends to ensure consistent
 * handling of the RequestBody wrapper and form-urlencoded encoding.
 */

import { readFileSync } from 'node:fs';

/**
 * Resolve the RequestBody wrapper ({ inline: ... } or { file: ... }) to the
 * actual body value.
 *
 * - If body is `{ inline: <value> }`, returns `<value>`.
 * - If body is `{ file: "path" }`, reads and returns the file contents.
 * - If body is a direct object (e.g. from a pre-script mutation), returns as-is.
 * - If body is a string, returns as-is.
 * - If body has `form_fields`/`form_files` (multipart), returns as-is —
 *   those are handled by the multipart path in each backend.
 */
export function resolveRequestBody(body: unknown): unknown {
  if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
    const rb = body as { inline?: unknown; file?: string; form_fields?: unknown; form_files?: unknown };
    if (rb.inline !== undefined) {
      return rb.inline;
    }
    if (rb.file !== undefined) {
      try {
        return readFileSync(rb.file, 'utf8');
      } catch {
        return '';
      }
    }
    // form_fields/form_files are handled by the multipart path in each backend
  }
  return body;
}

/**
 * Check if a Content-Type string indicates form-urlencoded encoding.
 */
export function isFormEncodedContentType(contentType: string): boolean {
  return contentType.toLowerCase().includes('application/x-www-form-urlencoded');
}

/**
 * The sentinel value expressing "send NO Content-Type header".
 *
 * Setting `content_type: none` on a request definition suppresses the
 * default Content-Type injection, so the request goes out with the header
 * absent entirely. Equivalent ctx.http form: pass
 * `{ headers: { 'Content-Type': 'none' } }` in the opts object.
 */
export const CONTENT_TYPE_NONE_SENTINEL = 'none';

/**
 * True when a Content-Type value is the explicit "omit the header"
 * sentinel (case-insensitive, whitespace-tolerant).
 */
export function isNoneContentType(value: string | undefined | null): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === CONTENT_TYPE_NONE_SENTINEL;
}

/**
 * Build a URL-encoded form body string from an object, skipping null/undefined values.
 *
 * Fields with null or undefined values are OMITTED from the output. This is
 * intentional: form-encoded POST bodies can only send strings. There is no
 * way to represent a true "null" — including "field=null" sends the literal
 * string "null", not a SQL NULL. Omitting the field lets the server's model
 * binder use the property's default value (which for nullable types is null).
 *
 * If you need to send a true NULL value to the server, use JSON content type
 * instead (application/json), which properly serializes null.
 */
export function buildFormEncodedBody(body: Record<string, unknown>): string {
  const pairs: string[] = [];
  for (const [key, value] of Object.entries(body)) {
    if (value === null || value === undefined) continue;
    pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return pairs.join('&');
}

// ---------------------------------------------------------------------------
// Runtime request-body field extraction (coverage — task #148)
// ---------------------------------------------------------------------------

/**
 * Extract the top-level field NAMES of a request body value — for runtime
 * request-body field tracking in the coverage scanner.
 *
 * Handles every body shape shogun can send, mirroring resolveRequestBody()
 * and the backends' multipart detection:
 *
 *   - `{ inline: {...} }`   — RequestBody wrapper (YAML) → inline value's keys
 *   - `{ file: "x.json" }` — RequestBody wrapper → fixture file contents' keys
 *   - `{ form_fields, form_files }` (truthy) — multipart → part names
 *   - plain object          — pre-script mutation (`ctx.request.body = {...}`) → own keys
 *   - JSON string          — JSON.stringify'd in a pre-script → parsed object's keys
 *   - urlencoded string    — "a=1&b=2" → param names
 *
 * Nested objects are NOT traversed — only top-level keys, matching the
 * spec-extractor's top-level-field behaviour. Arrays and primitives have no
 * named fields → []. Unparseable strings → [].
 */
export function extractBodyFieldNames(body: unknown): string[] {
  if (body === null || body === undefined) return [];

  if (typeof body === 'object' && !Array.isArray(body)) {
    const rb = body as {
      inline?: unknown;
      file?: unknown;
      form_fields?: Record<string, unknown>;
      form_files?: Record<string, unknown>;
    };

    // RequestBody wrapper — same resolution order as resolveRequestBody()
    if (rb.inline !== undefined) {
      return extractBodyFieldNames(rb.inline);
    }
    if (rb.file !== undefined) {
      try {
        return extractBodyFieldNames(readFileSync(String(rb.file), 'utf8'));
      } catch {
        return [];
      }
    }

    // Multipart form — part names are the body "fields". Truthiness mirrors
    // the backends' native-multipart detection (form_fields must be non-null).
    if (rb.form_fields || rb.form_files) {
      const names = new Set<string>();
      for (const key of Object.keys(rb.form_fields ?? {})) names.add(key);
      for (const key of Object.keys(rb.form_files ?? {})) names.add(key);
      return [...names];
    }

    // Plain object body (set/mutated by a pre-script)
    return Object.keys(body as Record<string, unknown>);
  }

  if (typeof body === 'string') {
    const trimmed = body.trim();
    if (!trimmed) return [];

    // JSON string body (JSON.stringify'd in a pre-script)
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return Object.keys(parsed as Record<string, unknown>);
      }
      return []; // JSON array / primitive — no named top-level fields
    } catch {
      // Not JSON — fall through to urlencoded form detection
    }

    // Form-urlencoded string body
    if (trimmed.includes('=')) {
      try {
        return [...new Set(new URLSearchParams(trimmed).keys())];
      } catch {
        return [];
      }
    }
    return [];
  }

  // Arrays, numbers, booleans — no named fields
  return [];
}
