/**
 * Validation of Copilot CLI replies. Pure module.
 *
 * The CLI is a general-purpose agent, so replies may carry banners, markdown
 * fences or prose around the payload. extractJson() digs the outermost JSON
 * object out of arbitrary text; the per-stage validators then enforce the
 * contract and normalise loose values.
 */
import { BugDraft, Diagnosis, FixApproach, Patch } from '../types';
import { parseEdits } from '../patch/searchReplace';

/** Pull the first balanced top-level JSON object out of arbitrary CLI output. */
export function extractJson(text: string): unknown | null {
  const cleaned = text.replace(/```(?:json)?/gi, '');
  const start = cleaned.indexOf('{');
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (escape) { escape = false; continue; }
    if (ch === '\\' && inString) { escape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(cleaned.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T => {
  const v = String(value ?? '').toUpperCase();
  return (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
};

const KINDS = ['SELECTOR', 'TIMEOUT', 'ASSERTION', 'NETWORK', 'DATA', 'CRASH', 'SETUP', 'OTHER'] as const;
const CULPRITS = ['TEST_SCRIPT', 'APPLICATION', 'FLAKINESS', 'ENVIRONMENT', 'UNCLEAR'] as const;
const CONFIDENCES = ['HIGH', 'MEDIUM', 'LOW'] as const;

export function parseDiagnosis(text: string): Diagnosis | null {
  const j = extractJson(text) as any;
  if (!j || typeof j.headline !== 'string' || typeof j.plainEnglish !== 'string') return null;

  const culprit = pick(j.culprit, CULPRITS, 'UNCLEAR');
  const defaultNext = culprit === 'APPLICATION' ? 'bug' : culprit === 'FLAKINESS' ? 'rerun' : 'fix';
  const next = String(j.suggestedNext ?? '').toLowerCase();

  return {
    kind: pick(j.kind, KINDS, 'OTHER'),
    culprit,
    confidence: pick(j.confidence, CONFIDENCES, 'MEDIUM'),
    headline: j.headline,
    plainEnglish: j.plainEnglish,
    reasoning: String(j.reasoning ?? ''),
    evidenceQuote: String(j.evidenceQuote ?? ''),
    suggestedNext: next === 'fix' || next === 'bug' || next === 'rerun' ? (next as any) : defaultNext
  };
}

export function parseApproaches(text: string): FixApproach[] {
  const j = extractJson(text) as any;
  if (!j || !Array.isArray(j.approaches)) return [];
  return j.approaches
    .filter((a: any) => a && typeof a.title === 'string' && typeof a.details === 'string')
    .slice(0, 4)
    .map((a: any, i: number) => ({
      id: typeof a.id === 'string' && a.id ? a.id : `a${i + 1}`,
      title: a.title,
      details: a.details,
      targetFile: String(a.targetFile ?? '').replace(/\\/g, '/'),
      confidence: pick(a.confidence, CONFIDENCES, 'MEDIUM'),
      tradeoff: String(a.tradeoff ?? '')
    }));
}

export function parsePatch(text: string, defaultFile: string): Patch | null {
  const edits = parseEdits(text, defaultFile);
  if (!edits.length) return null;
  const what = text.match(/WHAT:\s*(.+)/);
  return {
    explanation: what ? what[1].trim() : 'Apply the proposed edit(s).',
    edits
  };
}

const SEVERITIES = ['Blocker', 'Critical', 'Major', 'Minor', 'Trivial'] as const;

export function parseBugDraft(text: string): BugDraft | null {
  const j = extractJson(text) as any;
  if (!j || typeof j.summary !== 'string' || !j.summary.trim()) return null;

  const sev = SEVERITIES.find(s => s.toLowerCase() === String(j.severity ?? '').toLowerCase());
  return {
    summary: j.summary.trim().slice(0, 254),
    overview: String(j.overview ?? ''),
    steps: String(j.steps ?? ''),
    expected: String(j.expected ?? ''),
    actual: String(j.actual ?? ''),
    severity: sev ?? 'Major',
    labels: Array.isArray(j.labels)
      ? j.labels.map((l: unknown) => String(l).toLowerCase().trim().replace(/\s+/g, '-')).filter(Boolean).slice(0, 5)
      : ['automated-test']
  };
}
