import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseEdits, applyEdit, applyEditsToContent } = require('../dist/patch/searchReplace.js');

test('parseEdits reads multiple blocks with per-block file paths', () => {
  const text = `WHAT: two changes
<<<<<<< SEARCH a.ts
old-a
=======
new-a
>>>>>>> REPLACE
some prose
<<<<<<< SEARCH
old-b
=======
new-b
>>>>>>> REPLACE`;
  const edits = parseEdits(text, 'default.ts');
  assert.equal(edits.length, 2);
  assert.equal(edits[0].file, 'a.ts');
  assert.equal(edits[1].file, 'default.ts', 'falls back to the default file');
  assert.equal(edits[1].search, 'old-b');
});

test('parseEdits ignores blocks with empty search anchors', () => {
  const edits = parseEdits('<<<<<<< SEARCH f.ts\n   \n=======\nnew\n>>>>>>> REPLACE', 'd.ts');
  assert.equal(edits.length, 0);
});

test('applyEdit replaces an exact unique match', () => {
  const r = applyEdit('a\nb\nc', { file: 'x', search: 'b', replace: 'B!' });
  assert.ok(r.ok);
  assert.equal(r.content, 'a\nB!\nc');
});

test('applyEdit falls back to whitespace-tolerant matching', () => {
  const content = 'function x() {\n    await page.click();\n}';
  const r = applyEdit(content, { file: 'x', search: 'await page.click();', replace: '  await page.locator("#b").click();' });
  assert.ok(r.ok, r.error);
  assert.ok(r.content.includes('#b'));
});

test('applyEdit refuses ambiguous matches', () => {
  const r = applyEdit('dup\nx\ndup', { file: 'x', search: 'dup', replace: 'D' });
  assert.ok(!r.ok);
  assert.match(r.error, /ambiguous/i);
});

test('applyEdit reports a missing anchor clearly', () => {
  const r = applyEdit('a\nb', { file: 'x', search: 'zzz', replace: 'y' });
  assert.ok(!r.ok);
  assert.match(r.error, /not found/i);
});

test('applyEditsToContent chains edits and stops on first failure', () => {
  const ok = applyEditsToContent('one\ntwo\nthree', [
    { file: 'x', search: 'one', replace: '1' },
    { file: 'x', search: 'three', replace: '3' }
  ]);
  assert.ok(ok.ok);
  assert.equal(ok.content, '1\ntwo\n3');

  const bad = applyEditsToContent('one', [
    { file: 'x', search: 'one', replace: '1' },
    { file: 'x', search: 'missing', replace: 'm' }
  ]);
  assert.ok(!bad.ok);
});

test('realistic multi-line playwright fix applies cleanly', () => {
  const spec = [
    "import { test, expect } from '@playwright/test';",
    '',
    "test('get started link', async ({ page }) => {",
    "  await page.goto('https://playwright.dev/');",
    "  await page.getByRole('link', { name: 'Get startedd' }).click();",
    "  await expect(page.getByRole('heading', { name: 'Installation' })).toBeVisible();",
    '});'
  ].join('\n');
  const r = applyEdit(spec, {
    file: 'tests/example.spec.ts',
    search: "  await page.getByRole('link', { name: 'Get startedd' }).click();",
    replace: "  await page.getByRole('link', { name: 'Get started' }).click();"
  });
  assert.ok(r.ok);
  assert.ok(!r.content.includes('startedd'));
  assert.equal(r.content.split('\n').length, spec.split('\n').length);
});
