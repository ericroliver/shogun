# Shogun — API Testing System Architecture

> Continuation of: [`docs/iniital-research.md`](../iniital-research.md)
> Status: Design Draft v0.1 — 2026-03-29

---

## 1. Philosophy

Shogun is a **shell-first, TypeScript-enhanced** API testing system.

The design layers are:

| Layer | Tech | Purpose |
|-------|------|---------|
| Shell | bash, curl, jq, diff | HTTP execution, file ops, diffs, piping |
| Orchestration | TypeScript (tsx) | YAML parsing, test lifecycle, logging, reporting |
| Scripting | TypeScript (inline or file) | Pre/post hooks, assertions, variable extraction |
| Config | YAML | Test definitions, collections, global config |
| Environment | `.env` files | Per-environment variable sets |

The goal: use UNIX tools as far as they take us, and only bring in TypeScript where logic, scripting, or programmability are genuinely needed.

---

## 2. Folder Structure

```
shogun/
├── src/                          # TypeScript orchestration engine
│   ├── index.ts                  # CLI entrypoint
│   ├── runner.ts                 # Test runner loop
│   ├── loader.ts                 # YAML + env file loader
│   ├── executor.ts               # curl invocation + response capture
│   ├── asserter.ts               # shape checks, snapshot diffs, status
│   ├── scripter.ts               # runs inline TS pre/post scripts
│   ├── logger.ts                 # run log writer
│   ├── reporter.ts               # summary / report rendering
│   └── types.ts                  # shared types / interfaces
│
├── tests/                        # Test definition YAML files
│   ├── collections/
│   │   ├── agents/
│   │   │   ├── _collection.yaml  # collection-level metadata + hooks
│   │   │   ├── get-agents.yaml
│   │   │   ├── create-agent.yaml
│   │   │   └── get-agent-by-name.yaml
│   │   └── system/
│   │       ├── _collection.yaml
│   │       └── health.yaml
│   └── suites/                   # Named multi-collection suites
│       └── smoke.yaml
│
├── envs/                         # Environment variable files
│   ├── local.env
│   ├── QA.env
│   ├── QA-2.env
│   └── staging.env
│
├── expected/                     # Snapshot baselines (committed)
│   └── agents/
│       ├── GET_api_agents.json
│       └── GET_api_agents_name.json
│
├── runs/                         # Generated run logs (gitignored)
│   └── 2026-03-28_20-00-00/
│       ├── summary.json
│       └── agents--GET_api_agents.log
│
├── scripts/                      # Shared TypeScript helpers (importable in pre/post)
│   ├── auth.ts                   # Token helpers
│   └── transforms.ts             # Body transformers
│
├── shogun.config.yaml            # Global config
├── package.json
└── tsconfig.json
```

---

## 3. Environment Files

Environment files use standard `.env` format (key=value, `#` comments). They are loaded via the shell and also made available to the TypeScript context.

```bash
# envs/QA.env
BASE_URL=https://qa.myapi.com
AUTH_TOKEN=Bearer eyJhbGc...
AGENT_NAME=qa-test-agent
TIMEOUT=10
```

**Selection:**
```bash
shogun run --env QA          # loads envs/QA.env
shogun run --env QA-2        # loads envs/QA-2.env
shogun run                   # defaults to envs/local.env
```

Variables are available in YAML test files as `${VAR_NAME}` interpolation and in the TypeScript context as `ctx.env.VAR_NAME`.

---

## 4. Global Config (`shogun.config.yaml`)

```yaml
version: 1

defaults:
  env: local
  timeout: 10
  follow_redirects: true
  content_type: application/json

paths:
  tests: ./tests
  envs: ./envs
  expected: ./expected
  runs: ./runs
  scripts: ./scripts

ignore_fields_global:
  - "**.timestamp"
  - "**.createdAt"
  - "**.updatedAt"
  - "**.requestId"

reporting:
  format: pretty         # pretty | json | tap
  on_fail: diff          # diff | body | silent
```

---

## 5. Test Definition File (YAML)

This is the core artifact. Each `.yaml` file defines one or more test cases.

