/**
 * Re-runs a single failing test with `npx playwright test <file> -g "<title>"`.
 * No vscode imports — output flows through a callback.
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { Failure, RunOutcome } from '../types';

const CONFIG_NAMES = [
  'playwright.config.ts',
  'playwright.config.js',
  'playwright.config.mjs',
  'playwright.config.cts',
  'playwright.config.cjs'
];

/** Walk up from the test file to the directory holding a playwright config. */
export function findProjectDir(testFile: string, stopAt: string): string | null {
  let dir = path.dirname(testFile);
  const stop = path.resolve(stopAt);
  for (let i = 0; i < 20; i++) {
    if (CONFIG_NAMES.some(n => fs.existsSync(path.join(dir, n)))) return dir;
    if (path.resolve(dir) === stop) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return fs.existsSync(path.join(stop, 'package.json')) ? stop : null;
}

export function escapeTitleForGrep(title: string): string {
  return title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const useShell = process.platform === 'win32'; // npx is a .cmd shim on Windows

/** With shell:true Node does no quoting — protect args containing spaces etc. */
function quoteForShell(arg: string): string {
  if (!useShell) return arg;
  if (arg === '' || /[\s"&|<>^()]/.test(arg)) {
    return '"' + arg.replace(/"/g, '""') + '"';
  }
  return arg;
}

export interface RunResult {
  outcome: RunOutcome;
  tail: string;
}

export function rerunSingleTest(
  failure: Failure,
  workspaceRoot: string,
  onLine: (line: string) => void,
  timeoutMs = 5 * 60 * 1000
): Promise<RunResult> {
  return new Promise(resolve => {
    const cwd = findProjectDir(failure.file, workspaceRoot);
    if (!cwd) {
      resolve({ outcome: 'error', tail: 'No playwright.config.* found above the test file.' });
      return;
    }

    const rel = path.relative(cwd, failure.file).replace(/\\/g, '/');
    const args = ['playwright', 'test', rel, '-g', escapeTitleForGrep(failure.title), '--reporter=line'];
    onLine(`$ npx ${args.join(' ')}`);

    let collected = '';
    let settled = false;
    const finish = (r: RunResult) => {
      if (!settled) { settled = true; resolve(r); }
    };

    const child = spawn('npx', args.map(quoteForShell), {
      cwd,
      shell: useShell,
      windowsHide: true,
      env: { ...process.env, FORCE_COLOR: '0', CI: '1' }
    });

    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* gone */ }
      finish({ outcome: 'error', tail: 'Test run timed out.' });
    }, timeoutMs);

    const onData = (b: Buffer) => {
      const text = b.toString();
      collected += text;
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) onLine(line.trimEnd());
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);

    child.on('error', err => {
      clearTimeout(timer);
      finish({ outcome: 'error', tail: `Could not launch npx: ${err.message}` });
    });

    child.on('close', code => {
      clearTimeout(timer);
      finish({
        outcome: code === 0 ? 'passed' : 'failed',
        tail: collected.split('\n').slice(-20).join('\n')
      });
    });
  });
}
