import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { askCopilot, checkCopilot } = require('../dist/ai/copilotCli.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeScript = path.join(here, 'fake-copilot.mjs');

// The adapter spawns via a shell on Windows (as it must for the real .cmd
// shim), so we wrap the fake in a platform-appropriate launcher.
let fakeCmd;
before(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-copilot-'));
  if (process.platform === 'win32') {
    fakeCmd = path.join(dir, 'fake-copilot.cmd');
    fs.writeFileSync(fakeCmd, `@echo off\r\nnode "${fakeScript}" %*\r\n`);
  } else {
    fakeCmd = path.join(dir, 'fake-copilot');
    fs.writeFileSync(fakeCmd, `#!/bin/sh\nexec node "${fakeScript}" "$@"\n`);
    fs.chmodSync(fakeCmd, 0o755);
  }
});

const cfg = (over = {}) => ({
  command: fakeCmd,
  timeoutMs: 20000,
  promptMode: 'file',
  extraArgs: [],
  cwd: here,
  ...over
});

const withMode = async (mode, fn) => {
  const prev = process.env.FAKE_COPILOT;
  process.env.FAKE_COPILOT = mode;
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env.FAKE_COPILOT; else process.env.FAKE_COPILOT = prev;
  }
};

test('file prompt mode delivers the full multi-line prompt via temp file', async () => {
  const prompt = 'LINE-ONE with "quotes" & $pecials\nLINE-TWO\n\nFAILED TEST: "x"';
  const r = await withMode('echo-task', () => askCopilot(prompt, cfg()));
  assert.ok(r.ok, r.error);
  assert.ok(r.output.includes('LINE-ONE with "quotes" & $pecials'), 'first line survived');
  assert.ok(r.output.includes('LINE-TWO'), 'newlines survived');
});

test('diagnose round-trip: adapter output parses as diagnosis JSON', async () => {
  const r = await withMode('diagnose', () => askCopilot('FAILED TEST: "t"\nreceived 90', cfg()));
  assert.ok(r.ok, r.error);
  const { parseDiagnosis } = require('../dist/ai/parse.js');
  const d = parseDiagnosis(r.output);
  assert.ok(d, 'diagnosis parsed from chatty output');
  assert.equal(d.culprit, 'APPLICATION');
});

test('CLI failure surfaces stderr and exit code', async () => {
  const r = await withMode('fail', () => askCopilot('x', cfg()));
  assert.ok(!r.ok);
  assert.match(r.error, /exited with code 3/);
  assert.match(r.error, /authentication required/);
});

test('empty response is an error, not a silent success', async () => {
  const r = await withMode('empty', () => askCopilot('x', cfg()));
  assert.ok(!r.ok);
  assert.match(r.error, /empty/i);
});

test('timeout kills the CLI and explains itself', async () => {
  const r = await withMode('slow', () => askCopilot('x', cfg({ timeoutMs: 1500 })));
  assert.ok(!r.ok);
  assert.match(r.error, /did not answer within/);
});

test('missing executable produces install guidance', async () => {
  const r = await askCopilot('x', cfg({ command: 'definitely-not-a-real-cli-xyz' }));
  assert.ok(!r.ok);
  assert.match(r.error, /npm install -g @github\/copilot|Copilot CLI/);
});

test('checkCopilot reports the version line', async () => {
  const r = await checkCopilot({ command: fakeCmd, cwd: here });
  assert.ok(r.ok, r.detail);
  assert.match(r.detail, /fake-copilot 9\.9\.9/);
});

test('checkCopilot fails cleanly for a missing binary', async () => {
  const r = await checkCopilot({ command: 'definitely-not-a-real-cli-xyz', cwd: here });
  assert.ok(!r.ok);
});
