/**
 * src/commands/lint.ts — shogun lint subcommand
 * Validates all YAML test files against the TestDefinition schema (no HTTP calls).
 *
 * Extended checks:
 *  - dependsOn refs point to real test files
 *  - setup_fixtures refs point to real fixture files
 *  - No circular dependencies in dependsOn chains
 *  - Inline scripts: duplicate const/let/var declarations (TransformError prevention)
 */

import { readdirSync, existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as yaml from 'js-yaml';
import {
  loadConfig, loadTestFile, loadCollection, loadSetupFixture,
  buildDependencyOrder, resolveTestRef, loadSuite,
} from '../loader.js';
import { transpileInlineScript } from '../scripter.js';

export interface LintArgs {
  file?: string;
}

export async function lint(args: LintArgs): Promise<number> {
  const cwd = process.cwd();
  const config = loadConfig(cwd);
  // Use empty env for lint — no env vars needed for schema validation
  const env: Record<string, string> = {};

  const testsDir = join(cwd, config.paths?.tests ?? 'tests');
  const collectionsDir = join(testsDir, 'collections');

  let files: string[] = [];

  if (args.file) {
    files = [resolve(args.file)];
  } else {
    files = discoverAllTestFiles(config, cwd);
  }

  if (files.length === 0) {
    console.log('No test files found.');
    return 0;
  }

  let errorCount = 0;

  console.log(`Linting ${files.length} test file(s)...\n`);

  // -------------------------------------------------------------------------
  // Phase 1: Schema validation
  // -------------------------------------------------------------------------

  const validFiles: string[] = [];

  for (const file of files) {
    try {
      loadTestFile(file, env);
      console.log(`  ✓ ${file}`);
      validFiles.push(file);
    } catch (err) {
      errorCount++;
      console.error(`  ✗ ${file}`);
      console.error(`    ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // -------------------------------------------------------------------------
  // Phase 1b: SQL test validation (connection refs + parameter files)
  // -------------------------------------------------------------------------

  if (validFiles.length > 0) {
    console.log('\nValidating SQL test definitions...\n');

    for (const file of validFiles) {
      let parsed: Record<string, unknown>;
      try {
        parsed = yaml.load(readFileSync(file, 'utf8')) as Record<string, unknown>;
      } catch {
        continue; // Already caught in Phase 1
      }

      // Skip non-SQL tests
      if (parsed?.type !== 'sql') continue;

      const sql = parsed?.sql as Record<string, unknown> | undefined;
      if (!sql) {
        errorCount++;
        console.error(`  ✗ ${file}`);
        console.error(`    type: sql but missing sql: block`);
        continue;
      }

      let testOk = true;

      // Validate connection ref
      const connectionName = sql.connection as string | undefined;
      if (connectionName && config.connections && !config.connections[connectionName]) {
        errorCount++;
        testOk = false;
        console.error(`  ✗ ${file}`);
        console.error(`    sql.connection: "${connectionName}" not found in config.connections`);
        console.error(`    Available: ${Object.keys(config.connections).join(', ') || '(none)'}`);
      } else if (connectionName && !config.connections) {
        errorCount++;
        testOk = false;
        console.error(`  ✗ ${file}`);
        console.error(`    sql.connection: "${connectionName}" — no connections block in shogun.config.yaml`);
      }

      // Validate parameter file (if file-based)
      const params = sql.parameters as Record<string, unknown> | undefined;
      if (params && 'file' in params) {
        const paramFile = params.file as string;
        const testDir = resolve(file, '..');
        const paramPath = resolve(testDir, paramFile);
        if (!existsSync(paramPath)) {
          errorCount++;
          testOk = false;
          console.error(`  ✗ ${file}`);
          console.error(`    sql.parameters.file: "${paramFile}" — file not found at ${paramPath}`);
        } else {
          // Validate the parameter file has the right structure
          try {
            const paramRaw = readFileSync(paramPath, 'utf8');
            const paramParsed = yaml.load(paramRaw) as Record<string, unknown>;
            if (!paramParsed || !Array.isArray(paramParsed.parameters)) {
              errorCount++;
              testOk = false;
              console.error(`  ✗ ${file}`);
              console.error(`    sql.parameters.file: "${paramFile}" — missing "parameters" array`);
            }
          } catch (paramErr) {
            errorCount++;
            testOk = false;
            console.error(`  ✗ ${file}`);
            console.error(`    sql.parameters.file: "${paramFile}" — ${paramErr instanceof Error ? paramErr.message : String(paramErr)}`);
          }
        }
      }

      if (testOk) {
        console.log(`  ✓ ${file} (sql: ${sql.proc})`);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Phase 1c: Agent test warnings
  // -------------------------------------------------------------------------

  if (validFiles.length > 0) {
    let hasAgentWarnings = false;
    const agentWarnings: string[] = [];

    for (const file of validFiles) {
      let parsed: Record<string, unknown>;
      try {
        parsed = yaml.load(readFileSync(file, 'utf8')) as Record<string, unknown>;
      } catch {
        continue; // Already caught in Phase 1
      }

      if (parsed?.type !== 'agent') continue;

      hasAgentWarnings = true;
      const evaluate = parsed['evaluate'] as Record<string, unknown> | undefined;

      // Warn on missing criteria (holistic evaluation works but is less useful)
      if (!evaluate?.['criteria']) {
        agentWarnings.push(`  ⚠ ${file}: agent test has no evaluate.criteria — evaluation will be holistic only`);
      }

      // Warn on very low min_pass
      const minPass = evaluate?.['min_pass'];
      if (typeof minPass === 'number' && minPass < 50) {
        agentWarnings.push(`  ⚠ ${file}: min_pass ${minPass} is very low — consider whether this is intentional`);
      }
    }

    if (hasAgentWarnings) {
      console.log('\nValidating agent test definitions...\n');
      if (agentWarnings.length > 0) {
        for (const w of agentWarnings) {
          console.warn(w);
        }
      } else {
        console.log('  All agent tests have criteria and reasonable thresholds.');
      }
    }
  }

  // -------------------------------------------------------------------------
  // Phase 2: Collection-level validation (setup_fixtures + order refs)
  // -------------------------------------------------------------------------

  if (!args.file && existsSync(collectionsDir)) {
    console.log('\nLinting collection definitions...\n');

    const collectionNames = readdirSync(collectionsDir, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => d.name);

    for (const collectionName of collectionNames) {
      const collectionFile = join(collectionsDir, collectionName, '_collection.yaml');
      if (!existsSync(collectionFile)) continue;

      // Try loading the collection (validates schema + order refs)
      try {
        const { definition } = loadCollection(collectionName, config, cwd);

        // Validate setup_fixtures refs
        if (definition.setup_fixtures?.length) {
          for (const fixtureName of definition.setup_fixtures) {
            try {
              loadSetupFixture(fixtureName, config, cwd);
            } catch (err) {
              errorCount++;
              console.error(`  ✗ ${collectionName}/_collection.yaml`);
              console.error(`    setup_fixtures: "${fixtureName}" — ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }

        console.log(`  ✓ ${collectionName}/_collection.yaml`);
      } catch (err) {
        errorCount++;
        console.error(`  ✗ ${collectionName}/_collection.yaml`);
        console.error(`    ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Phase 3: dependsOn validation — ref existence + cycle detection
  // -------------------------------------------------------------------------

  if (!args.file && existsSync(collectionsDir)) {
    console.log('\nChecking dependsOn references...\n');

    // Discover all tests that have dependsOn
    const allCollectionNames = readdirSync(collectionsDir, { withFileTypes: true })
      .filter(d => d.isDirectory() && !d.name.startsWith('_'))
      .map(d => d.name);

    for (const collectionName of allCollectionNames) {
      const colDir = join(collectionsDir, collectionName);
      const testFileNames = readdirSync(colDir)
        .filter(f => f.endsWith('.yaml') && f !== '_collection.yaml');

      for (const fname of testFileNames) {
        const testName = fname.replace(/\.yaml$/, '');
        const filePath = join(colDir, fname);
        const canonicalId = `${collectionName}/${testName}`;

        // Parse raw YAML to check for dependsOn without full schema validation
        let parsed: Record<string, unknown>;
        try {
          parsed = yaml.load(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
        } catch {
          continue; // Already caught in Phase 1
        }

        const deps = (parsed?.dependsOn as string[] | undefined) ?? [];
        if (deps.length === 0) continue;

        let testOk = true;

        // Check each dep ref resolves to a real file
        for (const depRef of deps) {
          let resolvedId: string;
          let resolvedFile: string;
          try {
            const resolved = resolveTestRef(depRef, collectionName, collectionsDir);
            resolvedId = resolved.canonicalId;
            resolvedFile = resolved.filePath;
          } catch (err) {
            errorCount++;
            testOk = false;
            console.error(`  ✗ ${canonicalId} — dependsOn: "${depRef}"`);
            console.error(`    ${err instanceof Error ? err.message : String(err)}`);
            continue;
          }

          if (!existsSync(resolvedFile)) {
            errorCount++;
            testOk = false;
            console.error(`  ✗ ${canonicalId} — dependsOn: "${depRef}"`);
            console.error(`    File not found: ${resolvedFile}`);
          }
        }

        // Cycle detection for this test
        if (testOk) {
          try {
            buildDependencyOrder(canonicalId, collectionsDir, env);
            console.log(`  ✓ ${canonicalId} (${deps.length} dep${deps.length === 1 ? '' : 's'})`);
          } catch (err) {
            errorCount++;
            console.error(`  ✗ ${canonicalId}`);
            console.error(`    ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Phase 4: Inline script static analysis — duplicate variable declarations
  // -------------------------------------------------------------------------

  console.log('\nChecking inline scripts for duplicate declarations...\n');

  // Check test files
  for (const file of files) {
    let parsed: Record<string, unknown>;
    try {
      parsed = yaml.load(readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch {
      continue; // Already caught in Phase 1
    }

    const scriptSlots: Array<{ slot: string; source: string }> = [];
    for (const slot of ['pre', 'post'] as const) {
      const src = parsed?.[slot];
      if (typeof src === 'string' && src.trim()) {
        scriptSlots.push({ slot, source: src });
      }
    }

    // SQL pre/post scripts (nested under sql: block)
    const sqlBlock = parsed?.sql as Record<string, unknown> | undefined;
    if (sqlBlock) {
      for (const slot of ['pre', 'post'] as const) {
        const src = sqlBlock[slot];
        if (typeof src === 'string' && src.trim()) {
          scriptSlots.push({ slot: `sql.${slot}`, source: src });
        }
      }
    }

    for (const { slot, source } of scriptSlots) {
      // Transpile-for-analysis first (#162): a script that fails to
      // transpile here fails loudly at runtime — mirror it as a finding
      // instead of silently analyzing raw TS text.
      const transpiled = await transpileInlineScript(source);
      if (!transpiled.ok) {
        errorCount++;
        console.error(`  ✗ ${file} [${slot}]`);
        console.error(`    script fails to transpile — will fail at runtime:`);
        console.error(`    ${transpiled.error}`);
        continue;
      }
      const dupes = findDuplicateDeclarations(transpiled.js);
      if (dupes.length > 0) {
        errorCount++;
        console.error(`  ✗ ${file} [${slot}]`);
        for (const { name, lines } of dupes) {
          console.error(`    duplicate declaration: "${name}" declared at lines ${lines.join(', ')}`);
        }
      } else {
        console.log(`  ✓ ${file} [${slot}]`);
      }
    }
  }

  // Check collection setup/teardown scripts
  if (!args.file && existsSync(collectionsDir)) {
    const collectionNames = readdirSync(collectionsDir, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => d.name);

    for (const collectionName of collectionNames) {
      const collectionFile = join(collectionsDir, collectionName, '_collection.yaml');
      if (!existsSync(collectionFile)) continue;

      let parsed: Record<string, unknown>;
      try {
        parsed = yaml.load(readFileSync(collectionFile, 'utf8')) as Record<string, unknown>;
      } catch {
        continue;
      }

      for (const slot of ['setup', 'teardown'] as const) {
        const src = parsed?.[slot];
        if (typeof src === 'string' && src.trim()) {
          // Same transpile-for-analysis gate as the test slots above (#162).
          const transpiled = await transpileInlineScript(src);
          if (!transpiled.ok) {
            errorCount++;
            console.error(`  ✗ ${collectionName}/_collection.yaml [${slot}]`);
            console.error(`    script fails to transpile — will fail at runtime:`);
            console.error(`    ${transpiled.error}`);
            continue;
          }
          const dupes = findDuplicateDeclarations(transpiled.js);
          if (dupes.length > 0) {
            errorCount++;
            console.error(`  ✗ ${collectionName}/_collection.yaml [${slot}]`);
            for (const { name, lines } of dupes) {
              console.error(`    duplicate declaration: "${name}" declared at lines ${lines.join(', ')}`);
            }
          } else {
            console.log(`  ✓ ${collectionName}/_collection.yaml [${slot}]`);
          }
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Phase 5: Inline script static analysis — unsafe encodeURIComponent on
  //          ctx.request.path (should use encodeFilePath from scripts/url.ts)
  // -------------------------------------------------------------------------

  console.log('\nChecking inline scripts for unsafe path encoding...\n');

  const allTestAndCollectionFiles: Array<{ file: string; slots: string[] }> = [];

  for (const file of files) {
    allTestAndCollectionFiles.push({ file, slots: ['pre', 'post'] });
  }

  if (!args.file && existsSync(collectionsDir)) {
    const collectionNames = readdirSync(collectionsDir, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => d.name);
    for (const collectionName of collectionNames) {
      const collectionFile = join(collectionsDir, collectionName, '_collection.yaml');
      if (existsSync(collectionFile)) {
        allTestAndCollectionFiles.push({ file: collectionFile, slots: ['setup', 'teardown'] });
      }
    }
  }

  for (const { file, slots } of allTestAndCollectionFiles) {
    let parsed: Record<string, unknown>;
    try {
      parsed = yaml.load(readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch {
      continue;
    }

    for (const slot of slots) {
      const src = parsed?.[slot];
      if (typeof src !== 'string' || !src.trim()) continue;

      const transpiled = await transpileInlineScript(src);
      if (!transpiled.ok) {
        // #162: mirror the runtime's transpile failure as a finding —
        // Phase 5 used to analyze the raw TS text on this path.
        errorCount++;
        console.error(`  ✗ ${file} [${slot}]`);
        console.error(`    script fails to transpile — will fail at runtime:`);
        console.error(`    ${transpiled.error}`);
        continue;
      }
      const hits = findUnsafePathEncoding(transpiled.js);
      if (hits.length > 0) {
        errorCount++;
        console.error(`  ✗ ${file} [${slot}]`);
        for (const { line, lineNo } of hits) {
          console.error(`    line ${lineNo}: encodeURIComponent() on ctx.request.path encodes '/' → '%2F' and breaks file-path routing`);
          console.error(`      ${line.trim()}`);
          console.error(`    Fix: use encodeFilePath() from ctx.scripts.url`);
        }
      } else {
        console.log(`  ✓ ${file} [${slot}]`);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Phase 6: Suites & pre-flight gates — schema, names, probe shape,
  // env-var refs, check-script compilation. A gate that fails lint would
  // fail (or mislead) at run time; catch it before any HTTP is spent.
  // -------------------------------------------------------------------------

  errorCount += await lintSuites(config, cwd);

  console.log('');

  if (errorCount > 0) {
    console.error(`${errorCount} issue(s) found.`);
    return 1;
  }

  console.log(`All checks passed.`);
  return 0;
}

// ---------------------------------------------------------------------------
// Suite & gate linting
// ---------------------------------------------------------------------------

/**
 * Lint every suite file: loadSuite enforces the schema (including the
 * probe/check exclusivity refine); gate-level checks cover names, probe
 * shape, ${VAR} references, and check-script compilation.
 */
async function lintSuites(config: ReturnType<typeof loadConfig>, cwd: string): Promise<number> {
  const suitesDir = join(cwd, config.paths?.tests ?? 'tests', 'suites');
  if (!existsSync(suitesDir)) return 0;

  const suiteFiles = readdirSync(suitesDir)
    .filter(f => f.endsWith('.yaml') || f.endsWith('.yml'))
    .sort();
  if (suiteFiles.length === 0) return 0;

  console.log('Suites & gates:');
  let errors = 0;

  // Known env keys across ALL env files + process env — ${VAR} refs are
  // resolved at run time against the active env; a ref found in no env file
  // is a warning (runtime env may provide it), never a hard error.
  const envKeys = collectEnvKeys(config, cwd);

  for (const file of suiteFiles) {
    const suiteName = file.replace(/\.ya?ml$/, '');
    try {
      const suite = loadSuite(suiteName, config, cwd);
      console.log(`  ✓ ${file}`);

      if (!suite.gates?.length) continue;

      const seenNames = new Set<string>();
      for (const gate of suite.gates) {
        const label = `${file} → gate '${gate.name}'`;

        // Names: kebab-case, unique, file-safe (they name evidence logs)
        if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(gate.name)) {
          errors++;
          console.error(`  ✗ ${label}: name must be kebab-case (lowercase, hyphen-separated) — it names the evidence log`);
          continue;
        }
        if (seenNames.has(gate.name)) {
          errors++;
          console.error(`  ✗ ${label}: duplicate gate name in suite`);
          continue;
        }
        seenNames.add(gate.name);

        if (gate.probe) {
          // Exactly one of path / url
          const targetCount = (gate.probe.path ? 1 : 0) + (gate.probe.url ? 1 : 0);
          if (targetCount !== 1) {
            errors++;
            console.error(`  ✗ ${label}: probe must have exactly one of \`path\` (BASE_URL-relative) or \`url\` (absolute)`);
          }
          // ${VAR} references — warn when no env file defines them
          const refs = collectEnvRefs(
            gate.probe.path ?? gate.probe.url ?? '',
            ...Object.values(gate.probe.headers ?? {}),
          );
          for (const ref of refs) {
            if (!envKeys.has(ref)) {
              console.warn(`  ⚠ ${label}: \${${ref}} is not defined in any env file (may come from runtime env)`);
            }
          }
        }

        if (gate.check) {
          // Check scripts must compile — same rule as inline test scripts
          const transpiled = await transpileInlineScript(gate.check);
          if (!transpiled.ok) {
            errors++;
            console.error(`  ✗ ${label}: check script fails to transpile — will fail at runtime:`);
            console.error(`    ${transpiled.error}`);
          }
        }
      }
    } catch (err) {
      errors++;
      console.error(`  ✗ ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return errors;
}

/** Collect all ${VAR} tokens from a set of strings. */
function collectEnvRefs(...texts: string[]): string[] {
  const refs = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(/\$\{([A-Z0-9_]+)\}/g)) {
      refs.add(match[1]);
    }
  }
  return [...refs];
}

/** Collect every key defined in any env file, plus process env. */
function collectEnvKeys(config: ReturnType<typeof loadConfig>, cwd: string): Set<string> {
  const keys = new Set<string>(Object.keys(process.env));
  const envsDir = join(cwd, config.paths?.envs ?? 'envs');
  if (!existsSync(envsDir)) return keys;
  for (const file of readdirSync(envsDir)) {
    if (!file.endsWith('.env')) continue;
    const content = readFileSync(join(envsDir, file), 'utf8');
    for (const line of content.split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=/);
      if (m) keys.add(m[1]);
    }
  }
  return keys;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Scans an inline script block for duplicate const/let/var declarations
 * at the TOP LEVEL of the script (brace depth 0).
 *
 * `const` is block-scoped in JavaScript, so re-using the same name inside
 * separate `if`/`try`/`for` blocks is legal. The duplicate that esbuild
 * actually rejects is when the same name is declared twice at the same
 * top-level scope with no intervening block boundary.
 *
 * Strategy: track brace nesting depth as we scan line-by-line. Only record
 * declarations found at depth 0. Two depth-0 declarations of the same name
 * are flagged as duplicates.
 *
 * Handles:
 *   const name = ...
 *   let   name = ...
 *   var   name = ...
 *   const { a, b } = ...        (destructuring — each binding extracted)
 *   const [ a, b ] = ...        (array destructuring)
 *
 * Does NOT attempt full AST parsing — intentionally simple because the goal
 * is "catch the obvious duplicate that esbuild would reject at top scope",
 * not "lint all JavaScript".
 */
export function findDuplicateDeclarations(
  source: string,
): Array<{ name: string; lines: number[] }> {
  // Track name → [line numbers where declared at depth 0]
  const seen = new Map<string, number[]>();

  const lines = source.split('\n');

  // Matches:  const NAME    let NAME    var NAME
  const simpleRe = /^\s*(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:[:=,;)]|$)/;
  // Matches destructuring:  const { a, b: c, ...rest }  or  const [a, b]
  const destructureRe = /^\s*(?:const|let|var)\s*[{[](.*?)[}\]]/;

  let depth = 0;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = lines[i];

    // Skip comment lines
    if (/^\s*\/\//.test(line)) continue;

    // Count brace changes on this line (ignoring strings/template literals — good enough for short scripts)
    const opens = (line.match(/\{/g) ?? []).length;
    const closes = (line.match(/\}/g) ?? []).length;

    // Only record declarations at top level (depth 0 BEFORE any braces on this line open)
    if (depth === 0) {
      const simpleMatch = simpleRe.exec(line);
      if (simpleMatch) {
        const name = simpleMatch[1];
        if (!seen.has(name)) seen.set(name, []);
        seen.get(name)!.push(lineNo);
      } else {
        const destructureMatch = destructureRe.exec(line);
        if (destructureMatch) {
          const inner = destructureMatch[1];
          for (const part of inner.split(',')) {
            const cleaned = part
              .replace(/\.\.\./g, '')
              .replace(/.*:\s*/g, '')
              .replace(/\s*=.*/g, '')
              .trim();
            if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(cleaned)) {
              if (!seen.has(cleaned)) seen.set(cleaned, []);
              seen.get(cleaned)!.push(lineNo);
            }
          }
        }
      }
    }

    depth += opens - closes;
    if (depth < 0) depth = 0; // guard against template literals / object literals in expressions
  }

  // Return only the names that appear more than once at top level
  const dupes: Array<{ name: string; lines: number[] }> = [];
  for (const [name, lineNos] of seen) {
    if (lineNos.length > 1) {
      dupes.push({ name, lines: lineNos });
    }
  }
  return dupes;
}

/**
 * Scans an inline script block for lines that build `ctx.request.path` using
 * bare `encodeURIComponent()` around a file-path or dir-path variable.
 *
 * The Enigma/Enigma API uses real '/' as path separators — encodeURIComponent
 * converts '/' to '%2F' which breaks routing (returns 404). The fix is to use
 * `encodeFilePath()` from `ctx.scripts.url` which encodes per segment.
 *
 * Detection heuristic: a line that contains BOTH:
 *   - `ctx.request.path` (assignment to the path)
 *   - `encodeURIComponent(` with an argument whose name contains "path" or "dir"
 *     (case-insensitive), e.g. filePath, dirPath, FILE_PATH
 *
 * Identifiers like className, methodName, checkpointId, patternName do NOT
 * match the heuristic — encodeURIComponent is correct for those because they
 * will never contain forward-slash path separators.
 */
export function findUnsafePathEncoding(
  source: string,
): Array<{ lineNo: number; line: string }> {
  const hits: Array<{ lineNo: number; line: string }> = [];
  const lines = source.split('\n');

  // Matches encodeURIComponent(somePathOrDirVariable) where variable name
  // contains "path" or "dir" (case-insensitive).
  const unsafeRe = /encodeURIComponent\(([A-Za-z_$][A-Za-z0-9_$]*)\)/g;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Skip comment lines
    if (/^\s*\/\//.test(line)) continue;

    if (!line.includes('ctx.request.path') || !line.includes('encodeURIComponent(')) continue;

    // Check if any encodeURIComponent call argument looks like a file/dir path variable
    unsafeRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    let foundPathArg = false;
    while ((match = unsafeRe.exec(line)) !== null) {
      const argName = match[1];
      if (/path|dir/i.test(argName)) {
        foundPathArg = true;
        break;
      }
    }

    if (foundPathArg) {
      hits.push({ lineNo: i + 1, line });
    }
  }

  return hits;
}

function discoverAllTestFiles(config: ReturnType<typeof loadConfig>, cwd: string = process.cwd()): string[] {
  const collectionsDir = join(cwd, config.paths?.tests ?? 'tests', 'collections');
  if (!existsSync(collectionsDir)) return [];

  const files: string[] = [];
  const collections = readdirSync(collectionsDir, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => d.name);

  for (const col of collections) {
    const colDir = join(collectionsDir, col);
    const yamlFiles = readdirSync(colDir)
      .filter(f => f.endsWith('.yaml') && f !== '_collection.yaml');
    for (const f of yamlFiles) {
      files.push(join(colDir, f));
    }
  }

  return files;
}
