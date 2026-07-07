# Playwright Test Doctor — Architecture, Configuration & Build Guide

*For a TypeScript engineer who has never built a VS Code extension before. Goal: be able to explain this project confidently to an audience, and safely change it yourself afterwards.*

---

## 1. What this actually is

A VS Code sidebar extension. When a Playwright test fails, it reads the failure, hands the evidence to the **GitHub Copilot CLI** as a set of four separate, human-approved questions ("what broke", "how to fix it", "write the fix", "draft the bug"), and shows the answers in a guided 4-stage panel. Nothing happens automatically — every AI answer is a suggestion until you click a button.

No part of the previous internal prototype was reused; this is a clean build, and it was designed from the start to be testable and maintainable **without** an AI writing every future change for you.

---

## 2. Tech stack, and why each piece was chosen

| Layer | Technology | Why this, not something else |
|---|---|---|
| Language | **TypeScript**, strict mode | You asked for it, and a real extension has enough moving parts (message passing, external process I/O, file edits) that compile-time checking pays for itself fast. |
| Host platform | **VS Code Extension API** | The only way to get a sidebar panel, commands, settings, and secret storage inside VS Code. |
| UI surface | **`WebviewViewProvider`** (a *sidebar view*, not a floating panel) | Lives permanently in the Activity Bar next to the Explorer/Search icons — matches "always available, one click away" instead of a modal dialog you re-open every time. |
| UI implementation | Vanilla **DOM JS** (`media/main.js`), no React/Vue | A webview is just an `<iframe>`-like sandboxed HTML page. For ~4 screens of state, a framework and its bundler would be pure overhead; a tiny hand-written renderer is easier to audit for XSS safety (see §7). |
| AI engine | **GitHub Copilot CLI** (`@github/copilot`, run as `copilot -p "..."`) | Explicit requirement — keeps the AI as an external, swappable process rather than baking a specific API/SDK into the extension. |
| Process control | Node's `child_process.spawn` | Needed to run the Copilot CLI and `npx playwright test` as subprocesses and capture their output/exit codes. |
| Failure evidence | Playwright's built-in **JSON reporter** | It's the one Playwright output format designed to be machine-read; also carries attachment paths (screenshots, traces, the page-snapshot-at-failure `error-context.md`). |
| Code edits | **Search/replace text blocks**, not diffs | A prior prototype used unified diffs and mis-applied edits whenever a hunk had leading context lines — line-number offsets drift. Search/replace matches by *content*, so it either finds your text or refuses; it can't silently corrupt a file. |
| Bug tracking | **Jira REST API v2** (Basic Auth: email + API token) | Explicit requirement. |
| Secrets | VS Code **Secret Storage** (`context.secrets`) | OS-keychain-backed, never written to a settings file or git. |
| Tests | Node's built-in **`node:test`** runner, `.test.mjs` files | Zero extra dependency, and the core logic is deliberately `vscode`-free (see §5) so it can run in plain Node with no VS Code instance at all. |
| Packaging | **`@vscode/vsce`** | The official VS Code packaging/publishing CLI. |

---

## 3. The big picture — how the pieces connect

```mermaid
flowchart LR
    subgraph VSCode["Extension Host process"]
        EXT["extension.ts\n(activation, commands, file watcher)"]
        DVP["DoctorViewProvider\n(the orchestrator)"]
        CB["CaseBook\n(one case per failing test)"]
        EXT --> DVP --> CB
    end

    subgraph Webview["Sidebar webview (sandboxed HTML/JS)"]
        UI["media/main.js + style.css"]
    end

    subgraph Core["Pure logic — no 'vscode' import, unit-testable in plain Node"]
        RR["reportReader.ts"]
        EB["evidenceBuilder.ts"]
        PR["prompts.ts  ← AI TEMPLATES LIVE HERE"]
        PA["parse.ts  (validates AI replies)"]
        SR["searchReplace.ts  (safe file edits)"]
        JP["payload.ts  (Jira issue builder)"]
    end

    subgraph External["Outside the extension"]
        REPORT[("test-results/results.json")]
        CLI[["copilot CLI\n(GitHub-authenticated, external)"]]
        RUNNER[["npx playwright test\n(single-test re-run)"]]
        JIRA[("Jira Cloud REST API")]
        SRC[("your workspace source files")]
    end

    DVP <-->|postMessage / onDidReceiveMessage| UI
    DVP --> RR --> REPORT
    DVP --> EB
    DVP --> PR --> CLI
    CLI --> PA --> DVP
    DVP --> SR --> SRC
    DVP --> RUNNER
    DVP --> JP --> JIRA
```

