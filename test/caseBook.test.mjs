import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { CaseBook } = require('../dist/state/caseBook.js');

const failure = (id, msg = 'boom') => ({
  id, title: id, file: `/w/${id}.spec.ts`, fileRelative: `${id}.spec.ts`, line: 1,
  errorMessage: msg, errorStack: '', attachments: [], detectedAt: new Date().toISOString()
});

test('ingest stores cases and reports new ids', () => {
  const book = new CaseBook();
  const fresh = book.ingest([failure('a'), failure('b')]);
  assert.deepEqual(fresh, ['a', 'b']);
  assert.equal(book.list().length, 2);
  assert.equal(book.active().failure.id, 'a');
});

test('re-ingesting the same failure keeps accumulated work', () => {
  const book = new CaseBook();
  book.ingest([failure('a')]);
  book.update('a', { diagnosis: { headline: 'kept' } });
  const fresh = book.ingest([failure('a')]);
  assert.deepEqual(fresh, [], 'not new');
  assert.equal(book.get('a').diagnosis.headline, 'kept');
});

test('a changed error resets the case', () => {
  const book = new CaseBook();
  book.ingest([failure('a', 'first error')]);
  book.update('a', { diagnosis: { headline: 'stale' } });
  book.ingest([failure('a', 'different error')]);
  assert.equal(book.get('a').diagnosis, undefined);
});

test('setActive switches; unknown ids are ignored', () => {
  const book = new CaseBook();
  book.ingest([failure('a'), failure('b')]);
  book.setActive('b');
  assert.equal(book.active().failure.id, 'b');
  book.setActive('nope');
  assert.equal(book.active().failure.id, 'b');
});
