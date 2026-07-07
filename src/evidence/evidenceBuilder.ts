/**
 * Builds the evidence bundle for a failure: source snippet around the failing
 * line, Playwright's error-context page snapshot, and files referenced in the
 * stack trace. Uses plain fs — no vscode imports.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Evidence, Failure } from '../types';

export function buildEvidence(failure: Failure, workspaceRoot: string, contextLines: number): Evidence {
  return {
    sourceSnippet: readSnippet(failure.file, failure.line, contextLines),
    errorContext: readErrorContext(failure),
    relatedFiles: readStackFiles(failure, workspaceRoot)
  };
}

function readSnippet(file: string, line: number, contextLines: number): string {
  try {
    const lines = fs.readFileSync(file, 'utf-8').split('\n');
    const from = Math.max(0, line - 1 - Math.floor(contextLines / 2));
    const to = Math.min(lines.length, line - 1 + Math.ceil(contextLines / 2));
    return lines
      .slice(from, to)
      .map((text, i) => `${from + i + 1}: ${text}`)
      .join('\n');
  } catch {
    return '';
  }
}

/** Playwright attaches an "error-context" markdown page snapshot on failure — gold for diagnosis. */
function readErrorContext(failure: Failure): string | undefined {
  const att = failure.attachments.find(
    a => /error-context/i.test(a.name) || a.contentType === 'text/markdown'
  );
  if (!att) return undefined;
  try {
    return fs.readFileSync(att.path, 'utf-8').slice(0, 6000);
  } catch {
    return undefined;
  }
}

/** Pull up to 2 workspace files referenced by the stack trace (page objects, helpers). */
function readStackFiles(failure: Failure, workspaceRoot: string): Evidence['relatedFiles'] {
  const out: Evidence['relatedFiles'] = [];
  const seen = new Set<string>([path.normalize(failure.file)]);
  const re = /((?:[A-Za-z]:)?[\\/][^\s:()]+\.(?:ts|js|mjs|tsx))(?::\d+)?/g;

  let m: RegExpExecArray | null;
  while ((m = re.exec(failure.errorStack)) !== null && out.length < 2) {
    const p = path.normalize(m[1]);
    if (seen.has(p)) continue;
    seen.add(p);
    if (!p.startsWith(path.normalize(workspaceRoot))) continue;
    if (p.includes(`${path.sep}node_modules${path.sep}`)) continue;
    try {
      out.push({
        relativePath: path.relative(workspaceRoot, p).replace(/\\/g, '/'),
        snippet: fs.readFileSync(p, 'utf-8').slice(0, 2500)
      });
    } catch {
      // unreadable — skip
    }
  }
  return out;
}
