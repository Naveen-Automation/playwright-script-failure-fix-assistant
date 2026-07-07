/**
 * Search/replace patch engine.
 *
 * Instead of unified diffs (which LLMs frequently get wrong — bad line numbers,
 * mangled context), the AI is asked for explicit blocks:
 *
 *   <<<<<<< SEARCH path/to/file.ts
 *   ...exact existing lines...
 *   =======
 *   ...replacement lines...
 *   >>>>>>> REPLACE
 *
 * Application is by content match: exact first, then whitespace-tolerant.
 * Zero matches or ambiguous (multiple) matches are refused loudly rather
 * than guessing.
 *
 * Pure module — no vscode/fs imports.
 */
import { Edit, Patch } from '../types';

// Marker lines: `<<<<<<< SEARCH [file]`, `=======`, `>>>>>>> REPLACE`.
// The file capture must not cross a newline, so blocks without a path work.
const BLOCK = /<{5,9}[ \t]*SEARCH[ \t]*([^\r\n]*)\r?\n([\s\S]*?)\r?\n={5,9}[ \t]*\r?\n([\s\S]*?)\r?\n?>{5,9}[ \t]*REPLACE/g;

/** Parse every search/replace block out of an AI response. */
export function parseEdits(text: string, defaultFile: string): Edit[] {
  const edits: Edit[] = [];
  let m: RegExpExecArray | null;
  BLOCK.lastIndex = 0;
  while ((m = BLOCK.exec(text)) !== null) {
    const file = (m[1].trim() || defaultFile).replace(/\\/g, '/');
    const search = m[2];
    const replace = m[3];
    if (search.trim().length === 0) continue; // refuse empty anchors
    edits.push({ file, search, replace });
  }
  return edits;
}

export interface ApplyResult {
  ok: boolean;
  content: string;
  error?: string;
}

/** Apply one edit to file content. */
export function applyEdit(content: string, edit: Edit): ApplyResult {
  // 1. Exact match
  const exact = indexOfAll(content, edit.search);
  if (exact.length === 1) {
    return {
      ok: true,
      content: content.slice(0, exact[0]) + edit.replace + content.slice(exact[0] + edit.search.length)
    };
  }
  if (exact.length > 1) {
    return { ok: false, content, error: `Search text is ambiguous (${exact.length} matches) — refusing to guess.` };
  }

  // 2. Whitespace-tolerant match: compare trimmed lines
  const contentLines = content.split('\n');
  const searchLines = edit.search.split('\n').map(l => l.trim());
  const starts: number[] = [];
  for (let i = 0; i + searchLines.length <= contentLines.length; i++) {
    let hit = true;
    for (let k = 0; k < searchLines.length; k++) {
      if (contentLines[i + k].trim() !== searchLines[k]) { hit = false; break; }
    }
    if (hit) starts.push(i);
  }
  if (starts.length === 1) {
    const replaced = [
      ...contentLines.slice(0, starts[0]),
      ...edit.replace.split('\n'),
      ...contentLines.slice(starts[0] + searchLines.length)
    ];
    return { ok: true, content: replaced.join('\n') };
  }
  if (starts.length > 1) {
    return { ok: false, content, error: `Search text is ambiguous (${starts.length} fuzzy matches) — refusing to guess.` };
  }

  return { ok: false, content, error: 'Search text not found in file — it may have changed since the fix was generated.' };
}

/** Apply all edits that target one file, in order. */
export function applyEditsToContent(content: string, edits: Edit[]): ApplyResult {
  let current = content;
  for (const e of edits) {
    const r = applyEdit(current, e);
    if (!r.ok) return r;
    current = r.content;
  }
  return { ok: true, content: current };
}

/** Group a patch's edits by target file. */
export function editsByFile(patch: Patch): Map<string, Edit[]> {
  const map = new Map<string, Edit[]>();
  for (const e of patch.edits) {
    const list = map.get(e.file) ?? [];
    list.push(e);
    map.set(e.file, list);
  }
  return map;
}

function indexOfAll(haystack: string, needle: string): number[] {
  const out: number[] = [];
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    out.push(idx);
    idx = haystack.indexOf(needle, idx + 1);
  }
  return out;
}
