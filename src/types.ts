/**
 * Domain model for Playwright Test Doctor.
 * Pure types — no vscode imports.
 */

/** Who is at fault, according to the diagnosis. */
export type Culprit =
  | 'TEST_SCRIPT'   // the test is wrong; the app behaves correctly
  | 'APPLICATION'   // genuine defect in the app under test
  | 'FLAKINESS'     // intermittent; likely passes on retry
  | 'ENVIRONMENT'   // config / infra / setup problem
  | 'UNCLEAR';

export type FailureKind =
  | 'SELECTOR'      // locator no longer matches
  | 'TIMEOUT'       // wait / race condition
  | 'ASSERTION'     // expected vs actual mismatch
  | 'NETWORK'       // API / HTTP error
  | 'DATA'          // bad fixture or app state
  | 'CRASH'         // page error, browser crash
  | 'SETUP'         // beforeAll/config/env failure
  | 'OTHER';

export interface Attachment {
  name: string;
  path: string;
  contentType: string;
}

/** One failed test as extracted from the Playwright JSON report. */
export interface Failure {
  /** Stable id: `<file>::<title>` */
  id: string;
  title: string;
  file: string;             // absolute, forward slashes
  fileRelative: string;
  line: number;             // best-known failing line in the test file
  errorMessage: string;
  errorStack: string;
  project?: string;         // browser project, e.g. chromium
  durationMs?: number;
  attachments: Attachment[];
  detectedAt: string;       // ISO timestamp
}

/** Evidence bundle assembled for the AI. */
export interface Evidence {
  sourceSnippet: string;        // numbered lines around the failure
  errorContext?: string;        // Playwright's error-context.md attachment, if present
  relatedFiles: Array<{ relativePath: string; snippet: string }>;
}

/** Stage 1 output. */
export interface Diagnosis {
  kind: FailureKind;
  culprit: Culprit;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  headline: string;           // one-sentence technical root cause
  plainEnglish: string;       // 2-3 sentences anyone can understand
  reasoning: string;          // why this culprit and not the other
  evidenceQuote: string;      // the line(s) that prove it
  suggestedNext: 'fix' | 'bug' | 'rerun';
}

/** Stage 2 output: one candidate approach. */
export interface FixApproach {
  id: string;
  title: string;
  details: string;
  targetFile: string;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  tradeoff: string;
}

/** Stage 3 output: an editable set of search/replace edits. */
export interface Edit {
  file: string;      // workspace-relative
  search: string;    // exact lines to find
  replace: string;   // replacement lines
}

export interface Patch {
  explanation: string;
  edits: Edit[];
}

/** Stage 4 output: the bug report draft (fully editable by the user). */
export interface BugDraft {
  summary: string;
  overview: string;
  steps: string;
  expected: string;
  actual: string;
  severity: 'Blocker' | 'Critical' | 'Major' | 'Minor' | 'Trivial';
  labels: string[];
}

export interface RaisedBug {
  key: string;
  url: string;
}

export type RunOutcome = 'passed' | 'failed' | 'error';

/**
 * A case file: everything the doctor knows about one failing test,
 * accumulated as the user walks through the stages.
 */
export interface CaseFile {
  failure: Failure;
  evidence?: Evidence;
  diagnosis?: Diagnosis;
  approaches?: FixApproach[];
  chosenApproachId?: string;
  patch?: Patch;
  patchApplied?: boolean;
  lastRun?: { outcome: RunOutcome; tail: string };
  bugDraft?: BugDraft;
  raisedBug?: RaisedBug;
}
