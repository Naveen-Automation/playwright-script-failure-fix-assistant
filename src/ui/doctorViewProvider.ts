/**
 * The AI Test Debugger sidebar: a four-stage wizard over the active case.
 *
 *   1. Diagnose  — root cause + culprit verdict (script vs app bug)
 *   2. Plan      — ranked fix approaches, user picks one
 *   3. Fix       — search/replace patch, previewed, applied only on click, auto re-run
 *   4. Bug       — AI-drafted Jira report in an editable form, raised only on click + confirm
 *
 * The webview is a dumb renderer: this provider owns all state and posts full
 * snapshots; the webview posts user intents back.
 */
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CaseBook } from '../state/caseBook';
import { BugDraft, CaseFile } from '../types';
import { scanWorkspace } from '../scanner';
import { buildEvidence } from '../evidence/evidenceBuilder';
import { askCopilot, checkCopilot, CopilotCliConfig } from '../ai/copilotCli';
import { diagnosePrompt, planPrompt, fixPrompt, bugReportPrompt } from '../ai/prompts';
import { parseDiagnosis, parseApproaches, parsePatch, parseBugDraft } from '../ai/parse';
import { applyEditsToContent, editsByFile } from '../patch/searchReplace';
import { findProjectDir, rerunSingleTest } from '../run/playwrightRunner';
import { attachEvidence, raiseBug, verifyConnection } from '../jira/client';
import { ensureJiraConnection } from './jiraSetup';

export type Stage = 'diagnose' | 'plan' | 'fix' | 'bug';

interface Busy {
  label: string;
  log: string[];
}

export class DebuggerViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewId = 'aiTestDebugger.panel';

  readonly book = new CaseBook();
  private view: vscode.WebviewView | null = null;
  private stage: Stage = 'diagnose';
  private busy: Busy | null = null;
  private error: string | null = null;
  private setupNote: string | null = null;
  /** Proposed file contents awaiting user approval: abs path -> new content. */
  private pendingPatch = new Map<string, string>();
  /** mtime of the report last surfaced via a notification — avoids re-notifying for the same run. */
  private lastNotifiedReportMTimeMs: number | null = null;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly workspaceRoot: string | undefined,
    private readonly output: vscode.OutputChannel
  ) {}

  // ── WebviewViewProvider ────────────────────────────────────────────────

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')]
    };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage(m => this.onMessage(m), undefined, this.context.subscriptions);
    view.onDidChangeVisibility(() => {
      if (view.visible) this.postState();
    });
  }

  private html(webview: vscode.Webview): string {
    const nonce = Array.from({ length: 24 }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(Math.random() * 36)]).join('');
    const js = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'main.js'));
    const css = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'style.css'));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${css}">
