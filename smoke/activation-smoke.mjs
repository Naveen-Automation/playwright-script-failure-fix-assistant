#!/usr/bin/env node
// Activation smoke test — the closest thing to a live run without a GUI:
//
//   1. Builds a real fixture Playwright workspace (spec file + failed
//      results.json + error-context attachment) in a temp folder.
//   2. Loads dist/extension.js with a stubbed `vscode` module and activates.
//   3. Drives the sidebar exactly like the webview would: ready → diagnose →
//      plan → fix, with the FAKE Copilot CLI answering each consultation.
//   4. Raises the bug against a local mock Jira server, end to end.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.join(here, '..');

let failures = 0;
const check = (name, cond, detail) => {
  if (cond) console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  else { console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ' — ' + detail : ''}`); failures++; }
};

// ── 1. fixture workspace ────────────────────────────────────────────────────
const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-ws-'));
const testsDir = path.join(ws, 'tests');
const trDir = path.join(ws, 'test-results');
fs.mkdirSync(testsDir, { recursive: true });
fs.mkdirSync(trDir, { recursive: true });

fs.writeFileSync(path.join(ws, 'playwright.config.ts'),
  `import { defineConfig } from '@playwright/test';
export default defineConfig({
  reporter: [['list'], ['json', { outputFile: 'test-results/results.json' }]]
});
`);

const specPath = path.join(testsDir, 'example.spec.ts');
fs.writeFileSync(specPath,
  `import { test, expect } from '@playwright/test';

test('checkout total is correct', async ({ page }) => {
  await page.goto('https://shop.example/cart');
  await expect(page.locator('#total')).toHaveText('100');
});
`);

const ctxPath = path.join(trDir, 'error-context.md');
fs.writeFileSync(ctxPath, '# Page snapshot\n- text "#total": 90\n');

const specForward = specPath.replace(/\\/g, '/');
fs.writeFileSync(path.join(trDir, 'results.json'), JSON.stringify({
  config: { rootDir: ws.replace(/\\/g, '/') },
  suites: [{
    title: 'tests/example.spec.ts',
    file: 'tests/example.spec.ts',
    specs: [{
      title: 'checkout total is correct',
      ok: false,
      file: 'tests/example.spec.ts',
      tests: [{
        projectName: 'chromium',
        results: [{
          status: 'failed',
          duration: 1200,
          error: {
            message: 'Error: expect(locator).toHaveText\n\nExpected: 100\nReceived: 90',
            stack: `Error: expect(locator).toHaveText\n    at ${specForward}:5:37`
          },
          attachments: [{ name: 'error-context', contentType: 'text/markdown', path: ctxPath }]
        }]
      }]
    }]
  }]
}, null, 2));

// ── fake Copilot CLI wrapper ────────────────────────────────────────────────
const fakeScript = path.join(projectRoot, 'test', 'fake-copilot.mjs');
let fakeCmd;
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-copilot-'));
  if (process.platform === 'win32') {
    fakeCmd = path.join(dir, 'fake-copilot.cmd');
    fs.writeFileSync(fakeCmd, `@echo off\r\nnode "${fakeScript}" %*\r\n`);
  } else {
    fakeCmd = path.join(dir, 'fake-copilot');
    fs.writeFileSync(fakeCmd, `#!/bin/sh\nexec node "${fakeScript}" "$@"\n`);
    fs.chmodSync(fakeCmd, 0o755);
  }
}

// ── mock Jira ───────────────────────────────────────────────────────────────
const jira = { issues: [], attachments: 0 };
const jiraServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    if (req.url === '/rest/api/2/myself') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ displayName: 'Doctor Bot' }));
    } else if (req.url === '/rest/api/2/issue' && req.method === 'POST') {
      jira.issues.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ key: 'QA-101' }));
    } else if (/attachments$/.test(req.url)) {
      jira.attachments++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('[]');
    } else { res.writeHead(404); res.end(); }
  });
});
await new Promise(r => jiraServer.listen(0, '127.0.0.1', r));
const jiraUrl = `http://127.0.0.1:${jiraServer.address().port}`;

// ── 2. vscode stub ──────────────────────────────────────────────────────────
const settings = {
  'copilot.command': fakeCmd,
  'copilot.model': '',
  'copilot.timeoutSeconds': 30,
  'copilot.extraArgs': [],
  'evidence.contextLines': 40,
  'autoOpenOnFailure': false,
  'jira.baseUrl': jiraUrl,
  'jira.email': 'doc@example.com',
  'jira.projectKey': 'QA',
  'jira.issueType': 'Bug',
  'jira.mapSeverityToPriority': true
};

