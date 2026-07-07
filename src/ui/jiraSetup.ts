/**
 * Guided, human-in-the-loop Jira configuration.
 * Settings hold the non-secret fields; the API token lives in Secret Storage.
 */
import * as vscode from 'vscode';
import { JiraConnection } from '../jira/client';

const TOKEN_KEY = 'aiTestDebugger.jira.apiToken';

export async function ensureJiraConnection(
  context: vscode.ExtensionContext,
  force = false
): Promise<JiraConnection | null> {
  const cfg = vscode.workspace.getConfiguration('aiTestDebugger');

  let baseUrl = (cfg.get<string>('jira.baseUrl') ?? '').trim().replace(/\/+$/, '');
  let email = (cfg.get<string>('jira.email') ?? '').trim();
  let projectKey = (cfg.get<string>('jira.projectKey') ?? '').trim();
  const issueType = (cfg.get<string>('jira.issueType') ?? 'Bug').trim() || 'Bug';
  const mapSeverityToPriority = cfg.get<boolean>('jira.mapSeverityToPriority') ?? true;

  if (force || !baseUrl) {
    const v = await vscode.window.showInputBox({
      title: 'Jira Setup (1/4) — Site URL',
      prompt: 'e.g. https://yourcompany.atlassian.net',
      value: baseUrl,
      ignoreFocusOut: true,
      validateInput: s => (/^https?:\/\/.+/i.test(s.trim()) ? null : 'Enter a full URL starting with https://')
    });
    if (!v) return null;
    baseUrl = v.trim().replace(/\/+$/, '');
    await cfg.update('jira.baseUrl', baseUrl, vscode.ConfigurationTarget.Global);
  }

  if (force || !email) {
    const v = await vscode.window.showInputBox({
      title: 'Jira Setup (2/4) — Account Email',
      prompt: 'The email of your Atlassian account',
      value: email,
      ignoreFocusOut: true,
      validateInput: s => (s.includes('@') ? null : 'Enter a valid email address')
    });
    if (!v) return null;
    email = v.trim();
    await cfg.update('jira.email', email, vscode.ConfigurationTarget.Global);
  }

  let apiToken = await context.secrets.get(TOKEN_KEY);
  if (force || !apiToken) {
    const v = await vscode.window.showInputBox({
      title: 'Jira Setup (3/4) — API Token',
      prompt: 'Create at https://id.atlassian.com/manage-profile/security/api-tokens — stored encrypted in VS Code Secret Storage',
      password: true,
      ignoreFocusOut: true
    });
    if (!v) return null;
    apiToken = v.trim();
    await context.secrets.store(TOKEN_KEY, apiToken);
  }

  if (force || !projectKey) {
    const v = await vscode.window.showInputBox({
      title: 'Jira Setup (4/4) — Project Key',
      prompt: 'Where bugs are raised, e.g. QA',
      value: projectKey,
      ignoreFocusOut: true,
      validateInput: s => (/^[A-Za-z][A-Za-z0-9_]*$/.test(s.trim()) ? null : 'Project keys look like "QA" or "APP1"')
    });
    if (!v) return null;
    projectKey = v.trim().toUpperCase();
    await cfg.update('jira.projectKey', projectKey, vscode.ConfigurationTarget.Global);
  }

  return { baseUrl, email, apiToken, projectKey, issueType, mapSeverityToPriority };
}

export async function forgetJiraToken(context: vscode.ExtensionContext): Promise<void> {
  await context.secrets.delete(TOKEN_KEY);
}
