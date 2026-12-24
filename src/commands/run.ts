/**
 * src/commands/run.ts — shogun run subcommand
 */

import { runTests } from '../runner.js';
import { printReport } from '../reporter.js';

export interface RunArgs {
  env?: string;
  collection?: string | string[];
  tags?: string[];
  suite?: string;
  file?: string;
  format?: 'pretty' | 'json' | 'tap';
  output?: string;
  params?: string;
  restoreSnapshot?: string;
  noSnapshot?: boolean;
  snapshotDatabase?: string;
  snapshotProvider?: string;
  verbose?: boolean;
  /** Run the gate phase only — no tests execute (CLI --gates-only) */
  gatesOnly?: boolean;
  /** Gates to skip: 'all', or gate names (CLI --skip-gates[=name1,name2]) */
  skipGates?: 'all' | string[];
}

/**
 * Exit code contract (docs/design/gates-design.md):
 *   0 = pass
 *   1 = test failures (failed > 0 OR dependencyFailed > 0 — the latter is a
 *       deliberate fix: dep-failed-only runs previously exited 0 while the
 *       reporter called them a problem)
 *   2 = gate halt (environment precondition failed — machine-distinguishable
 *       from "the API is broken")
 *
 * Exported for unit testing.
 */
export function mapExitCode(summary: import('../types.js').RunSummary): number {
  if (summary.gateHalt) return 2;
  return summary.failed > 0 || summary.dependencyFailed > 0 ? 1 : 0;
}

export async function run(args: RunArgs): Promise<number> {
  try {
    const summary = await runTests({
      env: args.env,
      collection: args.collection,
      tags: args.tags,
      suite: args.suite,
      file: args.file,
      format: args.format,
      params: args.params,
      restoreSnapshot: args.restoreSnapshot,
      noSnapshot: args.noSnapshot,
      snapshotDatabase: args.snapshotDatabase,
      snapshotProvider: args.snapshotProvider,
      verbose: args.verbose,
      gatesOnly: args.gatesOnly,
      skipGates: args.skipGates,
    });

    // Write JSON output to file (for Playwright and other integrations)
    if (args.output) {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(args.output, JSON.stringify(summary, null, 2) + '\n', 'utf8');
    }

    if (args.format === 'json') {
      printReport(summary, 'json');
    } else if (args.format === 'tap') {
      printReport(summary, 'tap');
    }

    return mapExitCode(summary);
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
