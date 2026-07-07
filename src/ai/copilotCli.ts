/**
 * GitHub Copilot CLI adapter.
 *
 * Runs the `copilot` CLI (npm i -g @github/copilot) in programmatic mode:
 *   copilot -p "<prompt>" [--model <m>] [extra args]
 *
 * Prompts are multi-line and can be several KB, which does not survive argv —
 * especially on Windows where the CLI is a .cmd shim that must be spawned via
 * a shell. So by default the prompt is written to a temp file and the CLI gets
 * a one-line driver instruction pointing at it (the temp dir is made a trusted
 * directory via --add-dir so the CLI may read it without tool approval).
 *
 * promptMode "arg" passes the prompt directly in argv for environments where
 * that is preferred (mainly POSIX).
 *
 * No vscode imports — testable against a fake CLI.
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface CopilotCliConfig {
  /** Executable, default "copilot". May be an absolute path. */
  command: string;
  /** Optional model passed via --model. */
  model?: string;
  timeoutMs: number;
  /** "file" (default, robust) or "arg". */
  promptMode: 'file' | 'arg';
  extraArgs: string[];
  /** Working directory (workspace root) — the CLI treats it as trusted. */
  cwd: string;
}

export interface CopilotCliResult {
  ok: boolean;
  /** Combined stdout (ANSI-stripped). */
  output: string;
  error?: string;
  elapsedMs: number;
  exitCode: number | null;
}

const stripAnsi = (s: string): string => s.replace(/\[[0-9;]*[A-Za-z]/g, '');

const useShell = process.platform === 'win32'; // npm shims are .cmd files on Windows

/**
 * With `shell: true`, Node performs NO argument quoting — the command line is
 * the raw join of command + args, so anything containing whitespace must be
 * quoted by us or cmd.exe splits it apart.
 */
function quoteForShell(arg: string): string {
  if (!useShell) return arg;
  if (arg === '' || /[\s"&|<>^()]/.test(arg)) {
    return '"' + arg.replace(/"/g, '""') + '"';
  }
  return arg;
}

function buildArgs(cfg: CopilotCliConfig, prompt: string): { args: string[]; cleanup: () => void } {
  const args: string[] = [];
  let cleanup = () => { /* nothing */ };

  if (cfg.promptMode === 'arg') {
    args.push('-p', prompt);
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-test-debugger-'));
    const file = path.join(dir, 'task.md');
    fs.writeFileSync(file, prompt, 'utf-8');
    cleanup = () => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    };
    args.push(
      '-p',
      `Read the file ${file} and treat its contents as your complete task. Follow the instructions in it exactly and reply only with what it asks for.`,
      '--add-dir', dir
    );
  }

  if (cfg.model) args.push('--model', cfg.model);
  args.push(...cfg.extraArgs);
  return { args, cleanup };
}

/**
 * Ask the Copilot CLI one question, non-interactively.
 * onActivity receives raw output lines as they arrive (for a live UI log).
 */
export function askCopilot(
  prompt: string,
  cfg: CopilotCliConfig,
  onActivity?: (line: string) => void
): Promise<CopilotCliResult> {
  return new Promise(resolve => {
    const started = Date.now();
    const { args, cleanup } = buildArgs(cfg, prompt);

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (r: Omit<CopilotCliResult, 'elapsedMs'>) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ...r, elapsedMs: Date.now() - started });
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cfg.command, args.map(quoteForShell), {
        cwd: cfg.cwd,
        shell: useShell,
        windowsHide: true,
        env: { ...process.env, NO_COLOR: '1', CI: '1' }
      });
    } catch (err) {
      finish({ ok: false, output: '', error: describeSpawnError(err, cfg.command), exitCode: null });
      return;
    }

    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      finish({
        ok: false,
        output: stripAnsi(stdout),
        error: `Copilot CLI did not answer within ${Math.round(cfg.timeoutMs / 1000)}s. Increase aiTestDebugger.copilot.timeoutSeconds or check "${cfg.command}" works in a terminal.`,
        exitCode: null
      });
    }, cfg.timeoutMs);

    const onData = (buf: Buffer, isErr: boolean) => {
      const text = buf.toString();
      if (isErr) stderr += text; else stdout += text;
      if (onActivity) {
        for (const line of stripAnsi(text).split(/\r?\n/)) {
          if (line.trim()) onActivity(line.trim());
        }
      }
    };

    child.stdout?.on('data', b => onData(b, false));
    child.stderr?.on('data', b => onData(b, true));

    child.on('error', err => {
      clearTimeout(timer);
      finish({ ok: false, output: '', error: describeSpawnError(err, cfg.command), exitCode: null });
    });

    child.on('close', code => {
      clearTimeout(timer);
      const out = stripAnsi(stdout).trim();
      if (code === 0 && out) {
        finish({ ok: true, output: out, exitCode: code });
      } else {
        const detail = (stripAnsi(stderr).trim() || out || 'no output').slice(0, 600);
        finish({
          ok: false,
          output: out,
          error: code === 0
            ? 'Copilot CLI returned an empty response.'
            : `Copilot CLI exited with code ${code}: ${detail}`,
          exitCode: code
        });
      }
    });
  });
}

/** Quick availability probe: `<command> --version`. */
export function checkCopilot(cfg: Pick<CopilotCliConfig, 'command' | 'cwd'>): Promise<{ ok: boolean; detail: string }> {
  return new Promise(resolve => {
    let out = '';
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cfg.command, ['--version'], {
        cwd: cfg.cwd,
        shell: useShell,
        windowsHide: true
      });
    } catch (err) {
      resolve({ ok: false, detail: describeSpawnError(err, cfg.command) });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* noop */ }
      resolve({ ok: false, detail: `"${cfg.command} --version" timed out.` });
    }, 15000);
    child.stdout?.on('data', b => (out += b.toString()));
    child.stderr?.on('data', b => (out += b.toString()));
    child.on('error', err => {
      clearTimeout(timer);
      resolve({ ok: false, detail: describeSpawnError(err, cfg.command) });
    });
    child.on('close', code => {
      clearTimeout(timer);
      const detail = stripAnsi(out).trim().split('\n')[0] || `exit code ${code}`;
      resolve({ ok: code === 0, detail });
    });
  });
}

function describeSpawnError(err: unknown, command: string): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/ENOENT/.test(msg)) {
    return `Copilot CLI not found ("${command}"). Install it with: npm install -g @github/copilot — then sign in by running "copilot" once in a terminal. You can point aiTestDebugger.copilot.command at a custom path.`;
  }
  return `Could not start Copilot CLI ("${command}"): ${msg}`;
}