const registeredCommands = new Map();
const infoMessages = [];
const warnMessages = [];
const diffCalls = [];
const appliedEdits = [];

class Uri {
  constructor(fsPath) { this.fsPath = fsPath; this.scheme = 'file'; }
  static file(p) { return new Uri(p); }
  static parse(s) { const u = new Uri(s); u.external = s; return u; }
  static joinPath(base, ...parts) { return new Uri(path.join(base.fsPath, ...parts)); }
  toString() { return this.external ?? 'file://' + this.fsPath; }
}

class WorkspaceEdit {
  constructor() { this.ops = []; }
  replace(uri, range, content) { this.ops.push({ uri, content }); }
}

const vscodeStub = {
  Uri,
  WorkspaceEdit,
  Range: class { constructor(...a) { this.a = a; } },
  RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
  ConfigurationTarget: { Global: 1 },
  ProgressLocation: { Notification: 15 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  window: {
    createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
    createStatusBarItem: () => ({ show() {}, dispose() {}, text: '', tooltip: '', command: '' }),
    registerWebviewViewProvider: (id, provider) => { vscodeStub.__provider = provider; return { dispose() {} }; },
    showInformationMessage: async (msg) => { infoMessages.push(msg); return undefined; },
    showWarningMessage: async (msg, ...rest) => {
      warnMessages.push(msg);
      // modal Jira confirmation → approve; failure toast → ignore
      const options = rest.filter(r => typeof r === 'string');
      return options.includes('Raise Bug') ? 'Raise Bug' : undefined;
    },
    showErrorMessage: async () => undefined,
    showInputBox: async () => undefined,
    showTextDocument: async () => undefined,
    withProgress: async (_o, fn) => fn()
  },
  workspace: {
    workspaceFolders: [{ uri: Uri.file(ws), name: 'fixture', index: 0 }],
    getConfiguration: () => ({
      get: (key, dflt) => (key in settings ? settings[key] : dflt),
      update: async () => {}
    }),
    createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {}, dispose() {} }),
    openTextDocument: async (uri) => {
      const text = fs.readFileSync(uri.fsPath, 'utf-8');
      return { getText: () => text, positionAt: () => ({}) };
    },
    applyEdit: async (edit) => {
      for (const op of edit.ops) {
        appliedEdits.push(op.uri.fsPath);
        fs.writeFileSync(op.uri.fsPath, op.content, 'utf-8');
      }
      return true;
    },
    saveAll: async () => true
  },
  commands: {
    registerCommand: (id, fn) => { registeredCommands.set(id, fn); return { dispose() {} }; },
    executeCommand: async (id, ...args) => {
      if (id === 'vscode.diff') { diffCalls.push(args); return; }
      const fn = registeredCommands.get(id);
      return fn ? fn(...args) : undefined;
    }
  },
  env: { openExternal: async () => true, clipboard: { writeText: async () => {} } }
};

const Module = require('module');
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.call(this, request, ...rest);
};

// ── 3. activate and drive ───────────────────────────────────────────────────
console.log('\n  \x1b[1mActivation smoke test (fixture workspace + fake CLI + mock Jira)\x1b[0m');

const ext = require(path.join(projectRoot, 'dist', 'extension.js'));
const context = {
  subscriptions: [],
  extensionUri: Uri.file(projectRoot),
  secrets: { get: async () => 'secret-token', store: async () => {}, delete: async () => {} }
};

try {
  ext.activate(context);
  check('activate() succeeds', true);
} catch (err) {
  check('activate() succeeds', false, err.stack);
  process.exit(1);
}

for (const cmd of ['testDoctor.diagnose', 'testDoctor.plan', 'testDoctor.fix', 'testDoctor.reportBug', 'testDoctor.open', 'testDoctor.rescan', 'testDoctor.configureJira', 'testDoctor.checkSetup']) {
  check(`command registered: ${cmd}`, registeredCommands.has(cmd));
}

const provider = vscodeStub.__provider;
check('webview view provider registered', !!provider);