<title>AI Assisted Playwright Test Debugger</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }

  // ── Public API for commands ────────────────────────────────────────────

  async focusAnd(stage: Stage): Promise<void> {
    await vscode.commands.executeCommand('aiTestDebugger.panel.focus');
    if (!this.book.active()) this.rescan(false);
    this.stage = stage;
    this.error = null;
    this.postState();

    const c = this.book.active();
    if (!c) return;
    // Kick off the stage's AI step when its result is missing — the command
    // invocation is the human approval for that analysis.
    if (stage === 'diagnose' && !c.diagnosis) await this.runDiagnose();
    else if (stage === 'plan' && !c.approaches) await this.runPlan();
    else if (stage === 'bug' && !c.bugDraft && !c.raisedBug) await this.runDraftBug();
    // 'fix' never auto-runs: generating + applying edits are explicit clicks
  }

  rescan(notify: boolean): void {
    if (!this.workspaceRoot) {
      this.setupNote = 'Open a folder containing a Playwright project first.';
      this.postState();
      return;
    }
    const result = scanWorkspace(this.workspaceRoot);
    this.setupNote = result.problem ?? null;
    const fresh = this.book.ingest(result.failures);
    this.output.appendLine(
      `[scan] report=${result.reportPath ?? 'none'} failures=${result.failures.length} new=${fresh.length}`
    );
    this.postState();

    // Notify once per distinct test run (by report mtime), not just once per
    // session — otherwise re-running the same failing test after the first
    // notification never pops a second one.
    const isNewRun = result.reportMTimeMs !== undefined && result.reportMTimeMs !== this.lastNotifiedReportMTimeMs;
    if (notify && result.failures.length > 0 && (isNewRun || result.reportMTimeMs === undefined)) {
      if (result.reportMTimeMs !== undefined) this.lastNotifiedReportMTimeMs = result.reportMTimeMs;
      const targetId = fresh[0] ?? result.failures[0].id;
      const first = this.book.get(targetId)!;
      // Name every failure up to a small cap, one per line — a vague
      // "(+1 more)" suffix read like a mystery test when there were only two.
      const MAX_NAMED = 5;
      const named = result.failures.slice(0, MAX_NAMED);
      const remaining = result.failures.length - named.length;
      const message = result.failures.length === 1
        ? `❌ Test failed: "${first.failure.title}"`
        : `❌ ${result.failures.length} tests failed:\n` +
          named.map((f, i) => `${i + 1}. ${f.title}`).join('\n') +
          (remaining > 0 ? `\n…and ${remaining} more` : '');
      vscode.window
        .showErrorMessage(message, 'Analyse Failures')
        .then(choice => {
          if (choice) {
            this.book.setActive(first.failure.id);
            void this.focusAnd('diagnose');
          }
        });
    }
  }

  async checkSetup(): Promise<void> {
    const probe = await checkCopilot({ command: this.cliConfig().command, cwd: this.workspaceRoot ?? process.cwd() });
    const scan = this.workspaceRoot ? scanWorkspace(this.workspaceRoot) : null;
    const lines = [
      probe.ok ? `✅ Copilot CLI: ${probe.detail}` : `❌ Copilot CLI: ${probe.detail}`,
      scan?.reportPath ? `✅ Report: ${scan.reportPath} (${scan.failures.length} failure(s))` : `❌ Report: ${scan?.problem ?? 'no workspace'}`
    ];
    this.setupNote = probe.ok && scan?.reportPath ? null : lines.join('\n');
    this.postState();
    vscode.window.showInformationMessage(lines.join('  •  '));
  }

  // ── Webview message handling ───────────────────────────────────────────

  private async onMessage(m: any): Promise<void> {
    try {
      switch (m?.cmd) {
        case 'ready': this.postState(); break;
        case 'rescan': this.rescan(false); break;
        case 'checkSetup': await this.checkSetup(); break;
        case 'selectCase':
          this.book.setActive(String(m.id));
          this.stage = 'diagnose';
          this.error = null;
          this.pendingPatch.clear();
          this.postState();
          break;
        case 'stage':
          this.stage = m.stage;
          this.error = null;
          this.postState();
          break;
        case 'diagnose': await this.runDiagnose(); break;
        case 'plan': await this.runPlan(); break;
        case 'choose': {
          const c = this.book.active();
          if (c) { c.chosenApproachId = String(m.id); this.postState(); }
          break;
        }
        case 'fix': await this.runFix(); break;
        case 'preview': await this.openPreviewDiffs(); break;
        case 'apply': await this.applyPatchAndRerun(); break;
        case 'discard': {
          const c = this.book.active();
          if (c) { c.patch = undefined; c.patchApplied = undefined; }
          this.pendingPatch.clear();
          this.postState();
          break;
        }
        case 'rerun': await this.rerunActive(); break;
        case 'draftBug': await this.runDraftBug(); break;
        case 'raiseBug': await this.runRaiseBug(m.draft as BugDraft, (m.attachments as string[]) ?? []); break;
        case 'configureJira': {
          const conn = await ensureJiraConnection(this.context, true);
          if (conn) {
            try {
              const who = await verifyConnection(conn);
              vscode.window.showInformationMessage(`✅ Jira connected as ${who} (project ${conn.projectKey}).`);
            } catch (err) {
              vscode.window.showErrorMessage(String(err instanceof Error ? err.message : err));
            }
          }
          break;
        }
        case 'openFile': {
          const abs = this.resolveWorkspaceFile(String(m.file));
          if (abs) {
            const line = Math.max(0, Number(m.line ?? 1) - 1);
            await vscode.window.showTextDocument(vscode.Uri.file(abs), {
              preview: true,
              selection: new vscode.Range(line, 0, line, 0)
            });
          }
          break;
        }
        case 'openUrl':
          await vscode.env.openExternal(vscode.Uri.parse(String(m.url)));
          break;
      }
    } catch (err) {
      this.fail(err);
    }
  }

  // ── Stage 1: Diagnose ──────────────────────────────────────────────────

  private async runDiagnose(): Promise<void> {
    const c = this.requireCase();
    if (!c) return;
    this.ensureEvidence(c);

    const reply = await this.consult('Diagnosing root cause…', diagnosePrompt(c));
    if (reply === null) return;

    const diagnosis = parseDiagnosis(reply);
    if (!diagnosis) {
      this.fail('Could not understand the Copilot CLI reply as a diagnosis. Try again — replies vary.');
      return;
    }
    c.diagnosis = diagnosis;
    this.finishBusy();
  }

  // ── Stage 2: Plan ──────────────────────────────────────────────────────

  private async runPlan(): Promise<void> {
    const c = this.requireCase();
    if (!c) return;
    if (!c.diagnosis) {
      this.stage = 'diagnose';
      this.error = 'Run the diagnosis first — the plan builds on it.';
      this.postState();
      return;
    }
    this.ensureEvidence(c);

    const reply = await this.consult('Planning fix approaches…', planPrompt(c));
    if (reply === null) return;

    const approaches = parseApproaches(reply);
    if (!approaches.length) {
      this.fail('Could not extract fix approaches from the Copilot CLI reply. Try again.');
      return;
    }
    c.approaches = approaches;
    c.chosenApproachId = approaches[0].id;
    this.finishBusy();
  }

  // ── Stage 3: Fix ───────────────────────────────────────────────────────

  private async runFix(): Promise<void> {
    const c = this.requireCase();
    if (!c) return;
    if (!c.chosenApproachId) {
      this.stage = 'plan';
      this.error = 'Choose a fix approach first.';
      this.postState();
      return;
    }
    this.ensureEvidence(c);
    this.pendingPatch.clear();

    const reply = await this.consult('Writing the fix…', fixPrompt(c));
    if (reply === null) return;

    const patch = parsePatch(reply, c.failure.fileRelative);
    if (!patch) {
      this.fail('The Copilot CLI reply contained no usable SEARCH/REPLACE edit. Try again.');
      return;
    }

    // Compute proposed contents now, so problems surface before the user approves.
    for (const [file, edits] of editsByFile(patch)) {
      const abs = this.resolveWorkspaceFile(file);
      if (!abs) {
        this.fail(`The fix targets "${file}", which was not found in the workspace.`);
        return;
      }
      const current = fs.readFileSync(abs, 'utf-8');
      const applied = applyEditsToContent(current, edits);
      if (!applied.ok) {
        this.fail(`Cannot apply the edit to ${file}: ${applied.error}`);
        return;
      }
      this.pendingPatch.set(abs, applied.content);
    }

    c.patch = patch;
    c.patchApplied = false;
    this.finishBusy();
    await this.openPreviewDiffs();
  }

  private async openPreviewDiffs(): Promise<void> {
    for (const [abs, content] of this.pendingPatch) {
      const tmp = path.join(os.tmpdir(), `ai-test-debugger-proposed-${path.basename(abs)}`);
      fs.writeFileSync(tmp, content, 'utf-8');
      await vscode.commands.executeCommand(
        'vscode.diff',
        vscode.Uri.file(abs),
        vscode.Uri.file(tmp),
        `AI Test Debugger: ${path.basename(abs)} — current ↔ proposed`
      );
    }
  }

  private async applyPatchAndRerun(): Promise<void> {
    const c = this.requireCase();
    if (!c) return;
    if (!this.pendingPatch.size) {
      this.fail('Nothing to apply — generate the fix first.');
      return;
    }

    const edit = new vscode.WorkspaceEdit();
    for (const [abs, content] of this.pendingPatch) {
      const uri = vscode.Uri.file(abs);
      const doc = await vscode.workspace.openTextDocument(uri);
      edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), content);
    }
    const ok = await vscode.workspace.applyEdit(edit);
    if (!ok) {
      this.fail('VS Code refused the edit.');
      return;
    }
    await vscode.workspace.saveAll(false);
    this.pendingPatch.clear();
    c.patchApplied = true;
    await this.rerunActive();
  }

  private async rerunActive(): Promise<void> {
    const c = this.requireCase();
    if (!c || !this.workspaceRoot) return;

    this.startBusy('Re-running the test…');
    const result = await rerunSingleTest(c.failure, this.workspaceRoot, line => this.logBusy(line));
    c.lastRun = result;
    this.finishBusy();

    if (result.outcome === 'passed') {
      vscode.window.showInformationMessage(`✅ "${c.failure.title}" now passes.`);
    }
  }

  // ── Stage 4: Bug ───────────────────────────────────────────────────────

  private async runDraftBug(): Promise<void> {
    const c = this.requireCase();
    if (!c) return;
    this.ensureEvidence(c);

    const reply = await this.consult('Drafting the bug report…', bugReportPrompt(c));
    if (reply === null) return;

    const draft = parseBugDraft(reply);
    if (!draft) {
      this.fail('Could not extract a bug draft from the Copilot CLI reply. Try again.');
      return;
    }
    c.bugDraft = draft;
    this.finishBusy();
  }

  private async runRaiseBug(draft: BugDraft, attachmentNames: string[]): Promise<void> {
    const c = this.requireCase();
    if (!c) return;
    c.bugDraft = draft; // keep the user's edits whatever happens next

    const conn = await ensureJiraConnection(this.context);
    if (!conn) {
      this.error = 'Jira setup was cancelled — nothing was sent.';
      this.postState();
      return;
    }

    const confirmed = await vscode.window.showWarningMessage(
      `Create a ${conn.issueType} in project ${conn.projectKey} on ${conn.baseUrl}?\n\n"${draft.summary}"`,
      { modal: true },
      'Raise Bug'
    );
    if (confirmed !== 'Raise Bug') {
      this.error = 'Cancelled — nothing was sent to Jira.';
      this.postState();
      return;
    }

    this.startBusy('Raising the bug in Jira…');
    try {
      this.logBusy('Verifying credentials…');
      await verifyConnection(conn);

      this.logBusy('Creating issue…');
      const bug = await raiseBug(conn, draft, c);
      c.raisedBug = bug;

      const chosen = c.failure.attachments.filter(a => attachmentNames.includes(a.name));
      if (chosen.length) {
        this.logBusy(`Uploading ${chosen.length} attachment(s)…`);
        const up = await attachEvidence(conn, bug.key, chosen);
        if (up.failed.length) this.logBusy(`Some attachments failed: ${up.failed.join(', ')}`);
      }
      this.finishBusy();

      const open = await vscode.window.showInformationMessage(`🐞 ${bug.key} raised.`, 'Open in Browser');
      if (open) await vscode.env.openExternal(vscode.Uri.parse(bug.url));
    } catch (err) {
      this.fail(err);
    }
  }

  // ── Helpers ────────────────────────────────────────────────────────────

  private requireCase(): CaseFile | null {
    const c = this.book.active();
    if (!c) {
      this.error = 'No failed test loaded. Run your Playwright tests, then Rescan.';
      this.postState();
    }
    return c;
  }

  private ensureEvidence(c: CaseFile): void {
    if (!c.evidence && this.workspaceRoot) {
      const lines = vscode.workspace.getConfiguration('aiTestDebugger').get<number>('evidence.contextLines') ?? 40;
      c.evidence = buildEvidence(c.failure, this.workspaceRoot, lines);
    }
  }

  private cliConfig(): CopilotCliConfig {
    const cfg = vscode.workspace.getConfiguration('aiTestDebugger');
    return {
      command: cfg.get<string>('copilot.command') || 'copilot',
      model: cfg.get<string>('copilot.model') || undefined,
      timeoutMs: (cfg.get<number>('copilot.timeoutSeconds') ?? 180) * 1000,
      promptMode: 'file',
      extraArgs: cfg.get<string[]>('copilot.extraArgs') ?? [],
      cwd: this.workspaceRoot ?? process.cwd()
    };
  }

  /** Run one CLI consultation with busy UI; returns null if it failed (already reported). */
  private async consult(label: string, prompt: string): Promise<string | null> {
    this.startBusy(label);
    const result = await askCopilot(prompt, this.cliConfig(), line => this.logBusy(line));
    this.output.appendLine(`[copilot] ${label} → ok=${result.ok} in ${result.elapsedMs}ms`);
    if (!result.ok) {
      this.fail(result.error ?? 'Copilot CLI failed.');
      return null;
    }
    return result.output;
  }

  /** Resolve an AI-supplied relative path against likely roots. */
  private resolveWorkspaceFile(rel: string): string | null {
    if (path.isAbsolute(rel)) return fs.existsSync(rel) ? rel : null;
    const c = this.book.active();
    const bases = [
      this.workspaceRoot,
      c ? findProjectDir(c.failure.file, this.workspaceRoot ?? path.dirname(c.failure.file)) : null,
      c ? path.dirname(c.failure.file) : null
    ].filter((b): b is string => !!b);
    for (const base of bases) {
      const abs = path.resolve(base, rel);
      if (fs.existsSync(abs)) return abs;
    }
    // Special case: AI echoing the failing test's relative path
    if (c && rel.replace(/\\/g, '/').endsWith(path.basename(c.failure.file))) return c.failure.file;
    return null;
  }

  private startBusy(label: string): void {
    this.busy = { label, log: [] };
    this.error = null;
    this.postState();
  }

  private logBusy(line: string): void {
    if (!this.busy) return;
    this.busy.log.push(line);
    if (this.busy.log.length > 100) this.busy.log.shift();
    this.view?.webview.postMessage({ type: 'log', line });
  }

  private finishBusy(): void {
    this.busy = null;
    this.postState();
  }

  private fail(err: unknown): void {
    this.busy = null;
    this.error = err instanceof Error ? err.message : String(err);
    this.output.appendLine(`[error] ${this.error}`);
    this.postState();
  }

  private postState(): void {
    const c = this.book.active();
    this.view?.webview.postMessage({
      type: 'state',
      cases: this.book.list(),
      caseFile: c ?? null,
      stage: this.stage,
      busy: this.busy,
      error: this.error,
      setupNote: this.setupNote,
      hasPendingPatch: this.pendingPatch.size > 0
    });
  }
}
