import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { extractJson, parseDiagnosis, parseApproaches, parsePatch, parseBugDraft } = require('../dist/ai/parse.js');

test('extractJson digs JSON out of chatty CLI output', () => {
  const noisy = 'Sure! Here is the analysis you asked for:\n```json\n{"a": {"b": "with } brace in string"}, "c": 2}\n```\nHope this helps!';
  assert.deepEqual(extractJson(noisy), { a: { b: 'with } brace in string' }, c: 2 });
});

test('extractJson handles escaped quotes and returns null for garbage', () => {
  assert.deepEqual(extractJson('x {"s": "he said \\"hi\\" {"} y'), { s: 'he said "hi" {' });
  assert.equal(extractJson('no json at all'), null);
  assert.equal(extractJson('{broken'), null);
});

const goodDiagnosis = {
  kind: 'ASSERTION', culprit: 'APPLICATION', confidence: 'HIGH',
  headline: 'API returns wrong total', plainEnglish: 'The app shows the wrong price.',
  reasoning: 'Selector matched; value differs', evidenceQuote: 'Received: 90', suggestedNext: 'bug'
};

test('parseDiagnosis accepts a valid reply, even fenced with prose', () => {
  const d = parseDiagnosis('Analysis:\n```json\n' + JSON.stringify(goodDiagnosis) + '\n```');
  assert.equal(d.culprit, 'APPLICATION');
  assert.equal(d.suggestedNext, 'bug');
});

test('parseDiagnosis normalises unknown enums and derives suggestedNext', () => {
  const d = parseDiagnosis(JSON.stringify({ ...goodDiagnosis, kind: 'WEIRD', culprit: 'FLAKINESS', confidence: 'MAYBE', suggestedNext: 'dance' }));
  assert.equal(d.kind, 'OTHER');
  assert.equal(d.confidence, 'MEDIUM');
  assert.equal(d.suggestedNext, 'rerun', 'FLAKINESS defaults to rerun');
});

test('parseDiagnosis rejects replies missing the essentials', () => {
  assert.equal(parseDiagnosis('{"culprit":"APPLICATION"}'), null);
  assert.equal(parseDiagnosis('not json'), null);
});

test('parseApproaches validates and caps the list', () => {
  const many = { approaches: Array.from({ length: 6 }, (_, i) => ({ title: 't' + i, details: 'd', targetFile: 'f.ts', confidence: 'high' })) };
  const a = parseApproaches(JSON.stringify(many));
  assert.equal(a.length, 4, 'capped at 4');
  assert.equal(a[0].id, 'a1', 'ids filled in');
  assert.equal(a[0].confidence, 'HIGH', 'confidence upper-cased');
  assert.deepEqual(parseApproaches('{"approaches": "nope"}'), []);
});

test('parsePatch extracts explanation and edits', () => {
  const reply = `WHAT: Fix the link name.

<<<<<<< SEARCH tests/example.spec.ts
  await page.getByRole('link', { name: 'Get startedd' }).click();
=======
  await page.getByRole('link', { name: 'Get started' }).click();
>>>>>>> REPLACE`;
  const p = parsePatch(reply, 'fallback.ts');
  assert.equal(p.explanation, 'Fix the link name.');
  assert.equal(p.edits.length, 1);
  assert.equal(p.edits[0].file, 'tests/example.spec.ts');
  assert.ok(p.edits[0].search.includes('Get startedd'));
  assert.equal(parsePatch('no blocks here', 'f.ts'), null);
});

test('parseBugDraft normalises severity and labels', () => {
  const j = { summary: 'S'.repeat(300), overview: 'o', steps: '1. x', expected: 'e', actual: 'a', severity: 'catastrophic', labels: ['Automated Test', 'UI Bug'] };
  const d = parseBugDraft(JSON.stringify(j));
  assert.equal(d.summary.length, 254);
  assert.equal(d.severity, 'Major');
  assert.deepEqual(d.labels, ['automated-test', 'ui-bug']);
  assert.equal(parseBugDraft('{"overview": "no summary"}'), null);
});
