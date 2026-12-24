#!/usr/bin/env node
/**
 * src/index.ts — shogun CLI entrypoint
 */

// Bun runtime detection — declare global so TypeScript is satisfied
// without requiring @types/bun as a dev dependency.
declare const Bun: unknown;

import { run } from './commands/run.js';
import { snapshot } from './commands/snapshot.js';
import { report } from './commands/report.js';
import { lint } from './commands/lint.js';
import { spec } from './commands/spec.js';
import { sql as sqlCmd } from './commands/sql.js';
import { coverage } from './commands/coverage/index.js';
import { checkBackend } from './commands/check-backend.js';
import { db } from './commands/db.js';
import { cdc } from './commands/cdc.js';
import { createBackend, getBackendSource } from './backend-factory.js';
import { initExecutor, checkDependencies } from './executor.js';
import { init } from './commands/init.js';
import { ls } from './commands/ls.js';
// VERSION is a generated constant so it is always correct whether shogun is
// run via tsx, via the compiled dist/, or as a standalone bun binary.
// See scripts/gen-version.mjs — it is regenerated before every pkg:* build.
import { VERSION } from './version.js';
import { fileURLToPath } from 'node:url';

function getVersion(): string {
  return VERSION;
}

const USAGE = `
shogun — shell-first API testing system

Usage:
  shogun init                         Scaffold a new test repo in the current directory
  shogun init <dir>                   Scaffold into a new subdirectory
  shogun init --force                 Overwrite existing files

  shogun ls                           List everything (envs, collections, suites, tests, runs)
  shogun ls envs                      List environment files only
  shogun ls collections               List collections only
  shogun ls suites                    List suites only
  shogun ls tests                     List all test files across collections
  shogun ls tests --collection agents List tests in a specific collection
  shogun ls runs                      List recent runs
  shogun ls fixtures                  List setup fixtures
  shogun ls --format json             JSON output (for scripting)

  shogun run                          Run all tests (default env)
  shogun run --env QA                 Select environment
  shogun run --collection agents      Run one collection
  shogun run --collection a --collection b  Run multiple collections
  shogun run --tags smoke             Filter by tag (comma-separated)
  shogun run --suite smoke            Run a named suite
  shogun run --file path/to/test.yaml Run single test file
  shogun run --format json            JSON output (for CI)
  shogun run --output results.json    Write JSON results to file (for Playwright)
  shogun run --params '[{"UserId":42}]'  Override SQL test params at runtime
  shogun run --backend unix           Force unix backend (curl + jq)
  shogun run --backend powershell     Force PowerShell backend
  shogun run --verbose                Log full request/response for every test

  shogun run --gates-only             Run only pre-flight gates (zero tests; exit 2 on halt)
  shogun run --skip-gates             Skip ALL pre-flight gates (loud warning)
  shogun run --skip-gates=spark       Skip specific gates (comma-separated)
                                      Declare gates in suite YAML — see README "Pre-flight Gates" (gate halt = exit 2)

  shogun snapshot                     Capture/update all baselines
  shogun snapshot --suite api-testapp-1  Snapshot with suite vars (workspace etc.)
  shogun snapshot --file path/...     Update single test baseline
  shogun snapshot --backend powershell

  shogun check-backend                Show backend info + dependency status
  shogun check-backend --backend unix

  shogun report                       Show last run report
  shogun report --run <timestamp>     Show specific run

  shogun lint                         Validate all YAML files
  shogun lint --file path/to/test.yaml

  shogun spec                         List all API endpoints (live from spec)
  shogun spec --env local --endpoint /api/workspaces --method GET
  shogun spec --tag Agents            All endpoints in a tag group
  shogun spec --schema AgentDef       Resolve a named schema ($refs inlined)
  shogun spec --search checkpoint     Keyword search across summaries
  shogun spec --list                  Explicit list mode
  shogun spec --format json           JSON output (for scripting)
  shogun spec [spec-source]           Override spec URL or local file path

  shogun coverage                     API test coverage matrix
  shogun coverage --env local         Load env for live spec fetching
  shogun coverage --collection graph  Scope tests to one collection
  shogun coverage --suite smoke       Scope tests to a named suite
  shogun coverage --tag Agents        Scope spec to a tag group
  shogun coverage --uncovered         Show only uncovered endpoints
  shogun coverage --gaps              Prioritized gap analysis
  shogun coverage --gaps --top 20     Limit gaps to top 20 by priority
  shogun coverage --gaps --collection code  Scope gaps to one collection
  shogun coverage --detail            Full depth matrix (codes, params, fields, quality)
  shogun coverage --last-run          Integrate latest run results (statuses, drift)
  shogun coverage --run <timestamp>   Integrate a specific run
  shogun coverage --suppress-drift 401  Hide drift for these codes (default: 401)
  shogun coverage --compare           Compare two runs and show delta
  shogun coverage --deps              Show test dependency graph
  shogun coverage --sql               SQL stored procedure coverage report (static)
  shogun coverage --sql --live         SQL coverage with live DB introspection
  shogun coverage --min-coverage 80   CI gate: fail if endpoint coverage < 80%
  shogun coverage --format json       JSON output (for scripting)
  shogun coverage --format markdown   Markdown table output (for PRs/docs)
  shogun coverage --out report.md     Write report to file instead of stdout

  shogun sql                          List all stored procs (all connections)
  shogun sql --connection qa-db        List procs in one connection
  shogun sql --schema dbo             Filter by database schema
  shogun sql --search "user"          Search proc names + parameter names
  shogun sql --proc dbo.sp_GetUser    Detail one proc (params, types, flags)
  shogun sql --source dbo.sp_GetUser  Retrieve proc source definition
  shogun sql --deps dbo.sp_GetUser   Show proc dependencies (tables, views, procs)
  shogun sql --env QA                Load env for connection string interpolation
  shogun sql --format json           JSON output (for scripting)
  shogun sql --format markdown       Markdown table output (for docs/PRs)

  shogun db snapshot create --database <db> --name <snapshot>
                                      Create a database snapshot
  shogun db snapshot restore --database <db> --name <snapshot>
                                      Restore database from snapshot (--force accepted)
  shogun db snapshot delete --name <snapshot> [--if-exists]
                                      Delete a snapshot (idempotent with --if-exists)
  shogun db snapshot list [--database <db>] [--format json]
                                      List snapshots (optionally filtered by database)
  shogun db snapshot exists --database <db> --name <snapshot>
                                      Check if snapshot exists (exit 0/1)
  shogun db snapshot create --env QA --database CdcTestDB --name baseline
                                      Use specific env for provider config

  shogun run --restore-snapshot <name> --snapshot-database <db>
                                      Restore snapshot before running tests
  shogun run --no-snapshot            Skip collection-level snapshot restore
  shogun run --snapshot-provider <name>
                                      Override default snapshot provider

  shogun cdc start --session <name> [--include <table>...] [--exclude <table>...]
                                      Start CDC monitoring on the database
  shogun cdc stop --session <name> --capture <name> [--type <type>]
                                      Stop CDC, capture data, disable CDC
  shogun cdc capture --session <name> --capture <name> [--type <type>]
                                      Capture CDC data without stopping
  shogun cdc compare --baseline <name> --test <name>
                                      Compare two CDC captures

  shogun --version                    Print version
  shogun --help                       Print this message
`.trimStart();

