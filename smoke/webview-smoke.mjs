#!/usr/bin/env node
// Webview smoke test: runs the real media/main.js inside a miniature DOM,
// drives the extension→webview message protocol, and clicks the buttons a
// user would click, asserting the intents posted back.

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, '..', 'media', 'main.js'), 'utf-8');

let failures = 0;
const check = (name, cond, detail) => {
  if (cond) console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  else { console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ' — ' + detail : ''}`); failures++; }
};

// ── miniature DOM ──
const allElements = [];
class El {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.dataset = {};
    this.value = '';
    this.checked = false;
    this.selected = false;
    this._text = '';
    allElements.push(this);
  }
  appendChild(c) { this.children.push(c); return c; }
  append(...cs) { for (const c of cs) if (c) this.appendChild(c); }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k]; }
  set className(v) { this.attrs.class = v; }
  get className() { return this.attrs.class ?? ''; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent ?? '').join(''); }
  get scrollHeight() { return 0; }
  set scrollTop(_v) { /* noop */ }
  fire(type, extra) {
    for (const f of this.listeners[type] ?? []) f({ target: this, stopPropagation() { /* noop */ }, ...extra });
  }
  click() { this.fire('click'); }
}
class TextNode {
  constructor(t) { this._text = String(t); }
  get textContent() { return this._text; }
}

const appRoot = new El('div');
appRoot.attrs.id = 'app';

const posted = [];
let onMessage = null;

const sandbox = {
  console,
  JSON, Object, Array, String, Number, Boolean, Math,
  acquireVsCodeApi: () => ({ postMessage: m => posted.push(m) }),
  document: {
    getElementById: id => (id === 'app' ? appRoot : allElements.find(e => e.attrs.id === id) ?? null),
    createElement: tag => new El(tag),
    createTextNode: t => new TextNode(t)
  },
  window: { addEventListener: (t, f) => { if (t === 'message') onMessage = f; } }
};
vm.createContext(sandbox);

console.log('\n  \x1b[1mWebview smoke test (media/main.js in mini-DOM)\x1b[0m');

try {
  vm.runInContext(source, sandbox);
  check('main.js executes', true);
} catch (err) {
  check('main.js executes', false, err.message);
  process.exit(1);
}

check('announces readiness', posted.some(m => m.cmd === 'ready'));
check('registers message listener', typeof onMessage === 'function');

const send = m => onMessage({ data: m });
const text = () => appRoot.textContent;
const findButton = label =>
  allElements.find(e => e.tagName === 'button' && e.textContent.includes(label) && inTree(e));
function inTree(el, root = appRoot) {
  if (el === root) return true;
  return root.children.some(c => c instanceof El && inTree(el, c));
}
const lastCmd = name => [...posted].reverse().find(m => m.cmd === name);

const failure = {
  id: 'tests/example.spec.ts::get started link',
  title: 'get started link',
  file: '/ws/tests/example.spec.ts',
  fileRelative: 'tests/example.spec.ts',
  line: 5,
  errorMessage: 'Timed out waiting for getByRole link',
  errorStack: 'at example.spec.ts:5:40',
  attachments: [{ name: 'error-context.md', path: '/x/e.md', contentType: 'text/markdown' }],
  detectedAt: '2026-07-02T00:00:00Z'
};
const baseState = {
  type: 'state', cases: [{ id: failure.id, title: failure.title }],
  caseFile: { failure }, stage: 'diagnose', busy: null, error: null, setupNote: null, hasPendingPatch: false
};

// empty state
send({ ...baseState, cases: [], caseFile: null });
check('empty state invites a rescan', text().includes('No failed test'));

// stage 1, pre-diagnosis
send(baseState);
check('failure card renders title and location', text().includes('get started link') && text().includes('tests/example.spec.ts:5'));
findButton('Identify Root Cause')?.click();
check('diagnose button posts intent', !!lastCmd('diagnose'));

// stage 1, diagnosed as APPLICATION
const diagnosis = {
  kind: 'ASSERTION', culprit: 'APPLICATION', confidence: 'HIGH',
  headline: 'API returns the wrong total', plainEnglish: 'The app shows a wrong price — a real product bug.',
  reasoning: 'Selector matched, value differs.', evidenceQuote: 'Received: 90', suggestedNext: 'bug'
};
send({ ...baseState, caseFile: { failure, diagnosis } });
check('verdict banner names a genuine app bug', text().includes('Genuine application bug'));
check('plain-English explanation shown', text().includes('real product bug'));
findButton('Raise Jira Bug →')?.click();
check('verdict CTA routes to the bug stage', lastCmd('stage')?.stage === 'bug');

// stage 2
const approaches = [
  { id: 'a1', title: 'Wait for totals API', details: 'poll the total', targetFile: 'tests/example.spec.ts', confidence: 'HIGH', tradeoff: 'slower' },
  { id: 'a2', title: 'Assert API payload', details: 'intercept', targetFile: 'tests/example.spec.ts', confidence: 'MEDIUM', tradeoff: 'less e2e' }
];
send({ ...baseState, stage: 'plan', caseFile: { failure, diagnosis, approaches, chosenApproachId: 'a1' } });
check('plan stage lists approaches', text().includes('Wait for totals API') && text().includes('Assert API payload'));
findButton('Proceed to Fix')?.click();
check('proceed routes to fix stage', lastCmd('stage')?.stage === 'fix');

// stage 3 with a generated patch
const patch = {
  explanation: 'Use the corrected link name.',
  edits: [{ file: 'tests/example.spec.ts', search: "name: 'Get startedd'", replace: "name: 'Get started'" }]
};
send({ ...baseState, stage: 'fix', hasPendingPatch: true, caseFile: { failure, diagnosis, approaches, chosenApproachId: 'a1', patch, patchApplied: false } });
check('fix stage shows the edit diff', text().includes("- name: 'Get startedd'") && text().includes("+ name: 'Get started'"));
findButton('Apply & Re-run')?.click();
check('apply requires explicit click and posts intent', !!lastCmd('apply'));
findButton('Discard')?.click();
check('discard available and posts intent', !!lastCmd('discard'));

// stage 4 with an editable draft
const bugDraft = {
  summary: 'Checkout total wrong', overview: 'ov', steps: '1. add item', expected: '100', actual: '90',
  severity: 'Critical', labels: ['automated-test']
};
send({ ...baseState, stage: 'bug', caseFile: { failure, diagnosis, bugDraft } });
check('bug form renders draft values', inTree(allElements.find(e => e.value === 'Checkout total wrong') ?? new El('x')));
check('attachment checkbox present', !!allElements.find(e => e.dataset.name === 'error-context.md' && inTree(e)));

// user edits the summary, then a re-render arrives — the edit must survive
const summaryInput = allElements.find(e => e.value === 'Checkout total wrong' && inTree(e));
summaryInput.value = 'Checkout total wrong (edited by human)';
summaryInput.fire('input');
send({ ...baseState, stage: 'bug', caseFile: { failure, diagnosis, bugDraft } });
findButton('Raise Bug in Jira')?.click();
const raised = lastCmd('raiseBug');
check('raise posts the HUMAN-edited draft', raised?.draft?.summary === 'Checkout total wrong (edited by human)');
check('selected attachments included', Array.isArray(raised?.attachments) && raised.attachments.includes('error-context.md'));

// raised state
send({ ...baseState, stage: 'bug', caseFile: { failure, diagnosis, bugDraft, raisedBug: { key: 'QA-9', url: 'https://x/browse/QA-9' } } });
check('raised bug renders the key with a link button', text().includes('QA-9'));
findButton('Open QA-9')?.click();
check('open-in-browser posts the url', lastCmd('openUrl')?.url === 'https://x/browse/QA-9');

// busy + live log
send({ ...baseState, busy: { label: 'Diagnosing root cause…', log: ['starting'] } });
check('busy state shows spinner label', text().includes('Diagnosing root cause…'));
send({ type: 'log', line: 'copilot answered' });
check('live log lines append', text().includes('copilot answered'));

// error surfacing
send({ ...baseState, error: 'Copilot CLI not found' });
check('errors are shown to the user', text().includes('Copilot CLI not found'));

console.log('');
if (failures) { console.log(`\x1b[31m${failures} webview check(s) failed\x1b[0m\n`); process.exit(1); }
console.log('\x1b[32mAll webview checks passed\x1b[0m\n');