```yaml
# tests/collections/agents/get-agents.yaml

name: "Get All Agents"
description: "Validates the agents list endpoint"
collection: agents
tags:
  - smoke
  - agents
  - readonly

# Optional: per-test env overrides (merged on top of loaded .env)
env:
  AGENT_NAME: test-agent-alpha

# Optional: per-test request timeout in seconds (#175)
# Wins over collection `timeout:`, env TIMEOUT, and defaults.timeout
timeout: 30

# Optional: pre-request script (TypeScript)
# Runs before curl. Can mutate ctx.request and ctx.env.
pre: |
  // Refresh auth token before request
  const token = await scripts.auth.getToken(ctx.env);
  ctx.request.headers['Authorization'] = `Bearer ${token}`;

request:
  method: GET
  path: /api/agents
  headers:
    Accept: application/json
  params:                      # query string params
    limit: 10
    offset: 0
  # body: only for POST/PUT/PATCH
  # body:
  #   file: ./fixtures/create-agent.json   # external file reference
  #   inline:                              # or inline
  #     name: "${AGENT_NAME}"
  #     config: {}

response:
  status: 200                  # assert HTTP status code

  snapshot: true               # compare against expected/ baseline
  ignore_fields:               # strip these paths before snapshot diff
    - "**.id"
    - "**.timestamp"

  shape:                       # jq-based assertions (shell layer)
    - ".agents | type == \"array\""
    - ".agents | length >= 0"
    - "has(\"total\")"

# Optional: post-response script (TypeScript)
# Full access to request + response. Throw or call assert() to fail.
post: |
  assert(ctx.response.status === 200, "Expected HTTP 200");
  assert(Array.isArray(ctx.response.body.agents), "agents must be array");
  // Stash for chained tests
  if (ctx.response.body.agents.length > 0) {
    ctx.vars.firstAgentName = ctx.response.body.agents[0].name;
  }
```

---

## 6. Collection File (`_collection.yaml`)

Collections group related tests and can define shared setup/teardown.

```yaml
# tests/collections/agents/_collection.yaml

name: Agents API
description: All endpoints under /api/agents
order:
  - get-agents
  - create-agent
  - get-agent-by-name

# Optional: default request timeout (seconds) for this collection's tests (#175)
# Each test's own `timeout:` still wins
timeout: 30

# Runs once before all tests in this collection
setup: |
  ctx.vars.testAgentName = `shogun-${Date.now()}`;
  ctx.log(`Will use agent name: ${ctx.vars.testAgentName}`);

# Runs once after all tests in this collection
teardown: |
  if (ctx.vars.createdAgentName) {
    ctx.log(`Cleaning up agent: ${ctx.vars.createdAgentName}`);
    // teardown can trigger HTTP calls via ctx.http()
    await ctx.http.delete(`/api/agents/${ctx.vars.createdAgentName}`);
  }
```

---

## 7. Suite File

Suites are named groupings of collections for running subsets.

```yaml
# tests/suites/smoke.yaml

name: Smoke Suite
description: Quick health check — GETs only
collections:
  - agents
  - system
tags:
  - smoke
```

---

## 8. TypeScript Scripting Context

Every pre/post script receives a `ShogunContext` object:

```typescript
// src/types.ts

export interface ShogunContext {
  // Loaded env vars (merged: global + .env file + test-level overrides)
  env: Record<string, string>;

  // Cross-test variable store (writable, persists across tests in a run)
  vars: Record<string, unknown>;

  // Current request (mutable in pre-script)
  request: {
    method: string;
    url: string;
    headers: Record<string, string>;
    params: Record<string, string>;
    body?: unknown;
  };

  // Current response (populated after curl; available in post-script)
  response: {
    status: number;
    headers: Record<string, string>;
    body: unknown;           // parsed JSON or raw string
    raw: string;             // raw response body
    duration: number;        // ms
  };

  // Assertion helper — throws ShogunAssertionError on failure
  assert(condition: boolean, message: string): void;

  // Log to run log (shows in output and written to run log file)
  log(message: string): void;

  // Make additional HTTP calls (for setup/teardown/chaining)
  http: {
    get(path: string, opts?: RequestOpts): Promise<ShogunResponse>;
    post(path: string, body: unknown, opts?: RequestOpts): Promise<ShogunResponse>;
    delete(path: string, opts?: RequestOpts): Promise<ShogunResponse>;
  };

  // Access shared scripts from scripts/ directory
  scripts: Record<string, unknown>;
}
```