interface ParsedArgs {
  env?: string;
  collection?: string | string[];
  tags?: string[];
  suite?: string;
  file?: string;
  format?: 'pretty' | 'json' | 'tap' | 'markdown';
  run?: string;
  cwd?: string;
  backend?: string;
  // spec-specific
  specSource?: string;
  endpoint?: string;
  method?: string;
  tag?: string;
  schema?: string;
  search?: string;
  list?: boolean;
  // sql command --proc flag (reuses --schema and --search existing fields)
  proc?: string;
  // coverage-specific
  uncovered?: boolean;
  gaps?: boolean;
  detail?: boolean;
  lastRun?: boolean;
  runId?: string;
  deps?: boolean;
  compare?: boolean;
  compareRunIds?: [string, string];
  minCoverage?: number;
  out?: string;
  // coverage v0.5 additions
  top?: number;              // --top N: limit --gaps to N highest-priority gaps
  suppressDrift?: string[];  // --suppress-drift <code,code>: hide drift for these codes
  sql?: boolean;             // --sql: SQL stored procedure coverage mode
  live?: boolean;             // --live: live DB introspection (requires --sql)
  // sql command-specific
  sqlConnection?: string;      // --connection: filter by connection name
  sqlSource?: string;          // --source: retrieve proc source definition
  sqlDeps?: string;            // --deps: show proc dependencies (--schema and --search reuse existing fields)
  // init-specific
  initDir?: string;
  force?: boolean;
  // output file for JSON results (Playwright integration)
  output?: string;
  // runtime parameter override for SQL tests (JSON string, e.g. '[{"UserId": 42}]')
  params?: string;
  // snapshot management: --restore-snapshot for `shogun run`
  restoreSnapshot?: string;
  // snapshot management: --no-snapshot to skip collection-level snapshot restore
  noSnapshot?: boolean;
  // snapshot management: --snapshot-database (used with --restore-snapshot)
  snapshotDatabase?: string;
  // snapshot management: --snapshot-provider (override default provider)
  snapshotProvider?: string;
  // db subcommand: positional args (action, snapshotAction)
  dbAction?: string;
  dbSnapshotAction?: string;
  // db snapshot flags
  database?: string;
  snapshotName?: string;
  ifExists?: boolean;
  // cdc subcommand flags
  session?: string;
  // verbose: log full request/response for every test
  verbose?: boolean;
  // gates-only: run the pre-flight gate phase, execute zero tests
  gatesOnly?: boolean;
  // skip-gates: 'all', or a list of gate names to skip
  skipGates?: 'all' | string[];
  capture?: string;
  captureType?: string;
  tablesToInclude?: string[];
  tablesToExclude?: string[];
  baselineCapture?: string;
  testCapture?: string;
  fieldsToIgnore?: string[];
  ignoreLsnDifferences?: boolean;
  cdcProvider?: string;
}
export function parseArgs(argv: string[]): ParsedArgs {
  const result: ParsedArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;

    // --skip-gates=name1,name2 (embedded value form) — handled before the
    // switch because the whole token differs from the bare '--skip-gates'.
    if (arg.startsWith('--skip-gates=')) {
      const names = arg.slice('--skip-gates='.length).split(',').map(s => s.trim()).filter(Boolean);
      result.skipGates = names.length > 0 ? names : 'all';
      continue;
    }

    switch (arg) {
      case '--env':        result.env = argv[++i]; break;
      case '--collection': {
        const val = argv[++i]!;
        if (!result.collection) {
          result.collection = val;
        } else if (Array.isArray(result.collection)) {
          result.collection.push(val);
        } else {
          result.collection = [result.collection, val];
        }
        break;
      }
      case '--tags':       result.tags = argv[++i]!.split(',').map(t => t.trim()); break;
      case '--suite':      result.suite = argv[++i]; break;
      case '--file':       result.file = argv[++i]; break;
      case '--format':     result.format = argv[++i] as ParsedArgs['format']; break;
      case '--cwd':        result.cwd = argv[++i]; break;
      case '--backend':    result.backend = argv[++i]; break;
      // spec flags
      case '--endpoint':   result.endpoint = argv[++i]; break;
      case '--method':     result.method = argv[++i]; break;
      case '--tag':        result.tag = argv[++i]; break;
      case '--schema':     result.schema = argv[++i]; break;
      case '--search':     result.search = argv[++i]; break;
      case '--list':       result.list = true; break;
      case '--uncovered':  result.uncovered = true; break;
      case '--gaps':       result.gaps = true; break;
      case '--detail':     result.detail = true; break;
      case '--last-run':   result.lastRun = true; break;
      case '--run': {
        const val = argv[++i];
        result.run = val;   // used by `shogun report`
        result.runId = val; // used by `shogun coverage`
        break;
      }
      case '--top':        result.top = parseInt(argv[++i]!, 10); break;
      case '--suppress-drift': {
        const val = argv[++i];
        result.suppressDrift = val ? val.split(',').map(s => s.trim()) : ['401'];
        break;
      }
      case '--deps': {
        // Dual-purpose: `coverage --deps` (boolean) vs `sql --deps <proc>` (string)
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          result.sqlDeps = argv[++i];
        } else {
          result.deps = true;
        }
        break;
      }
      case '--sql':        result.sql = true; break;
      case '--live':       result.live = true; break;
      // sql command flags (--schema and --search reuse existing ParsedArgs fields)
      case '--connection': result.sqlConnection = argv[++i]; break;
      case '--source':     result.sqlSource = argv[++i]; break;
      case '--proc':       result.proc = argv[++i]; break;
      case '--compare': {
        result.compare = true;
        // Check for two positional run IDs after --compare
        const id1 = argv[i + 1];
        const id2 = argv[i + 2];
        if (id1 && !id1.startsWith('--') && id2 && !id2.startsWith('--')) {
          result.compareRunIds = [id1, id2];
          i += 2;
        }
        break;
      }
      case '--min-coverage': {
        const val = parseInt(argv[++i]!, 10);
        if (!isNaN(val)) result.minCoverage = val;
        break;
      }
      case '--out':        result.out = argv[++i]; break;
      case '--force':      result.force = true; break;
      case '--output':     result.output = argv[++i]; break;
      case '--params':     result.params = argv[++i]; break;
      case '--restore-snapshot': result.restoreSnapshot = argv[++i]; break;
      case '--snapshot-database': result.snapshotDatabase = argv[++i]; break;
      case '--snapshot-provider': result.snapshotProvider = argv[++i]; break;
      case '--no-snapshot':      result.noSnapshot = true; break;
      case '--verbose':          result.verbose = true; break;
      case '--gates-only':       result.gatesOnly = true; break;
      case '--skip-gates': {
        // Two forms: `--skip-gates` (all) and `--skip-gates=name1,name2`
        // (selective). The next-arg form (`--skip-gates name1,name2`) is
        // accepted too when it doesn't look like another flag.
        const embedded = arg.slice('--skip-gates'.length);
        if (embedded.startsWith('=')) {
          const names = embedded.slice(1).split(',').map(s => s.trim()).filter(Boolean);
          result.skipGates = names.length > 0 ? names : 'all';
        } else {
          const next = argv[i + 1];
          if (next && !next.startsWith('--')) {
            result.skipGates = argv[++i]!.split(',').map(s => s.trim()).filter(Boolean);
          } else {
            result.skipGates = 'all';
          }
        }
        break;
      }
      case '--database': result.database = argv[++i]; break;
      case '--name':    result.snapshotName = argv[++i]; break;
      case '--if-exists': result.ifExists = true; break;
      // CDC flags
      case '--session':   result.session = argv[++i]; break;
      case '--capture':   result.capture = argv[++i]; break;
      case '--type':      result.captureType = argv[++i]; break;
      case '--include':   {
        const v = result.tablesToInclude ?? [];
        v.push(argv[++i]!);
        result.tablesToInclude = v;
        break;
      }
      case '--exclude':   {
        const v = result.tablesToExclude ?? [];
        v.push(argv[++i]!);
        result.tablesToExclude = v;
        break;
      }
      case '--baseline':  result.baselineCapture = argv[++i]; break;
      case '--test':      result.testCapture = argv[++i]; break;
      case '--ignore-field': {
        const v = result.fieldsToIgnore ?? [];
        v.push(argv[++i]!);
        result.fieldsToIgnore = v;
        break;
      }
      case '--no-ignore-lsn': result.ignoreLsnDifferences = false; break;
      case '--cdc-provider':  result.cdcProvider = argv[++i]; break;
      default:
        if (arg.startsWith('--')) {
          // Unknown flag — skip the value token if it doesn't look like a flag
          // itself, then warn so the user knows the flag was not recognised.
          const nextIsValue = argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--');
          if (nextIsValue) i++;
          console.warn(`Warning: unrecognised flag "${arg}" ignored.  Run shogun --help for usage.`);
        } else {
          // Bare positional — used as spec source override OR init target dir
          result.specSource = arg;
          result.initDir = arg;
        }
        break;
    }
  }
  return result;
}