**Reading it:** the Extension Host (your TypeScript, running in Node inside VS Code) never talks to the AI or Jira directly with a library/SDK — it shells out to a CLI and calls a REST endpoint, the same way you would from a terminal. The webview is a separate, sandboxed mini web page that can *only* talk to the extension via `postMessage`; it has no filesystem or network access of its own. Everything under `Core` has no dependency on the `vscode` module at all, which is what makes it testable outside VS Code.

### One request end to end — "Identify Root Cause"

```mermaid
sequenceDiagram
    participant You as You (webview)
    participant DVP as DoctorViewProvider
    participant EB as evidenceBuilder.ts
    participant PR as prompts.ts
    participant CLI as copilotCli.ts
    participant Copilot as copilot CLI (external process)
    participant PA as parse.ts

    You->>DVP: click "Identify Root Cause"
    DVP->>EB: buildEvidence(failure)
    EB-->>DVP: source snippet, page snapshot, related files
    DVP->>PR: diagnosePrompt(caseFile)
    PR-->>DVP: prompt text (the template)
    DVP->>CLI: askCopilot(prompt, config)
    CLI->>CLI: write prompt to a temp file
    CLI->>Copilot: spawn copilot -p "read file X…" --add-dir <tmp>
    Copilot-->>CLI: stdout (a JSON verdict, maybe wrapped in prose)
    CLI-->>DVP: raw reply text
    DVP->>PA: parseDiagnosis(reply)
    PA-->>DVP: validated Diagnosis object, or a thrown error
    DVP->>You: postState() → full case JSON
    Note over You: main.js renders the verdict banner
```

The other three stages (Plan / Fix / Raise Bug) follow this exact shape — only the prompt template and the reply parser differ. Fix is the one exception with an extra safety step: the parsed reply is *validated against your actual file* by `searchReplace.ts` before any Apply button becomes clickable.

---

## 4. Folder-by-folder tour

```
playwright-test-doctor/
├── package.json              ← the extension manifest (commands, settings, views — see §6)
├── tsconfig.json             ← strict TS compiler config, src/ → dist/
├── src/
│   ├── extension.ts          ← activation: wires commands, status bar, file watcher       [uses vscode]
│   ├── types.ts               ← the domain model (Failure, Diagnosis, Patch, BugDraft…)
│   ├── scanner.ts             ← real-filesystem adapter around reportReader                [uses vscode]
│   ├── state/caseBook.ts      ← one CaseFile per failing test, preserved across re-scans
│   ├── evidence/
│   │   ├── reportReader.ts    ← parses Playwright's JSON report                (pure)
│   │   └── evidenceBuilder.ts ← gathers source/snapshot/related-file context   (pure)
│   ├── ai/
│   │   ├── prompts.ts         ← ★ THE AI OUTPUT TEMPLATES — see §7            (pure)
│   │   ├── copilotCli.ts      ← spawns the Copilot CLI, temp-file prompt delivery (pure)
│   │   └── parse.ts           ← validates/normalises the CLI's reply           (pure)
│   ├── patch/searchReplace.ts ← the safe-edit engine (exact → fuzzy → refuse)  (pure)
│   ├── run/playwrightRunner.ts← re-runs a single test via npx                  (pure)
│   ├── jira/
│   │   ├── payload.ts         ← builds the Jira issue JSON + wiki description  (pure)
│   │   └── client.ts          ← REST calls: verify / create / attach          (pure)
│   └── ui/
│       ├── doctorViewProvider.ts ← the orchestrator: wires everything above to the webview [uses vscode]
│       └── jiraSetup.ts          ← guided 4-step Jira config, token → Secret Storage       [uses vscode]
├── media/
│   ├── main.js                ← ★ webview renderer — the UI TEMPLATE for AI output
│   └── style.css               ← theme-aware styling (uses VS Code's own CSS variables)
├── test/                      ← node:test unit suites, one per pure module + a fake Copilot CLI
├── smoke/                     ← webview smoke test + full end-to-end activation smoke test
└── docs/                      ← this guide
```

