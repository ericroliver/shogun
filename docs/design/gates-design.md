# Pre-flight Gates — Design Contract

> Status: **Approved** (requestor + coordinator rulings, 2026-12-24). Single PR.
> This document is the contract for implementation, review, and lab validation.

## One sentence

Gates are declarative, named, ordered environment preconditions evaluated before
any test executes; a halting gate aborts the run with a distinct exit code and a
`blocked` status for every unexecuted test, so "environment down" is a 5-second
named event instead of 25 misleading failures.

## The question gates answer

Tests assert API behavior. Gates assert environment preconditions. Different
questions, different machinery, different exit codes. An in-suite "is spark up"
test can fail red, but it cannot halt the run, and it pollutes pass/fail
accounting: 25 reds meaning "environment" are indistinguishable from 25 reds
meaning "API broken."

## Suite YAML

```yaml
# tests/suites/*.yaml — gates: block is additive; suites without it behave exactly as before
gates:
  - name: api-server                      # required, kebab-case, unique per suite
    description: Enigma API server is up
    probe:                                # declarative reachability — OR —
      method: GET                         # default GET
      path: /api/system/health            # BASE_URL-relative
      # url: ${SPARK_URL}/v1/models       # absolute URL = external resource
      headers: { Authorization: ${AUTH_TOKEN} }
      expect_status: 200                  # required; single value or array (any-of)
      timeout_seconds: 5                  # default 5
    on_fail: halt                         # halt (default) | warn
    hint: "Server down — run scripts/infra/enigma-test.sh start"

  - name: agent-ready
    description: test-agent boots to ready (proves ACP handshake end-to-end)
    timeout_seconds: 90                   # host-enforced watchdog for check scripts
    check: |                              # stateful logic — same runtime as setup scripts
      const s = await ctx.http.post('/api/agents/test-agent/actions/start', {}, { headers: h });
      ctx.assert(s.status === 200 || s.status === 409, `start failed: ${s.status}`);
      // poll-until-ready is legitimate here; the script self-limits below the watchdog
    on_fail: halt
    hint: "test-agent never reached ready — check model backend, then server logs"
```

A gate has exactly one of `probe` or `check`. Env interpolation (`${VAR}`)
applies to `path`, `url`, and `headers` — same rules as test files
(`interpolateEnv`, falls back to process env, unresolved tokens left verbatim).

### Check-script context

Same runtime and `ctx` as collection `setup:` — `ctx.env`, `ctx.vars` (suite
vars merged), `ctx.http` (absolute URLs or BASE_URL-relative), `ctx.assert`,
`ctx.log`, `ctx.scripts`. No `ctx.request`/`ctx.response` semantics (a dummy
request is provided, same as setup). There is **no `ctx.skip()`, no
`ctx.block()`** — scripts cannot produce `blocked`; only the gates machinery
can (see Blocked, below).

### Gate ordering

1. **Implicit `base-url` gate** (always on by default; see Implicit gate)
2. **`validate`** (legacy suite field, folded in — see Legacy validate)
3. Declared `gates:` in YAML order

Evaluation is sequential; the first `halt` failure short-circuits — later gates
are marked `skipped` in the outcome list. `warn` failures do not short-circuit.

## Gate forms

| Form | Runs | Timeout | Failure classification |
|---|---|---|---|
| `probe` | `executeRequest` (backend-agnostic: curl on Unix, Invoke-RestMethod on Windows) | `timeout_seconds` → backend `--max-time` (default 5s) | `CurlTransportError` exit code: 6=DNS, 7=connection refused, 28=timed out, 35=TLS; plus HTTP status vs `expect_status` mismatch |
| `check` | `runScript` (same transpile/execute as setup scripts) | `timeout_seconds` host-enforced watchdog (default 60s) | script assert/throw, or named watchdog trip |
| legacy `validate` | existing `runSuiteValidation` shell path | unchanged | non-zero exit code |

Probe `autoInjectAuth` is **false** — gates are explicit declarations; auth
must be declared in the probe's own headers.

### Watchdog (check scripts)

The host races the script against `timeout_seconds`. On trip, the gate fails
with the named message:

```
gate 'agent-ready' exceeded timeout_seconds: 90 — watchdog tripped, gate marked failed
```

This goes to the console output AND the evidence log — never a silent kill or a
generic hang. Implementation note: scripts execute in-process; a tripped
watchdog abandons the script promise (rejection swallowed) rather than killing
it. The CLI's `process.exit` at end-of-run guarantees a dangling script cannot
hang the process. The declared timeout is the contract; scripts should
self-limit below it.

## Blocked status

`TestResultStatus` gains `blocked`:

- Produced **only** by the gates machinery when a gate halts. No script API, no
  config knob, no test can set it. Codified in agents.md.
- On halt, zero tests execute. Every test that *would have run* (after the same
  collection/tag filtering the run would apply) is recorded in
  `summary.results` with `status: 'blocked'` — uniform shape for downstream
  consumers.
- **Zero per-test `.log` files are written for blocked tests** (same precedent
  as `dependency_failed`). Blocked-run accounting lives in `run.json` /
  `run.txt`.
- `summary.blocked` counts them; `total` counts executed tests only.

### Reconciliation with the No-Skip law (agents.md, near-verbatim)

- `dependency_failed` = test-to-test prerequisites inside a healthy
  environment — still failure-accounted, still exit 1.
- `blocked` = environment preconditions before any test runs — the gate
  failure itself is the named signal; blocked tests make no claim about the
  API.
- The No-Skip law's enemy was lazy skipping and hidden non-signal. 25
  misleading reds are *negative* signal — worse than zero. Gates protect
  signal quality; they do not soften it.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | all gates passed and all executed tests passed |