Pre/post scripts are transpiled and executed in a sandboxed Node.js context with `tsx`. They support `async/await`. The context object is injected; no imports are needed for core features.

---

## 9. Execution Flow

Before any test executes, the **pre-flight gate phase** runs (see [§17 Pre-flight Gates](#17-pre-flight-gates)): after config/env load and suite resolution — and before the collection loop — gates evaluate in order (implicit `base-url` gate → legacy `validate`, folded in → declared suite `gates:` in YAML order), short-circuiting at the first `halt`. A halted run emits `blocked` results for every unexecuted test (no per-test logs), writes `runs/{id}/gates/*.log` evidence, and returns a summary carrying `gateHalt` — exit code **2**.

```mermaid
flowchart TD
    A[shogun run --env QA --collection agents] --> B[Load shogun.config.yaml]
    B --> C[Load envs/QA.env]
    C --> D[Resolve suite + discover test YAML files]
    D --> GA["Gate 1: implicit base-url — probe GET BASE_URL root"]
    GA --> GB["Gate 2: legacy validate — folded in as a check gate"]
    GB --> GC["Gate 3: declared suite gates — in YAML order"]
    GC --> GH{gate halt?}
    GH -->|yes| HB["Record unexecuted tests as blocked — no per-test logs"]
    HB --> HC["Write runs/{id}/gates/*.log evidence"]
    HC --> HD["Summary with gateHalt — exit 2"]
    GH -->|no| E[Run _collection.yaml setup hook]
    E --> F{For each test}
    F --> G[Merge env overrides]
    G --> H[Run pre-script via tsx]
    H --> I[Build curl command]
    I --> J[Execute curl via shell]
    J --> K[Capture status + body + headers + duration]
    K --> L[Run jq shape assertions]
    L --> M{snapshot enabled?}
    M -->|yes| N[Diff vs expected/ baseline]
    M -->|no| O[Skip diff]
    N --> O
    O --> P[Run post-script via tsx]
    P --> Q[Write test result to run log]
    Q --> R{More tests?}
    R -->|yes| F
    R -->|no| S[Run _collection.yaml teardown hook]
    S --> T[Write runs/TIMESTAMP/summary.json]
    T --> U[Print report to stdout]
```

---

## 10. Shell Layer — curl Invocation

The shell layer remains pure bash + curl + jq. The TypeScript orchestrator constructs and calls this:

```bash
#!/usr/bin/env bash
# executor.sh — called by TypeScript executor.ts via child_process

METHOD="$1"
URL="$2"
HEADERS_FILE="$3"      # temp file with headers (one per line: "Key: Value")
BODY_FILE="$4"         # optional request body file
OUT_BODY="$5"          # output file for response body
OUT_META="$6"          # output file for status + duration JSON

curl -s \
  -X "$METHOD" \
  -H @"$HEADERS_FILE" \
  ${BODY_FILE:+--data-binary @"$BODY_FILE"} \
  -o "$OUT_BODY" \
  -w '{"status":%{http_code},"duration":%{time_total},"content_type":"%{content_type}"}' \
  "$URL" > "$OUT_META"
```

This keeps curl native and avoids any HTTP library overhead in Node.

---

## 11. Snapshot / Baseline Management

```bash
# Capture new baselines (first run or intentional update)
shogun snapshot --env QA --collection agents

# Compare only (no baseline update)
shogun run --env QA

# Update specific test baseline
shogun snapshot --file tests/collections/agents/get-agents.yaml
```

Baselines live in `expected/` keyed by collection + sanitized path:
```
expected/agents/GET_api_agents.json
expected/agents/GET_api_agents__name_.json
```

Before diffing, the normalizer strips `ignore_fields` (global + per-test), then `jq -S` sorts keys for deterministic comparison. Diff is produced via standard `diff -u`.

---

## 12. Test Run Logging

Every run produces a timestamped directory under `runs/`:

```
runs/2026-03-28_20-05-32/
  summary.json
  agents--GET_api_agents.log
  agents--POST_api_agents.log
```

**`summary.json` schema:**

```json
{
  "run_id": "2026-03-28_20-05-32",
  "env": "QA",
  "collection": "agents",
  "started_at": "2026-03-28T20:05:32Z",
  "finished_at": "2026-03-28T20:05:45Z",
  "duration_ms": 13200,
  "total": 6,
  "passed": 5,
  "failed": 1,
  "results": [
    {
      "name": "Get All Agents",
      "file": "tests/collections/agents/get-agents.yaml",
      "status": "passed",
      "http_status": 200,
      "duration_ms": 142,
      "assertions": {
        "status": true,
        "shape": true,
        "snapshot": true,
        "post_script": true
      }
    }
  ]
}
```

**Per-test `.log` (structured JSON):**
```json
{
  "test": "Get All Agents",
  "request": {
    "method": "GET",
    "url": "https://qa.myapi.com/api/agents?limit=10&offset=0",
    "headers": { "Accept": "application/json", "Authorization": "Bearer ***" }
  },
  "response": {
    "status": 200,
    "duration_ms": 142,
    "body": { "agents": [], "total": 0 }
  },
  "assertions": { ... },
  "diff": null,
  "script_output": ["Will use agent name: shogun-1743290..."]
}
```

Auth tokens in logs are redacted (`***`).

---

## 13. CLI Interface

```bash
# Run all tests with default env
shogun run

# Run with specific env
shogun run --env QA
shogun run --env QA-2

# Run a specific collection
shogun run --collection agents

# Run by tag
shogun run --tags smoke
shogun run --tags smoke,agents

# Run a specific test file
shogun run --file tests/collections/agents/get-agents.yaml

# Run a named suite
shogun run --suite smoke

# Capture / update baselines
shogun snapshot --env QA
shogun snapshot --file tests/collections/agents/get-agents.yaml

# Show last run report
shogun report
shogun report --run 2026-03-28_20-05-32

# Validate test YAML files (no execution)
shogun lint
```

---

## 14. What Stays Shell vs What Goes TypeScript

| Concern | Shell | TypeScript |
|---------|-------|------------|
| HTTP execution | ✅ curl | — |
| Response body capture | ✅ curl -o | — |
| Status code capture | ✅ curl -w | — |
| JSON normalization | ✅ jq | — |
| Snapshot diff | ✅ diff -u | — |
| Simple shape assertions | ✅ jq boolean exprs | — |
| YAML parsing | — | ✅ |
| Env file merging | — | ✅ |
| Pre/post scripting | — | ✅ tsx |
| Test lifecycle / ordering | — | ✅ |
| Run logging / summary | — | ✅ |
| CLI interface | — | ✅ |
| Collection setup/teardown | — | ✅ |
| Variable chaining | — | ✅ |

---

## 15. Dependencies (minimal)

```json
{
  "dependencies": {
    "js-yaml": "^4.1.0",       // YAML parsing
    "dotenv": "^16.0.0",        // .env file loading
    "tsx": "^4.0.0",            // TypeScript script execution
    "zod": "^3.0.0"             // YAML schema validation
  },
  "devDependencies": {
    "typescript": "^5.0.0",
    "@types/node": "^20.0.0",
    "@types/js-yaml": "^4.0.0"
  }
}
```

No HTTP libraries. No test framework. curl is the HTTP engine.

---

## 16. Phase 1 Scope (MVP)

| Feature | In Scope |
|---------|----------|
| YAML test definition files | ✅ |
| GET requests via curl | ✅ |
| Environment file loading | ✅ |
| Status code assertion | ✅ |
| Snapshot baseline capture + diff | ✅ |
| `ignore_fields` normalization | ✅ |
| jq shape assertions | ✅ |
| Run log (summary.json + per-test) | ✅ |
| CLI: run, snapshot, report | ✅ |
| TypeScript pre/post scripts | ✅ |
| Collection `_collection.yaml` | ✅ |
| Collection setup/teardown | ✅ |
| POST / DELETE support | deferred |
| Request body / fixtures | deferred |
| Variable chaining (`ctx.vars`) | deferred |
| Parallel execution | deferred |
| Suites | deferred |
| CI integration / exit codes | deferred |

---

## 17. Pre-flight Gates

> Contract: [`docs/design/gates-design.md`](../design/gates-design.md) · Implementation: `src/gates.ts`

Gates are **named, ordered environment preconditions** evaluated before any test executes. Tests assert API behavior; gates assert that the environment is ready to answer. A halting gate aborts the run (exit 2) with every unexecuted test marked `blocked` — `blocked` is produced **only** by the gates machinery: no script API, no config knob, no test can set it. `dependency_failed` remains test-to-test failure accounting inside a healthy environment (exit 1).

**Evaluation order** (sequential; the first `halt` short-circuits — later gates are marked `skipped`; `warn` failures do not short-circuit):

1. **Implicit `base-url` gate** — `GET {BASE_URL}`, transport reachability only (any HTTP response, any status, passes; only refused / DNS / TLS / no-response timeout halts). Always on by default; suppress with `--skip-gates=base-url`, `--skip-gates`, or config `gates: { implicit_base_url: false }`.
2. **Legacy `validate:`** — folded into the gate phase as a check gate named `validate`; syntax unchanged, only failure semantics move (halt → exit 2 with a named failure, hint line, and evidence log).
3. **Declared `gates:`** in suite YAML order.

**Forms and runtime:**

- `probe` — runs through the backend executor (`executeRequest`: curl on Unix, Invoke-RestMethod on Windows), with `autoInjectAuth` **off** — auth must be declared in the probe's own headers. `timeout_seconds` maps to the backend `--max-time` (default 5s). Failure classification includes `CurlTransportError` exit codes (6=DNS, 7=connection refused, 28=timed out, 35=TLS) plus HTTP status vs `expect_status` mismatch.
- `check` — a script that **reuses the setup-script runtime and `ctx`** (`env`, `vars` with suite vars merged, `http`, `assert`, `log`, `scripts`; dummy request — no `ctx.request`/`ctx.response` semantics, and no `ctx.skip()`/`ctx.block()`), raced against a **host-enforced watchdog** on `timeout_seconds` (default 60s). A trip fails the gate with a named message ("watchdog tripped") — never a silent kill; a tripped watchdog abandons the script promise rather than killing it, and the CLI's end-of-run `process.exit` guarantees no dangling script hangs the process.

**Halted-run accounting:** zero tests execute. Every test that *would have* run (after the same collection/tag filtering the run would apply) is emitted in `summary.results` as `blocked`, with **no per-test `.log` files** (same precedent as `dependency_failed`). One evidence log per *evaluated* gate lands in `runs/{runId}/gates/{gate-name}.log` (probe: request line, redacted headers, response/truncated body or transport classification; check: script source header + `ctx.log` output + final error; `validate`: command, exit code, redacted stderr) — all through the existing `redact.ts` pipeline (`redactHeaderValue`, `redactUrl`, `redactText`), since gate headers commonly carry `Authorization: ${AUTH_TOKEN}`. `run.json` gains additive fields: `gates: GateOutcome[]`, `blocked: number`, `gateHalt: { gate, message } | null`.

**Exit codes:** `0` = all gates + executed tests passed · `1` = test failures (`failed > 0` **or** `dependencyFailed > 0`) · `2` = gate halt. `run` and `snapshot` evaluate gates identically — a halt captures zero baselines (no NEEDS_BASELINE noise against dead infra).

**CLI:** `--gates-only` evaluates gates and finalizes the run with zero test results (exit 0/2; without `--suite` it still evaluates the implicit `base-url` gate); `--skip-gates[=name1,name2]` skips all or named gates with a loud warning. `shogun lint` additionally validates suite `gates:` (unique kebab-case names, exactly one of `probe`/`check`, `expect_status` present, `${VAR}` resolution warnings, transpile-only script compilation, `timeout_seconds > 0`).

Out of scope by design: auto-remediation, probe retries, collection-level gates (the gate evaluator is a standalone module so pre-collection gates can be added later without a rewrite).