**"pure" vs "uses vscode"** is the single most important structural decision in this codebase: everything marked *pure* has zero `import * as vscode`, so `test/*.test.mjs` can call the real compiled functions in plain Node — no VS Code instance, no mocking framework. Only `extension.ts` and `ui/` touch the VS Code API directly, and those two are exercised by `smoke/activation-smoke.mjs`, which stubs the `vscode` module itself.

---

## 5. Where configuration and credentials actually live

Three separate tiers — deliberately not one config file, because they have different sensitivity:

```mermaid
flowchart TB
    subgraph T1["Tier 1 — VS Code Settings  (settings.json)  — NOT secret"]
        A["testDoctor.copilot.command / model / timeoutSeconds / extraArgs\ntestDoctor.evidence.contextLines\ntestDoctor.autoOpenOnFailure\ntestDoctor.jira.baseUrl / email / projectKey / issueType / mapSeverityToPriority"]
    end
    subgraph T2["Tier 2 — VS Code Secret Storage  (OS keychain)  — secret"]
        B["testDoctor.jira.apiToken\nwritten by src/ui/jiraSetup.ts, read by src/jira/client.ts"]
    end
    subgraph T3["Tier 3 — Outside the extension entirely"]
        C["GitHub Copilot CLI's own login\ncreated once by running the 'copilot' command in any terminal"]
    end
```

| What | Where, precisely | How to view/change it |
|---|---|---|
| All `testDoctor.*` settings **except the Jira token** | VS Code's own settings store. Since `jiraSetup.ts` writes with `ConfigurationTarget.Global`, these land in your **user** settings — on Windows: `%APPDATA%\Code\User\settings.json` (or `.vscode/settings.json` in a workspace if you set them there instead). | Command Palette → **Preferences: Open User Settings (JSON)**, or the Settings UI, search "Test Doctor". |
| Jira API token | VS Code **Secret Storage**, key `testDoctor.jira.apiToken`. Backed by the OS credential manager (Windows Credential Manager / macOS Keychain / libsecret on Linux) — there is intentionally **no plain file** to open. | Command Palette → **Test Doctor: Configure Jira Connection** (re-run it any time to replace the token). |
| GitHub Copilot CLI's authentication | Managed entirely by the `copilot` CLI itself, not by this extension. It's created once by running `copilot` in any terminal and signing in. The extension only ever spawns an *already-authenticated* `copilot` binary — it never sees, stores, or asks for your GitHub credentials. | Run `copilot` in a terminal; the CLI handles its own login/logout. |

**Rule of thumb:** if it's a password/token, it goes in Secret Storage, never in `package.json` defaults or `settings.json`. This project follows that rule everywhere — grep the source for `apiToken` and you'll only find it touched in `jiraSetup.ts` and `client.ts`.

---

## 6. The extension manifest — `package.json`'s `contributes` block

This is the file VS Code reads to know the extension exists at all, before any of your code runs:

| Block | What it declares |
|---|---|
| `activationEvents` | *When* VS Code should even load the extension — here: a workspace containing a `playwright.config.*`, or the sidebar view being opened. |
| `viewsContainers.activitybar` | The 🩺 icon and its container ("Test Doctor") in the Activity Bar. |
| `views.testDoctor` | The single webview (`testDoctor.panel`) that lives inside that container — this is what `DoctorViewProvider` renders into. |
| `commands` | The 8 command-palette entries (`testDoctor.diagnose`, `.plan`, `.fix`, `.reportBug`, `.open`, `.rescan`, `.configureJira`, `.checkSetup`) — each wired to a handler in `extension.ts`. |
| `configuration.properties` | Every `testDoctor.*` setting, its type, default, and description — this is what generates the Settings UI entries. |

If you ever add a 5th stage or a new setting, this block is where it starts — VS Code won't show a command or setting that isn't declared here, no matter what the TypeScript does.

---

## 7. Editing the AI's questions and answers — without touching logic code

Two files are the "templates" in the everyday sense — the words shown to the AI, and the words/layout shown back to you:

### 7a. What's asked — `src/ai/prompts.ts`

Four exported functions, one per stage: `diagnosePrompt()`, `planPrompt()`, `fixPrompt()`, `bugReportPrompt()`. Each builds a plain string. **Wording is completely free to edit** — tone, examples, extra instructions, evidence formatting — with zero risk to the rest of the extension, as long as you don't change *the shape of the reply you ask for*.

