/**
 * AI Assisted Playwright Test Debugger — activation and command wiring.
 */
import * as vscode from 'vscode';
import { DebuggerViewProvider, Stage } from './ui/doctorViewProvider';
import { forgetJiraToken } from './ui/jiraSetup';

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('AI Assisted Playwright Test Debugger');
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

  const doctor = new DebuggerViewProvider(context, workspaceRoot, output);

  context.subscriptions.push(
    output,
    vscode.window.registerWebviewViewProvider(DebuggerViewProvider.viewId, doctor, {
      webviewOptions: { retainContextWhenHidden: true }
    })
  );

  // Status bar: one-click entry, always visible in Playwright workspaces.
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 40);
  status.text = '$(bug) AI Test Debugger';
  status.tooltip = 'AI Assisted Playwright Test Debugger — diagnose failed tests';
  status.command = 'aiTestDebugger.open';
  status.show();
  context.subscriptions.push(status);

  // Watch the JSON report; a fresh write means a test run just finished.
  if (workspaceRoot) {
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.workspace.workspaceFolders![0], '**/test-results/results.json')
    );
    let debounce: NodeJS.Timeout | undefined;
    const onReport = () => {
      clearTimeout(debounce);
      debounce = setTimeout(() => {
        const auto = vscode.workspace.getConfiguration('aiTestDebugger').get<boolean>('autoOpenOnFailure') ?? false;
        doctor.rescan(true);
        if (auto && doctor.book.active()) void doctor.focusAnd('diagnose');
      }, 400);
    };
    watcher.onDidCreate(onReport, undefined, context.subscriptions);
    watcher.onDidChange(onReport, undefined, context.subscriptions);
    context.subscriptions.push(watcher);

    // Pick up failures from a run that happened before activation.
    doctor.rescan(false);
  }

  const stageCommand = (id: string, stage: Stage) =>
    vscode.commands.registerCommand(id, async (testItem?: vscode.TestItem) => {
      if (testItem?.id && doctor.book.get(testItem.id)) doctor.book.setActive(testItem.id);
      await doctor.focusAnd(stage);
    });

  context.subscriptions.push(
    stageCommand('aiTestDebugger.diagnose', 'diagnose'),
    stageCommand('aiTestDebugger.plan', 'plan'),
    stageCommand('aiTestDebugger.fix', 'fix'),
    stageCommand('aiTestDebugger.reportBug', 'bug'),

    vscode.commands.registerCommand('aiTestDebugger.open', async () => {
      await vscode.commands.executeCommand('aiTestDebugger.panel.focus');
      doctor.rescan(false);
    }),

    vscode.commands.registerCommand('aiTestDebugger.rescan', () => doctor.rescan(false)),

    vscode.commands.registerCommand('aiTestDebugger.checkSetup', () => doctor.checkSetup()),

    vscode.commands.registerCommand('aiTestDebugger.configureJira', async () => {
      // Re-entry point that also lets the user replace a bad token.
      const { ensureJiraConnection } = await import('./ui/jiraSetup');
      const conn = await ensureJiraConnection(context, true);
      if (!conn) return;
      const { verifyConnection } = await import('./jira/client');
      try {
        const who = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'Testing Jira connection…' },
          () => verifyConnection(conn)
        );
        vscode.window.showInformationMessage(`✅ Jira connected as ${who} (project ${conn.projectKey}).`);
      } catch (err) {
        const again = await vscode.window.showErrorMessage(
          err instanceof Error ? err.message : String(err),
          'Replace token & retry'
        );
        if (again) {
          await forgetJiraToken(context);
          void vscode.commands.executeCommand('aiTestDebugger.configureJira');
        }
      }
    })
  );

  output.appendLine('AI Assisted Playwright Test Debugger activated.');
}

export function deactivate(): void { /* nothing to clean up */ }
