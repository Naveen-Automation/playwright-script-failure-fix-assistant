/**
 * Scans the workspace for Playwright's JSON report and extracts failures.
 * Thin fs adapter around the pure reportReader.
 */
import * as fs from 'fs';
import { Failure } from './types';
import { FsLike, locateReport, readFailures } from './evidence/reportReader';

const realFs: FsLike = {
  exists: p => fs.existsSync(p),
  readText: p => fs.readFileSync(p, 'utf-8'),
  listDir: p =>
    fs.readdirSync(p, { withFileTypes: true }).map(d => ({ name: d.name, isDirectory: d.isDirectory() }))
};

export interface ScanResult {
  reportPath: string | null;
  failures: Failure[];
  problem?: string;
  /** mtime of the report file, if available — identifies a distinct test run. */
  reportMTimeMs?: number;
}

export function scanWorkspace(root: string): ScanResult {
  const reportPath = locateReport(root, realFs);
  if (!reportPath) {
    return {
      reportPath: null,
      failures: [],
      problem:
        'No test-results/results.json found. Add the JSON reporter to playwright.config: ' +
        `reporter: [['list'], ['json', { outputFile: 'test-results/results.json' }]] — then run your tests.`
    };
  }
  let reportMTimeMs: number | undefined;
  try {
    reportMTimeMs = fs.statSync(reportPath).mtimeMs;
  } catch {
    // best-effort — falls back to no dedupe signature
  }
  try {
    const data = JSON.parse(realFs.readText(reportPath));
    return { reportPath, failures: readFailures(data, realFs), reportMTimeMs };
  } catch (err) {
    return {
      reportPath,
      failures: [],
      problem: `Could not parse ${reportPath}: ${err instanceof Error ? err.message : err}`
    };
  }
}