Example — safe edit (just rewording):
```ts
// before
'plainEnglish: "2-3 sentences a non-technical person understands, no jargon"'
// after — still one JSON field named plainEnglish, just different guidance
'plainEnglish: "one paragraph, written for a product manager, avoid all technical terms"'
```

**If you change the *shape*** — e.g. add a new field to the diagnose JSON, or rename `headline` — three other files must move in step, because they all agree on the same contract:

```mermaid
flowchart LR
    P["prompts.ts\nasks for the JSON shape"] --> T["types.ts\nTypeScript interface for that shape"]
    P --> A["parse.ts\nvalidates the CLI's reply against that shape"]
    A --> U["media/main.js\nrenders the fields it expects to exist"]
    P --> F["test/fake-copilot.mjs\ntest double must return the same shape"]
```

So: **freely edit wording in `prompts.ts`**; **treat the JSON/search-replace field names as a contract** shared with `types.ts`, `parse.ts`, `media/main.js`, and the test fixture.

### 7b. How answers are displayed — `media/main.js` + `media/style.css`

This is the rendering template: the verdict banner, the plan cards, the diff preview, the editable bug form. It receives the same JSON that `parse.ts` validated and decides how to lay it out — colors, wording of labels, order of fields, which fields are shown at all. You can restyle or re-lay-out this file freely; it doesn't affect what the AI is asked, only how the answer looks. One rule that must never be relaxed: AI-provided text is inserted with `textContent`, never `innerHTML` — that's what stops an unusual AI reply from injecting HTML/script into your own sidebar.

---

## 8. How to build something like this yourself, from zero — no AI writing the code

A realistic path for a TypeScript developer who has never touched the VS Code Extension API, roughly in the order this project was actually built:

| Phase | What you learn | What it becomes here |
|---|---|---|
| **1. Scaffold** | `yo code` (the official Yeoman generator) produces a minimal "Hello World" extension — one command, `activate()`/`deactivate()`. Run it with **F5**, which launches an "Extension Development Host" window. | `src/extension.ts`, `package.json` |
| **2. Contribution points** | `activationEvents`, `contributes.commands`, `contributes.configuration` — VS Code is declarative first, code second. | `package.json`'s `contributes` block (§6) |
| **3. Domain model first** | Before any UI, write the plain TypeScript types for what the extension is actually reasoning about. This is the contract everything else will be built against. | `src/types.ts` |
| **4. Pure logic, test-driven** | Write the boring-but-critical modules — parsing a JSON report, building a Jira payload — with **no `vscode` import at all**, and a `node:test` file for each, before touching any UI. | `evidence/reportReader.ts`, `jira/payload.ts`, their `test/*.test.mjs` |
| **5. Webview basics** | A `WebviewViewProvider` gives you an HTML string plus two-way `postMessage`. Learn the Content-Security-Policy nonce pattern — webviews block inline scripts by default, for good reason. | `ui/doctorViewProvider.ts` (the `resolveWebviewView` half), `media/main.js` |
| **6. Spawn an external process** | `child_process.spawn`, capturing stdout/stderr, exit codes, timeouts. On Windows, CLI tools are often `.cmd` shims, which forces `shell: true` — and Node then does **no argument quoting for you**, so you must quote/escape arguments yourself. This one gotcha alone is worth budgeting real time for. | `ai/copilotCli.ts`, `run/playwrightRunner.ts` |
| **7. Design a strict output contract** | Decide exactly what shape you want the AI to reply in, write a parser that validates and rejects anything else, and never act on unvalidated output. | `ai/prompts.ts` + `ai/parse.ts` |
| **8. The riskiest feature: editing the user's files** | If the AI's fix can be wrong, applying it must be provably safe. Match by exact file content, refuse on zero or multiple matches — never guess from line numbers. | `patch/searchReplace.ts` |
| **9. Secrets** | `context.secrets` (Secret Storage) for anything sensitive; regular `vscode.workspace.getConfiguration()` for everything else. | `ui/jiraSetup.ts` |
| **10. Testing pyramid for something with no visible UI test runner** | Three layers, each solving a different problem: (a) unit tests on pure modules, (b) a "mini-DOM" test that runs your actual webview JS inside `vm.runInContext` without a browser, (c) a full activation smoke test that stubs the `vscode` module via `Module._load` and drives the real compiled extension against a fake CLI and a mock Jira HTTP server. | `test/`, `smoke/webview-smoke.mjs`, `smoke/activation-smoke.mjs` |
| **11. Package** | `@vscode/vsce` turns the compiled `dist/` + `media/` + manifest into a single `.vsix` file, installable with `code --install-extension`. | `playwright-test-doctor-1.0.0.vsix` |

