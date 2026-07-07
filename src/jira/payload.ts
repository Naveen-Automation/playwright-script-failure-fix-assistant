/**
 * Jira issue payload construction (REST API v2, wiki-markup description).
 * Pure module — unit-testable without vscode.
 */
import { BugDraft, CaseFile } from '../types';

export interface JiraTarget {
  projectKey: string;
  issueType: string;
  includePriority: boolean;
}

export interface IssuePayload {
  fields: {
    project: { key: string };
    issuetype: { name: string };
    summary: string;
    description: string;
    labels: string[];
    priority?: { name: string };
  };
}

const PRIORITY: Record<BugDraft['severity'], string> = {
  Blocker: 'Highest',
  Critical: 'High',
  Major: 'Medium',
  Minor: 'Low',
  Trivial: 'Lowest'
};

export function severityToPriority(severity: BugDraft['severity']): string {
  return PRIORITY[severity] ?? 'Medium';
}

export function renderDescription(draft: BugDraft, c: CaseFile): string {
  const f = c.failure;
  const stack = f.errorStack.split('\n').slice(0, 25).join('\n');

  const sections: Array<string | null> = [
    draft.overview,
    `h3. Steps to Reproduce\n${draft.steps}`,
    `h3. Expected\n${draft.expected}`,
    `h3. Actual\n${draft.actual}`,
    [
      'h3. Environment',
      f.project ? `*Browser project:* ${f.project}` : null,
      `*Test:* ${f.title}`,
      `*Test file:* ${f.fileRelative}:${f.line}`,
      `*Detected:* ${f.detectedAt}`
    ].filter(Boolean).join('\n'),
    `h3. Error\n{code}\n${f.errorMessage.slice(0, 2000)}\n{code}`,
    stack.trim() ? `h3. Stack Trace (truncated)\n{code}\n${stack}\n{code}` : null,
    c.diagnosis
      ? `h3. Automated Diagnosis\n*Culprit:* ${c.diagnosis.culprit} (${c.diagnosis.confidence} confidence)\n*Root cause:* ${c.diagnosis.headline}\n*Evidence:* {{${c.diagnosis.evidenceQuote.slice(0, 300)}}}`
      : null,
    '----\n_Raised by Playwright Test Doctor (VS Code) from an automated test failure._'
  ];

  return sections.filter((s): s is string => !!s).join('\n\n');
}

export function buildIssuePayload(draft: BugDraft, c: CaseFile, target: JiraTarget): IssuePayload {
  const payload: IssuePayload = {
    fields: {
      project: { key: target.projectKey },
      issuetype: { name: target.issueType || 'Bug' },
      summary: draft.summary.slice(0, 254),
      description: renderDescription(draft, c),
      labels: draft.labels.length ? draft.labels : ['automated-test']
    }
  };
  if (target.includePriority) {
    payload.fields.priority = { name: severityToPriority(draft.severity) };
  }
  return payload;
}
