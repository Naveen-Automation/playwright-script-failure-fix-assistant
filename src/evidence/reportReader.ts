/**
 * Reads Playwright's JSON reporter output and extracts failed tests.
 * Pure module — file access is injected so it can be tested without a workspace.
 */
import * as path from 'path';
import { Attachment, Failure } from '../types';

export interface FsLike {
  exists(p: string): boolean;
  readText(p: string): string;
  listDir(p: string): Array<{ name: string; isDirectory: boolean }>;
}

const ANSI = /\[[0-9;]*[A-Za-z]/g;

export function deAnsi(s: string): string {
  return s.replace(ANSI, '');
}

/**
 * Search the workspace for the JSON report, preferring the conventional
 * test-results/results.json. Skips heavy folders. Breadth-first, so the
 * shallowest report wins.
 */
export function locateReport(root: string, fsx: FsLike, maxDepth = 6): string | null {
  const SKIP = new Set(['node_modules', 'dist', 'out', 'build', 'coverage', 'playwright-report']);
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];

  while (queue.length) {
    const { dir, depth } = queue.shift()!;
    const candidate = path.join(dir, 'test-results', 'results.json');
    if (fsx.exists(candidate)) return candidate;

    if (depth >= maxDepth) continue;
    let entries: Array<{ name: string; isDirectory: boolean }>;
    try {
      entries = fsx.listDir(dir);
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory && !e.name.startsWith('.') && !SKIP.has(e.name)) {
        queue.push({ dir: path.join(dir, e.name), depth: depth + 1 });
      }
    }
  }
  return null;
}

/** Extract the failing line number in the test file from an error stack. */
export function failingLine(stack: string, testFile: string): number {
  const base = path.basename(testFile).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = stack.match(new RegExp(`${base}:(\\d+)`));
  return m ? parseInt(m[1], 10) : 1;
}

/**
 * Walk the report and return each unique failed spec.
 * A spec that failed in several browser projects is reported once,
 * using the first failing result.
 */
export function readFailures(reportJson: unknown, fsx: FsLike): Failure[] {
  const report = reportJson as any;
  if (!report || !Array.isArray(report.suites)) return [];

  const rootDir: string = report.config?.rootDir ?? '';
  const seen = new Set<string>();
  const failures: Failure[] = [];

  const visit = (suite: any, inheritedFile?: string): void => {
    const suiteFile: string | undefined = suite.file ?? inheritedFile;

    for (const spec of suite.specs ?? []) {
      if (spec.ok !== false) continue;

      let absFile = spec.file ?? suiteFile ?? '';
      if (absFile && !path.isAbsolute(absFile)) absFile = path.join(rootDir, absFile);
      absFile = absFile.replace(/\\/g, '/');

      const id = `${absFile}::${spec.title}`;
      if (seen.has(id)) continue;
      seen.add(id);

      let message = 'Test failed';
      let stack = '';
      let project: string | undefined;
      let durationMs: number | undefined;
      let attachments: Attachment[] = [];

      outer:
      for (const t of spec.tests ?? []) {
        for (const r of t.results ?? []) {
          if (r.status === 'failed' || r.status === 'timedOut' || r.status === 'interrupted') {
            message = deAnsi(r.error?.message ?? r.errors?.[0]?.message ?? message);
            stack = deAnsi(r.error?.stack ?? '');
            project = t.projectName;
            durationMs = r.duration;
            attachments = (r.attachments ?? [])
              .filter((a: any) => typeof a.path === 'string' && fsx.exists(a.path))
              .map((a: any) => ({
                name: attachmentName(a),
                path: String(a.path),
                contentType: String(a.contentType ?? 'application/octet-stream')
              }));
            break outer;
          }
        }
      }

      failures.push({
        id,
        title: String(spec.title),
        file: absFile,
        fileRelative: rootDir ? path.relative(rootDir, absFile).replace(/\\/g, '/') : absFile,
        line: failingLine(stack, absFile),
        errorMessage: message,
        errorStack: stack,
        project,
        durationMs,
        attachments,
        detectedAt: new Date().toISOString()
      });
    }

    for (const child of suite.suites ?? []) visit(child, suiteFile);
  };

  for (const suite of report.suites) visit(suite);
  return failures;
}

function attachmentName(a: any): string {
  const raw = String(a.name ?? 'attachment');
  if (path.extname(raw)) return raw;
  const ext = a.path ? path.extname(String(a.path)) : '';
  return raw + ext;
}