The official reference for phases 1, 2 and 5 is VS Code's own extension API documentation at `code.visualstudio.com/api` — it's the primary source this project's structure follows.

---

## 9. Testing strategy — what each layer actually catches

| Layer | Runs how | Catches |
|---|---|---|
| **Unit tests** (`test/*.test.mjs`, 44 checks) | `node --test`, plain Node, no VS Code | Bugs in parsing, patch matching, Jira payload shape, and the CLI adapter — driven against `test/fake-copilot.mjs`, a stand-in for the real CLI. |
| **Webview smoke** (`smoke/webview-smoke.mjs`, 22 checks) | Hand-rolled mini-DOM + `vm.runInContext`, no browser | Rendering bugs and the "your manual edits to the Jira draft survive a state refresh" behavior. |
| **Activation smoke** (`smoke/activation-smoke.mjs`, 29 checks) | Real fixture Playwright workspace on disk, `vscode` module stubbed via `Module._load`, real fake-CLI process, real mock Jira HTTP server | The full 4-stage flow end-to-end, including deliberately proving that an inapplicable AI edit is **refused** rather than corrupting a file. |

Run all three with `npm test`.

---

## 10. Publishing to the VS Code Marketplace

Packaging (done) and publishing (a separate step) are different: packaging makes a `.vsix` you can install/share directly; publishing puts it in the public Marketplace where `code --install-extension naveen-goud.playwright-test-doctor` and Marketplace search work for anyone.

1. **Create a publisher.** Go to `marketplace.visualstudio.com/manage`, sign in, create a publisher matching `package.json`'s `"publisher": "naveen-goud"`.
2. **Get a Personal Access Token.** From `dev.azure.com`, an Azure DevOps organization under the same Microsoft account, create a PAT scoped to **Marketplace → Manage**.
3. **Log in from the CLI:** `npx vsce login naveen-goud`, paste the PAT.
4. **Fill in the gaps `vsce package --allow-missing-repository` let you skip.** For a real publish you should add, before running `vsce publish`:
   - `"repository"` in `package.json` pointing at a real Git remote (currently absent — that's why packaging needed the `--allow-missing-repository` escape hatch).
   - `"icon"` in `package.json` pointing at a 128×128 **PNG** (the current `media/stethoscope.svg` is only used for the Activity Bar; the Marketplace listing icon is a separate field and must be a raster image).
   - A `LICENSE` file matching the `"license": "MIT"` field.
   - A `CHANGELOG.md` — not required by `vsce`, but expected by anyone deciding whether to update.
5. **Publish:** `npx vsce publish` (uses the version already in `package.json`), or let it bump for you: `npx vsce publish patch` / `minor` / `major`.
6. **Every future release** is just: bump version (or let step 5's shortcut do it) → `npm test` → `npx vsce publish`.

Until you've done steps 1–4, you already have everything you need to *use and share* the extension via the `.vsix` file — publishing only matters once you want it discoverable by strangers.

---

## 11. Cheat sheet, for presenting this confidently

**Commands (Command Palette):**
`Test Doctor: Identify Root Cause` · `Plan the Failure Fix` · `Fix the Script Failure` · `Raise a Jira Bug` · `Open Test Doctor` · `Rescan Test Results` · `Configure Jira Connection` · `Check Setup`

**npm scripts:**
| Script | Does |
|---|---|
| `npm run compile` | `tsc` → `dist/` |
| `npm test` | compiles, then runs all three test layers (§9) |
| `npx vsce package` | builds the `.vsix` |
| `npx vsce publish` | publishes to the Marketplace (needs `vsce login` first) |

**One sentence per stage, if asked to summarize live:**
1. *Diagnose* — evidence in, plain-English verdict out, nothing changes yet.
2. *Plan* — the verdict becomes 2–3 ranked options; you pick.
3. *Fix* — the AI proposes exact text edits; they're validated against your real files before you can apply them, then the single test re-runs automatically.
4. *Raise Bug* — a fully editable Jira draft; nothing is sent until you approve the form **and** confirm the target project in a dialog.
