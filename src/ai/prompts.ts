/**
 * Prompt construction for each stage. Pure module.
 *
 * Every prompt states an explicit output contract; the CLI's reply is
 * validated by src/ai/parse.ts and rejected (with a retry option in the UI)
 * if it doesn't conform.
 */
import { CaseFile, Failure, Evidence } from '../types';

const cap = (s: string, n: number): string => (s.length > n ? s.slice(0, n) + '\n…[truncated]' : s);

function failureBlock(f: Failure, ev?: Evidence): string {
  const parts = [
    `FAILED TEST: "${f.title}"`,
    `FILE: ${f.fileRelative} (failing around line ${f.line})`,
    f.project ? `BROWSER PROJECT: ${f.project}` : '',
    '',
    'ERROR MESSAGE:',
    '```',
    cap(f.errorMessage, 2500),
    '```',
    '',
    'STACK TRACE:',
    '```',
    cap(f.errorStack, 2500),
    '```'
  ];
  if (ev?.sourceSnippet) {
    parts.push('', 'TEST SOURCE (numbered lines around the failure):', '```', cap(ev.sourceSnippet, 4000), '```');
  }
  if (ev?.errorContext) {
    parts.push('', 'PAGE SNAPSHOT AT FAILURE (from Playwright error context):', '```', cap(ev.errorContext, 3000), '```');
  }
  for (const rf of ev?.relatedFiles ?? []) {
    parts.push('', `RELATED FILE ${rf.relativePath}:`, '```', cap(rf.snippet, 2000), '```');
  }
  return parts.filter(p => p !== '').join('\n');
}

export function diagnosePrompt(c: CaseFile): string {
  return `You are a senior test automation engineer. Analyse this Playwright test failure and identify the root cause.

${failureBlock(c.failure, c.evidence)}

Decide WHO IS AT FAULT:
- TEST_SCRIPT: the test itself is wrong (stale selector, missing wait, wrong assertion, test bug). The application behaves correctly.
- APPLICATION: the application genuinely misbehaves (wrong data, broken feature, server error) and the test correctly caught it.
- FLAKINESS: intermittent — would likely pass on retry (race, animation, network blip).
- ENVIRONMENT: config/infrastructure problem (env var, unreachable URL, CI setup).
- UNCLEAR: evidence is insufficient.

Reply with ONLY this JSON object (no markdown fences, no commentary):
{
  "kind": "SELECTOR|TIMEOUT|ASSERTION|NETWORK|DATA|CRASH|SETUP|OTHER",
  "culprit": "TEST_SCRIPT|APPLICATION|FLAKINESS|ENVIRONMENT|UNCLEAR",
  "confidence": "HIGH|MEDIUM|LOW",
  "headline": "one-sentence technical root cause",
  "plainEnglish": "2-3 sentences a non-technical person understands, no jargon",
  "reasoning": "one sentence: why this culprit rather than the alternatives",
  "evidenceQuote": "the exact error/source line(s) that prove it",
  "suggestedNext": "fix|bug|rerun"
}
Use suggestedNext=fix for TEST_SCRIPT/ENVIRONMENT, bug for APPLICATION, rerun for FLAKINESS. Do not run any tools or commands; answer from the evidence above only.`;
}

export function planPrompt(c: CaseFile): string {
  return `You are a senior test automation engineer planning how to fix a Playwright test failure.

${failureBlock(c.failure, c.evidence)}

ROOT CAUSE DIAGNOSIS:
${c.diagnosis ? JSON.stringify(c.diagnosis, null, 2) : '(not available)'}

Propose 2 or 3 alternative approaches, best first.

Reply with ONLY this JSON object (no markdown fences, no commentary):
{
  "approaches": [
    {
      "id": "a1",
      "title": "max 8 words",
      "details": "what to change and why it resolves the root cause",
      "targetFile": "workspace-relative path of the file to edit",
      "confidence": "HIGH|MEDIUM|LOW",
      "tradeoff": "the main risk or downside of this approach"
    }
  ]
}
Do not run any tools or commands; answer from the evidence above only.`;
}

export function fixPrompt(c: CaseFile): string {
  const approach = c.approaches?.find(a => a.id === c.chosenApproachId);
  return `You are a senior test automation engineer implementing an approved fix for a Playwright test failure.

${failureBlock(c.failure, c.evidence)}

ROOT CAUSE:
${c.diagnosis?.headline ?? '(unknown)'}

APPROVED APPROACH:
${approach ? `${approach.title} — ${approach.details} (target: ${approach.targetFile})` : '(none selected)'}

Produce the minimal edit(s). Reply in EXACTLY this format:

WHAT: <one sentence describing the change>

<<<<<<< SEARCH ${approach?.targetFile ?? c.failure.fileRelative}
<copy the exact existing lines to replace — verbatim, including indentation>
=======
<the new lines>
>>>>>>> REPLACE

Rules:
- The SEARCH text must be copied verbatim from the source shown above (without the line-number prefixes).
- Keep SEARCH small but unique: 2-6 lines.
- Multiple blocks are allowed for multiple spots; put the file path after SEARCH on each.
- Minimal change only — no refactoring, no new comments.
- Do not run any tools or commands.`;
}

export function bugReportPrompt(c: CaseFile): string {
  return `You are a QA engineer writing a Jira bug report for a defect caught by an automated Playwright test. Write for a developer who has never seen the test. Only claim what the evidence supports.

${failureBlock(c.failure, c.evidence)}

ROOT CAUSE DIAGNOSIS:
${c.diagnosis ? JSON.stringify(c.diagnosis, null, 2) : '(not available)'}

Reply with ONLY this JSON object (no markdown fences, no commentary):
{
  "summary": "concise bug title, max 100 chars, present tense",
  "overview": "2-3 sentence description of the defect and how it was detected",
  "steps": "numbered manual reproduction steps derived from what the test does, one per line: 1. ...",
  "expected": "what should happen",
  "actual": "what actually happens, quoting exact error text where useful",
  "severity": "Blocker|Critical|Major|Minor|Trivial",
  "labels": ["automated-test", "one-or-two-more-lowercase-labels"]
}
Do not run any tools or commands; answer from the evidence above only.`;
}