| 1 | test failures — `failed > 0` **or** `dependencyFailed > 0** (bug fix: dep-failed-only runs previously exited 0) |
| 2 | gate halt (applies to `run` and `snapshot`) |

The dep-failed exit-code fix is deliberate and changelog'd: "reporter says
problem, exit code says green" was an accounting bug; it made PR 1
self-consistent (everything failure-ish → 1).

## Legacy `validate` fold-in

`validate:` syntax is kept — existing suites parse unchanged. Internally it is
evaluated as a check gate named `validate` in the gate phase. Only its failure
semantics move: previously a throw → exit 1 (indistinguishable from API
broken); now halt accounting → **exit 2** with a named failure, hint line, and
evidence log. This is the **single deliberate exception** to purely-additive
backward compatibility, ruled by the requestor and changelog'd as such.

## Implicit `base-url` gate

Every `run`/`snapshot` (suite, collection, or `--file`) first probes
`GET {BASE_URL}`. The implicit gate asserts **transport reachability only**:
any HTTP response — any status code — means the server is up. `expect_status`
is deliberately not asserted: we do not know which route the operator's
BASE_URL root serves, and a 404 from a live server is a healthy environment.
Only transport failures (refused, DNS, TLS, no-response timeout) halt.

| Aspect | Value |
|---|---|
| name | `base-url` |
| probe | `GET {BASE_URL}` (root), any HTTP response passes |
| timeout | 5s |
| suppression | `--skip-gates=base-url` (selective) / `--skip-gates` (all) / config `gates.implicit_base_url: false` |
| on fail | halt (not configurable — a dead target server makes the run garbage) |

**The beta default flip**: dead server → exit 2 + blocked instead of N
misleading reds. Ruled by the requestor: flip now in beta, no opt-in-only
release. Escape hatches ship in the same PR.

## CLI

```
shogun run --suite smoke --gates-only        # gates only (~seconds); exit 0/2; zero tests execute
shogun run --suite smoke --skip-gates        # skip ALL gates — loud warning
shogun run --suite smoke --skip-gates=spark  # selective, comma-separated
```

- `--gates-only` prints the gates section and finalizes the run with zero test
  results. Without `--suite`, it still evaluates the implicit `base-url`
  gate — a cheap "is the environment up" probe for any invocation.
- Skipping prints a loud warning naming each skipped gate; skipped gates are
  recorded in `summary.gates` with status `skipped`.
- Config-level suppression of the implicit gate:
  `gates: { implicit_base_url: false }` in `shogun.config.yaml`.

## Output

Pretty (live, as gates evaluate; json/tap consumers get gates via run.json —
stdout stays parseable):

```
── Pre-flight gates ──────────────────────────────────────
✓ api-server          GET /api/system/health        200      (0.2s)
✗ model-server-spark  GET http://spark:8000/v1/...   refused  (5.0s)
  HINT: spark is down — restore before testing
── HALT: gate 'model-server-spark' failed — 798 blocked, 0 executed
```

- `warn` gate failures render `⚠` and mark the run "degraded"; run proceeds,
  exit code unaffected.
- TAP: blocked tests emit `ok N - name # SKIP gate halt: <gate>` (skip
  directive, not failure — exit 2 carries the halt). Gates are not TAP lines.
- JSON (`run.json`): additive fields — `gates: GateOutcome[]`, `blocked:
  number`, `gateHalt: { gate, message } | null`.
- `run.txt`: gates summary block, `BLOCKED` line per blocked test, totals line
  gains `Blocked: N`.

`GateOutcome`: `{ name, kind: 'implicit'|'probe'|'check'|'validate',
status: 'passed'|'failed'|'warned'|'skipped', onFail: 'halt'|'warn',
durationMs, detail?, reason?, hint? }` (`warned` = a warn-gate that failed).

## Evidence logs

`runs/{runId}/gates/{gate-name}.log`, one per *evaluated* gate:

- probe: request line (method, URL), headers (redacted), response status /
  headers / body (truncated), or transport failure classification + sanitized
  stderr
- check: script source header, ctx.log output, final error if failed
- validate: command, exit code, stderr (redacted)
- watchdog: the named trip message

All evidence passes through the existing `redact.ts` pipeline
(`redactHeaderValue`, `redactUrl`, `redactText`) — gate headers commonly carry
`Authorization: ${AUTH_TOKEN}`; unredacted tokens in `runs/` are a security
hole, not an option.

## Lint

`shogun lint` additionally validates every suite with `gates:`:

- gate names unique, kebab-case, file-safe
- exactly one of `probe` / `check`
- probe has exactly one of `path` / `url`; `expect_status` present
- `${VAR}` references in `path`/`url`/`headers` resolve in the env files
  (warning, not error — env may be provided at runtime)
- `check` scripts compile (transpile-only, no execution)
- `timeout_seconds` > 0 where present

## Snapshot runs

`shogun snapshot` evaluates gates identically. Halt → exit 2, zero baselines
captured — no more NEEDS_BASELINE noise from runs against dead infra.

## Explicitly out of scope

- Auto-remediation (`hint:` tells the human; the human decides)
- Probe retries (resources are up or down; script gates poll internally where
  legitimate)
- Collection-level gates (Tier 3 — the gate evaluator is a standalone module so
  pre-collection gates later are additive, not a rewrite)

## Deliberate non-additive changes (changelog'd)

1. Implicit `base-url` gate on by default (the beta flip)
2. `validate` failure exit code 1 → 2
3. `dependency_failed`-only runs exit 0 → 1

Everything else: suite without `gates:` and without `validate` behaves exactly
as before.