function getCliArgs(): string[] {
  const argv = process.argv;

  // Bun standalone executable:
  // ["C:\\bin\\shogun.exe", "--help"]
  if (
    typeof Bun !== 'undefined' &&
    argv[0]?.toLowerCase() === process.execPath.toLowerCase()
  ) {
    return argv.slice(1);
  }

  // Node / tsx:
  // ["node.exe", "src/index.ts", "--help"]
  return argv.slice(2);
}

async function main() {
  const [subcommand, ...rest] = getCliArgs();

  if (!subcommand || subcommand === '--help' || subcommand === '-h') {
    // Parse any --backend flag that was provided alongside --help
    const helpArgs = parseArgs(rest);
    const backend = createBackend(helpArgs.backend);
    const source = getBackendSource(helpArgs.backend);

    process.stdout.write(USAGE);
    process.stdout.write(`\nBackend: ${backend.name} (selected via ${source})\n`);
    process.stdout.write(`Run 'shogun check-backend' to verify dependencies.\n`);
    process.exit(0);
  }

  if (subcommand === '--version' || subcommand === '-v') {
    console.log(getVersion());
    process.exit(0);
  }

  const args = parseArgs(rest);

  if (args.cwd) {
    process.chdir(args.cwd);
  }

  // -----------------------------------------------------------------------
  // Wire up backend for commands that need it (run, snapshot, lint)
  // check-backend wires its own backend.
  // -----------------------------------------------------------------------
  const needsBackend = ['run', 'snapshot', 'lint'].includes(subcommand);

  if (needsBackend) {
    const backend = createBackend(args.backend);
    initExecutor(backend);

    if (subcommand !== 'lint') {
      await checkDependencies();
    }
  }

  switch (subcommand) {
    case 'init': {
      const exitCode = await init({ dir: args.initDir, force: args.force });
      process.exit(exitCode);
      break;
    }
    case 'ls': {
      // The first positional arg is the target (envs, collections, etc.)
      // parseArgs stores it in specSource/initDir — we extract it here.
      const target = args.specSource;
      const exitCode = await ls({
        target,
        collection: typeof args.collection === 'string' ? args.collection : undefined,
        format: args.format as 'pretty' | 'json' | undefined,
      });
      process.exit(exitCode);
      break;
    }
    case 'run': {
      const exitCode = await run({
        env: args.env,
        collection: args.collection,
        tags: args.tags,
        suite: args.suite,
        file: args.file,
        format: args.format as 'pretty' | 'json' | 'tap' | undefined,
        output: args.output,
        params: args.params,
        restoreSnapshot: args.restoreSnapshot,
        noSnapshot: args.noSnapshot,
        snapshotDatabase: args.snapshotDatabase,
        snapshotProvider: args.snapshotProvider,
        verbose: args.verbose,
        gatesOnly: args.gatesOnly,
        skipGates: args.skipGates,
      });
      process.exit(exitCode);
      break;
    }
    case 'snapshot': {
      const exitCode = await snapshot(args);
      process.exit(exitCode);
      break;
    }
    case 'check-backend': {
      const exitCode = await checkBackend({ backend: args.backend });
      process.exit(exitCode);
      break;
    }
    case 'report': {
      await report({ ...args, format: args.format === 'markdown' ? 'pretty' : args.format as 'pretty' | 'json' | 'tap' | undefined });
      process.exit(0);
      break;
    }
    case 'lint': {
      const exitCode = await lint(args);
      process.exit(exitCode);
      break;
    }
    case 'spec': {
      const exitCode = await spec({
        specSource: args.specSource,
        env: args.env,
        endpoint: args.endpoint,
        method: args.method,
        tag: args.tag,
        schema: args.schema,
        search: args.search,
        list: args.list,
        format: args.format as 'pretty' | 'json' | 'markdown' | undefined,
        cwd: args.cwd,
      });
      process.exit(exitCode);
      break;
    }
    case 'coverage': {
      const exitCode = await coverage({
        specSource: args.specSource,
        env: args.env,
        collection: args.collection,
        suite: args.suite,
        tag: args.tag,
        uncovered: args.uncovered,
        gaps: args.gaps,
        detail: args.detail,
        lastRun: args.lastRun,
        runId: args.runId,
        deps: args.deps,
        compare: args.compare,
        compareRunIds: args.compareRunIds,
        minCoverage: args.minCoverage,
        out: args.out,
        format: args.format as 'pretty' | 'json' | 'markdown' | undefined,
        top: args.top,
        suppressDrift: args.suppressDrift,
        sql: args.sql,
        live: args.live,
        cwd: args.cwd,
      });
      process.exit(exitCode);
      break;
    }
    case 'sql': {
      const exitCode = await sqlCmd({
        env: args.env,
        connection: args.sqlConnection,
        schema: args.schema,
        proc: args.proc,
        source: args.sqlSource,
        deps: args.sqlDeps,
        search: args.search,
        format: args.format as 'pretty' | 'json' | 'markdown' | undefined,
        cwd: args.cwd,
      });
      process.exit(exitCode);
      break;
    }
    case 'db': {
      // `shogun db snapshot <action> [flags]`
      // The first two positional args are the db action ("snapshot") and
      // snapshot sub-action ("create", "restore", etc.).
      const dbAction = rest[0] ?? '';
      const dbSnapshotAction = rest[1] ?? '';

      // Re-parse the remaining args (after "snapshot <action>") for flags
      const dbRest = rest.slice(2);
      const dbArgs = parseArgs(dbRest);

      const exitCode = await db({
        env: dbArgs.env,
        cwd: dbArgs.cwd ?? args.cwd,
        action: dbAction,
        snapshotAction: dbSnapshotAction,
        database: dbArgs.database,
        name: dbArgs.snapshotName,
        provider: dbArgs.snapshotProvider ?? dbArgs.specSource,
        ifExists: dbArgs.ifExists,
        format: dbArgs.format as 'pretty' | 'json' | undefined,
        force: dbArgs.force,
      });
      process.exit(exitCode);
      break;
    }
    case 'cdc': {
      // `shogun cdc <action> [flags]`
      const cdcAction = rest[0] as 'start' | 'stop' | 'capture' | 'compare' | undefined;
      const cdcRest = rest.slice(1);
      const cdcArgs = parseArgs(cdcRest);

      const exitCode = await cdc({
        action: cdcAction ?? 'start',
        session: cdcArgs.session,
        capture: cdcArgs.capture,
        captureType: cdcArgs.captureType,
        tablesToInclude: cdcArgs.tablesToInclude,
        tablesToExclude: cdcArgs.tablesToExclude,
        baselineCapture: cdcArgs.baselineCapture,
        testCapture: cdcArgs.testCapture,
        fieldsToIgnore: cdcArgs.fieldsToIgnore,
        ignoreLsnDifferences: cdcArgs.ignoreLsnDifferences,
        provider: cdcArgs.cdcProvider ?? cdcArgs.specSource,
        envFile: cdcArgs.env,
        cwd: cdcArgs.cwd ?? args.cwd,
      });
      process.exit(exitCode);
      break;
    }
    default: {
      console.error(`Unknown subcommand: ${subcommand}`);
      process.stdout.write(USAGE);
      process.exit(1);
    }
  }
}

/*
// Only run main() when executed directly (not when imported for testing)
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err: unknown) => {
  console.error('Fatal error:', err);
  process.exit(1);
  });
}
*/

// Run when invoked directly through Node/tsx or as a Bun standalone executable.
const isDirectExecution =
  typeof Bun !== 'undefined'
    ? true
    : process.argv[1] !== undefined &&
      fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectExecution) {
  main().catch((err: unknown) => {
    console.error('Fatal error:', err);
    process.exit(1);
  });
}