// resolve the webview like VS Code would
const states = [];
let webviewHandler = null;
const fakeView = {
  visible: true,
  onDidChangeVisibility() {},
  webview: {
    options: null,
    html: '',
    cspSource: 'vscode-webview:',
    asWebviewUri: u => u,
    postMessage: m => { if (m.type === 'state') states.push(m); return Promise.resolve(true); },
    onDidReceiveMessage: h => { webviewHandler = h; return { dispose() {} }; }
  }
};
provider.resolveWebviewView(fakeView);
check('webview html references media assets with nonce', fakeView.webview.html.includes('main.js') && fakeView.webview.html.includes('nonce-'));
check('webview message handler wired', typeof webviewHandler === 'function');

const send = async m => { await webviewHandler(m); };
const state = () => states.at(-1);

// ready → the fixture failure must have been scanned at activation
await send({ cmd: 'ready' });
check('fixture failure discovered at activation', state()?.caseFile?.failure?.title === 'checkout total is correct');
check('attachment picked up from report', state()?.caseFile?.failure?.attachments?.[0]?.name === 'error-context.md');

// stage 1: diagnose via fake CLI (file prompt mode, real spawn)
process.env.FAKE_COPILOT = 'diagnose';
await send({ cmd: 'diagnose' });
const d = state()?.caseFile?.diagnosis;
check('diagnosis returned and parsed', !!d, JSON.stringify(state()?.error));
check('verdict: genuine APPLICATION bug (from evidence)', d?.culprit === 'APPLICATION');
check('evidence bundle included page snapshot', !!state()?.caseFile?.evidence?.errorContext);

// stage 2: plan
process.env.FAKE_COPILOT = 'plan';
await send({ cmd: 'plan' });
const approaches = state()?.caseFile?.approaches;
check('approaches returned and first pre-chosen', approaches?.length === 2 && state()?.caseFile?.chosenApproachId === 'a1');

// stage 3: generate fix — fake returns an edit for a line that is NOT in the spec,
// so the doctor must refuse it loudly (safety check)…
process.env.FAKE_COPILOT = 'fix';
await send({ cmd: 'fix' });
check('unapplicable edit is refused, files untouched', /not found|Cannot apply/i.test(state()?.error ?? '') && appliedEdits.length === 0);

// …now make the spec contain the line the fake fixes, and run the full path
fs.writeFileSync(specPath, fs.readFileSync(specPath, 'utf-8').replace(
  "await page.goto('https://shop.example/cart');",
  "await page.getByRole('link', { name: 'Get startedd' }).click();"
));
await send({ cmd: 'fix' });
check('patch generated with pending preview', state()?.caseFile?.patch?.edits?.length === 1 && state()?.hasPendingPatch === true, JSON.stringify(state()?.error));
check('diff preview opened', diffCalls.length >= 1);

await send({ cmd: 'apply' });
check('apply writes the file only after the click', appliedEdits.includes(specPath));
check('the typo fix actually landed in the file', fs.readFileSync(specPath, 'utf-8').includes("name: 'Get started'"));
check('re-run attempted after apply (npx in empty fixture → recorded)', !!state()?.caseFile?.lastRun);

// stage 4: draft + raise against mock Jira
process.env.FAKE_COPILOT = 'bug';
await send({ cmd: 'draftBug' });
const draft = state()?.caseFile?.bugDraft;
check('bug draft returned and parsed', draft?.summary?.includes('Checkout total'), JSON.stringify(state()?.error));

await send({ cmd: 'raiseBug', draft, attachments: ['error-context.md'] });
const raised = state()?.caseFile?.raisedBug;
check('human confirmation was requested before creating', warnMessages.some(m => /Create a Bug in project QA/.test(m)));
check('bug raised with key from Jira', raised?.key === 'QA-101', JSON.stringify(state()?.error));
check('browse url points at the Jira site', raised?.url === `${jiraUrl}/browse/QA-101`);
check('issue payload carried evidence sections', /Steps to Reproduce/.test(jira.issues[0]?.fields?.description ?? ''));
check('attachment uploaded to the issue', jira.attachments === 1);

// ── teardown ────────────────────────────────────────────────────────────────
jiraServer.close();
try { fs.rmSync(ws, { recursive: true, force: true }); } catch { /* best effort */ }

console.log('');
if (failures) { console.log(`\x1b[31m${failures} activation check(s) failed\x1b[0m\n`); process.exit(1); }
console.log('\x1b[32mAll activation checks passed\x1b[0m\n');
