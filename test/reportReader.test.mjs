import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { locateReport, readFailures, failingLine, deAnsi } = require('../dist/evidence/reportReader.js');

const fakeFs = (files, dirs) => ({
  exists: p => files.has(p.replace(/\\/g, '/')),
  readText: () => '',
  listDir: p => dirs[p.replace(/\\/g, '/')] ?? []
});

test('locateReport finds the conventional path breadth-first', () => {
  const fsx = fakeFs(
    new Set(['/ws/app/test-results/results.json', '/ws/app/deep/nested/test-results/results.json']),
    {
      '/ws': [{ name: 'app', isDirectory: true }, { name: 'node_modules', isDirectory: true }],
      '/ws/app': [{ name: 'deep', isDirectory: true }]
    }
  );
  assert.equal(locateReport('/ws', fsx).replace(/\\/g, '/'), '/ws/app/test-results/results.json');
});

test('locateReport skips node_modules and returns null when absent', () => {
  const fsx = fakeFs(new Set(['/ws/node_modules/x/test-results/results.json']), {
    '/ws': [{ name: 'node_modules', isDirectory: true }]
  });
  assert.equal(locateReport('/ws', fsx), null);
});

test('failingLine pulls the line for the test file from the stack', () => {
  assert.equal(failingLine('at /ws/tests/login.spec.ts:42:11', '/ws/tests/login.spec.ts'), 42);
  assert.equal(failingLine('no match here', '/ws/tests/login.spec.ts'), 1);
});

test('deAnsi strips colour codes', () => {
  assert.equal(deAnsi('[31mred[0m plain'), 'red plain');
});

const sampleReport = {
  config: { rootDir: '/proj/tests' },
  suites: [
    {
      title: 'example.spec.ts',
      file: 'example.spec.ts',
      specs: [
        { title: 'passes', ok: true, tests: [{ projectName: 'chromium', results: [{ status: 'passed' }] }] },
        {
          title: 'broken',
          ok: false,
          tests: [
            {
              projectName: 'chromium',
              results: [{
                status: 'failed',
                duration: 900,
                error: { message: '[31mExpected 100, Received: 90[0m', stack: 'at example.spec.ts:7:3' },
                attachments: [
                  { name: 'error-context', contentType: 'text/markdown', path: '/proj/tr/error-context.md' },
                  { name: 'gone', contentType: 'image/png', path: '/proj/tr/gone.png' }
                ]
              }]
            },
            { projectName: 'firefox', results: [{ status: 'failed', error: { message: 'boom-ff' } }] }
          ]
        }
      ],
      suites: [
        {
          specs: [{
            title: 'nested timeout',
            ok: false,
            tests: [{ projectName: 'webkit', results: [{ status: 'timedOut', error: { message: 'Timed out 5000ms' } }] }]
          }]
        }
      ]
    }
  ]
};

const fsExists = { exists: p => p === '/proj/tr/error-context.md', readText: () => '', listDir: () => [] };

test('readFailures extracts unique failed specs with evidence', () => {
  const failures = readFailures(sampleReport, fsExists);
  assert.equal(failures.length, 2);

  const broken = failures[0];
  assert.equal(broken.title, 'broken');
  assert.equal(broken.project, 'chromium');
  assert.equal(broken.durationMs, 900);
  assert.equal(broken.line, 7);
  assert.ok(!broken.errorMessage.includes(''), 'ANSI stripped');
  assert.equal(broken.attachments.length, 1, 'missing attachment filtered out');
  assert.equal(broken.attachments[0].name, 'error-context.md', 'extension added from path');

  assert.equal(failures[1].title, 'nested timeout');
  assert.equal(failures[1].errorMessage, 'Timed out 5000ms');
});

test('readFailures resolves relative spec files against rootDir', () => {
  const failures = readFailures(sampleReport, fsExists);
  assert.ok(failures[0].file.endsWith('/proj/tests/example.spec.ts'));
  assert.equal(failures[0].fileRelative, 'example.spec.ts');
});

test('readFailures tolerates empty / malformed reports', () => {
  assert.deepEqual(readFailures(null, fsExists), []);
  assert.deepEqual(readFailures({}, fsExists), []);
  assert.deepEqual(readFailures({ suites: [{}] }, fsExists), []);
});
