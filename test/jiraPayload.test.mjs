import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { severityToPriority, renderDescription, buildIssuePayload } = require('../dist/jira/payload.js');

const draft = {
  summary: 'Checkout total is wrong',
  overview: 'Found by automation.',
  steps: '1. Add item\n2. Open cart',
  expected: '100',
  actual: '90',
  severity: 'Critical',
  labels: ['automated-test']
};

const caseFile = {
  failure: {
    id: 't1', title: 'checkout total', file: '/ws/tests/c.spec.ts', fileRelative: 'tests/c.spec.ts',
    line: 12, errorMessage: 'Expected 100, Received 90', errorStack: 'at c.spec.ts:12:3',
    project: 'chromium', attachments: [], detectedAt: '2026-07-01T10:00:00.000Z'
  },
  diagnosis: {
    kind: 'ASSERTION', culprit: 'APPLICATION', confidence: 'HIGH',
    headline: 'API returns wrong total', plainEnglish: 'x', reasoning: 'y',
    evidenceQuote: 'Received 90', suggestedNext: 'bug'
  }
};

test('severityToPriority covers the whole scale', () => {
  assert.equal(severityToPriority('Blocker'), 'Highest');
  assert.equal(severityToPriority('Critical'), 'High');
  assert.equal(severityToPriority('Major'), 'Medium');
  assert.equal(severityToPriority('Minor'), 'Low');
  assert.equal(severityToPriority('Trivial'), 'Lowest');
});

test('renderDescription includes every evidence section', () => {
  const d = renderDescription(draft, caseFile);
  for (const s of [
    'h3. Steps to Reproduce', 'h3. Expected', 'h3. Actual', 'h3. Environment',
    'h3. Error', 'h3. Stack Trace', 'h3. Automated Diagnosis',
    'tests/c.spec.ts:12', 'chromium', 'APPLICATION', '{code}'
  ]) {
    assert.ok(d.includes(s), `missing section: ${s}`);
  }
});

test('renderDescription truncates huge error messages', () => {
  const big = { ...caseFile, failure: { ...caseFile.failure, errorMessage: 'E'.repeat(9000) } };
  const d = renderDescription(draft, big);
  assert.ok(!d.includes('E'.repeat(2001)));
});

test('buildIssuePayload maps fields and honours includePriority', () => {
  const withP = buildIssuePayload(draft, caseFile, { projectKey: 'QA', issueType: 'Bug', includePriority: true });
  assert.equal(withP.fields.project.key, 'QA');
  assert.equal(withP.fields.issuetype.name, 'Bug');
  assert.equal(withP.fields.priority.name, 'High');
  assert.deepEqual(withP.fields.labels, ['automated-test']);

  const withoutP = buildIssuePayload(draft, caseFile, { projectKey: 'QA', issueType: 'Bug', includePriority: false });
  assert.equal(withoutP.fields.priority, undefined);
});

test('buildIssuePayload enforces the Jira summary limit', () => {
  const p = buildIssuePayload({ ...draft, summary: 'x'.repeat(999) }, caseFile, { projectKey: 'QA', issueType: 'Bug', includePriority: false });
  assert.equal(p.fields.summary.length, 254);
});
