# AI Assisted Playwright Test Debugger for VSCode and Github Copilot

A VS Code extension that turns a failed Playwright test into a guided, human-approved diagnosis — powered by the **GitHub Copilot CLI** under the hood.

When a test fails, the debugger opens a *case file* and walks you through four stages in the sidebar:

| Stage | Button | What happens | Your control |
|---|---|---|---|
| 1 | **🔍 Identify Root Cause** | Evidence is gathered automatically (error, stack, test source, Playwright's page-snapshot-at-failure, referenced helpers) and Copilot CLI delivers a **verdict**: *test script issue*, *genuine application bug*, *flaky*, or *environment* — explained in plain English with the proving evidence quoted. | You read it; the recommended next step is a suggestion, never an action. |
| 2 | **📋 Plan the Fix** | 2–3 ranked fix approaches with confidence and trade-offs. | You pick one (or regenerate). |
| 3 | **⚡ Fix the Script** | Copilot CLI writes precise search/replace edits. They're validated against your files, previewed inline **and** in VS Code's diff editor. On approval the edit is applied and the single test is **re-run automatically** to prove it. | Files are untouched until you click **Apply & Re-run**. Ambiguous or non-matching edits are refused, never guessed. |
| 4 | **🐞 Raise a Jira Bug** | For genuine app defects: a complete bug report is drafted (summary, repro steps, expected/actual, severity) into an **editable form**, with test-run evidence (screenshots, traces, page snapshots) as opt-in attachments. | You edit every field, click **Raise Bug**, and confirm once more in a dialog naming the exact Jira project. Only then is anything sent. |

The stages cross-link: an "app bug" verdict jumps straight to Jira, a fix that still fails offers "maybe it's an app bug", and flaky verdicts offer a one-click re-run.

## Requirements

1. **VS Code 1.90+**
2. **GitHub Copilot CLI** — the AI engine:
   ```bash
   npm install -g @github/copilot
   copilot        # run once to sign in with your GitHub account
   ```
3. **Playwright JSON reporter** — how failures are discovered:
   ```ts
   // playwright.config.ts
   reporter: [['list'], ['json', { outputFile: 'test-results/results.json' }]],
   ```
4. *(Stage 4 only)* A Jira account + [API token](https://id.atlassian.com/manage-profile/security/api-tokens).

Run **"AI Test Debugger: Check Setup (Copilot CLI & Report)"** from the Command Palette to verify setup at any time.

## Using it

1. Run your Playwright tests. On failure, a toast appears — click **Diagnose with AI Test Debugger**. (Or open the icon in the Activity Bar / the **AI Test Debugger** status-bar item any time.)
2. Follow the stages. Multiple failures? Switch between them with the dropdown at the top.

First Jira use walks you through a 4-step guided setup; the API token is stored in **VS Code Secret Storage** (encrypted), never in settings files.

## Settings

| Setting | Default | Notes |
|---|---|---|
| `aiTestDebugger.copilot.command` | `copilot` | Path to the Copilot CLI executable |
| `aiTestDebugger.copilot.model` | *(CLI default)* | Passed as `--model` |
| `aiTestDebugger.copilot.timeoutSeconds` | `180` | Per consultation |
| `aiTestDebugger.copilot.extraArgs` | `[]` | Appended to every CLI call |
| `aiTestDebugger.evidence.contextLines` | `40` | Source lines around the failure |
| `aiTestDebugger.autoOpenOnFailure` | `false` | Open the debugger when a run fails |
| `aiTestDebugger.jira.*` | — | baseUrl, email, projectKey, issueType, mapSeverityToPriority |

## How it talks to Copilot CLI

Each consultation is one non-interactive invocation. Because prompts are large and multi-line (and the CLI is a `.cmd` shim on Windows), the prompt is written to a temp file and the CLI receives a one-line instruction pointing at it, with the temp folder passed via `--add-dir` so it is readable without tool approval. Replies are validated against strict contracts (JSON for stages 1/2/4, search/replace blocks for stage 3) and rejected with a retry option when malformed — the extension never acts on output it can't verify.

## Developing

```bash
npm install
npm run compile      # tsc → dist/
npm test             # 44 unit tests + webview smoke + full activation smoke
```

Press **F5** to launch an Extension Development Host. Package with:

```bash
npx vsce package     # → ai-assisted-playwright-test-debugger-1.0.0.vsix
code --install-extension ai-assisted-playwright-test-debugger-1.0.0.vsix
```

### Project layout

```
src/
├── extension.ts               activation, commands, status bar, report watcher
├── types.ts                   domain model (CaseFile, Diagnosis, Patch, BugDraft…)
├── scanner.ts                 finds + parses the JSON report (fs adapter)
├── state/caseBook.ts          per-failure case files, work preserved across re-scans
├── evidence/
│   ├── reportReader.ts        pure Playwright JSON report parsing
│   └── evidenceBuilder.ts     source snippet, page snapshot, referenced files
├── ai/
│   ├── copilotCli.ts          Copilot CLI adapter (spawn, temp-file prompts, timeout)
│   ├── prompts.ts             the four stage prompts with output contracts
│   └── parse.ts               reply validation (JSON extraction, normalisation)
├── patch/searchReplace.ts     search/replace engine — exact→fuzzy match, refuses ambiguity
├── run/playwrightRunner.ts    single-test re-run via npx
├── jira/
│   ├── payload.ts             pure issue payload + wiki description
│   └── client.ts              REST v2: verify, create, attach
└── ui/
    ├── doctorViewProvider.ts  the 4-stage wizard orchestration
    └── jiraSetup.ts           guided config, token in Secret Storage
media/
├── main.js                    webview renderer (DOM-built, no innerHTML for AI text)
└── style.css                  theme-aware styles
test/                          node:test unit suites + fake Copilot CLI
smoke/                         webview + activation end-to-end smoke tests
```

Everything under `src/` except `extension.ts` and `ui/` is free of `vscode` imports, so the test suites exercise the **real compiled code** in plain Node — including spawning the (fake) CLI and posting to a (mock) Jira.

## Safety model

- Every AI consultation is triggered by an explicit user action; results are informational until approved.
- Edits are applied by content match; zero or multiple matches abort with a clear message.
- Jira creation requires the form's **Raise Bug** click *plus* a modal naming the target project; attachments are opt-in.
- The Jira token lives in Secret Storage and can be replaced via **AI Test Debugger: Configure Jira Connection**.
