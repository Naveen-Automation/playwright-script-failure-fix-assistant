/**
 * Minimal Jira REST v2 client (works on Jira Cloud and Data Center).
 * No vscode imports — credentials are passed in; testable against a mock server.
 */
import * as fs from 'fs';
import { Attachment, BugDraft, CaseFile, RaisedBug } from '../types';
import { buildIssuePayload, JiraTarget } from './payload';

export interface JiraConnection {
  baseUrl: string;   // no trailing slash
  email: string;
  apiToken: string;
  projectKey: string;
  issueType: string;
  mapSeverityToPriority: boolean;
}

const auth = (c: JiraConnection): string =>
  'Basic ' + Buffer.from(`${c.email}:${c.apiToken}`).toString('base64');

/** Verify credentials; returns the account's display name. */
export async function verifyConnection(c: JiraConnection): Promise<string> {
  const res = await fetch(`${c.baseUrl}/rest/api/2/myself`, {
    headers: { Authorization: auth(c), Accept: 'application/json' }
  });
  if (!res.ok) {
    throw new Error(`Jira authentication failed (HTTP ${res.status}). Check the base URL, email and API token.`);
  }
  const me = (await res.json()) as { displayName?: string };
  return me.displayName ?? c.email;
}

/** Create the bug. If Jira rejects the priority field, retry once without it. */
export async function raiseBug(c: JiraConnection, draft: BugDraft, caseFile: CaseFile): Promise<RaisedBug> {
  const target: JiraTarget = {
    projectKey: c.projectKey,
    issueType: c.issueType,
    includePriority: c.mapSeverityToPriority
  };

  let res = await post(c, buildIssuePayload(draft, caseFile, target));
  if (!res.ok && target.includePriority) {
    const body = await res.text();
    if (/priority/i.test(body)) {
      res = await post(c, buildIssuePayload(draft, caseFile, { ...target, includePriority: false }));
    } else {
      throw new Error(describeError(res.status, body));
    }
  }
  if (!res.ok) throw new Error(describeError(res.status, await res.text()));

  const created = (await res.json()) as { key: string };
  return { key: created.key, url: `${c.baseUrl}/browse/${created.key}` };
}

function post(c: JiraConnection, payload: unknown): Promise<Response> {
  return fetch(`${c.baseUrl}/rest/api/2/issue`, {
    method: 'POST',
    headers: {
      Authorization: auth(c),
      Accept: 'application/json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
}

function describeError(status: number, body: string): string {
  try {
    const j = JSON.parse(body);
    const msgs = [
      ...(j.errorMessages ?? []),
      ...Object.entries(j.errors ?? {}).map(([k, v]) => `${k}: ${v}`)
    ];
    if (msgs.length) return `Jira rejected the bug (HTTP ${status}): ${msgs.join('; ')}`;
  } catch { /* not JSON */ }
  return `Jira rejected the bug (HTTP ${status}): ${body.slice(0, 300)}`;
}

/** Upload evidence files. Per-file failures are reported, not thrown. */
export async function attachEvidence(
  c: JiraConnection,
  issueKey: string,
  files: Attachment[]
): Promise<{ uploaded: string[]; failed: string[] }> {
  const uploaded: string[] = [];
  const failed: string[] = [];

  for (const f of files) {
    try {
      if (!fs.existsSync(f.path)) { failed.push(`${f.name} (file missing)`); continue; }
      if (fs.statSync(f.path).size > 50 * 1024 * 1024) { failed.push(`${f.name} (over 50 MB)`); continue; }

      const form = new FormData();
      form.append('file', new Blob([fs.readFileSync(f.path)], { type: f.contentType }), f.name);

      const res = await fetch(`${c.baseUrl}/rest/api/2/issue/${issueKey}/attachments`, {
        method: 'POST',
        headers: { Authorization: auth(c), 'X-Atlassian-Token': 'no-check' },
        body: form
      });
      if (res.ok) uploaded.push(f.name);
      else failed.push(`${f.name} (HTTP ${res.status})`);
    } catch (err) {
      failed.push(`${f.name} (${err instanceof Error ? err.message : err})`);
    }
  }
  return { uploaded, failed };
}
