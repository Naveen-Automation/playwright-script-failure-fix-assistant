import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { verifyConnection, raiseBug, attachEvidence } = require('../dist/jira/client.js');

const seen = { issues: [], attachments: [], auth: null };
let rejectPriorityOnce = false;
let server;
let baseUrl;

before(async () => {
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);

      if (req.url === '/rest/api/2/myself') {
        seen.auth = req.headers.authorization;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ displayName: 'Doc Bot' }));
        return;
      }
      if (req.url === '/rest/api/2/issue' && req.method === 'POST') {
        const payload = JSON.parse(body.toString());
        seen.issues.push(payload);
        if (rejectPriorityOnce && payload.fields.priority) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ errors: { priority: 'cannot be set' } }));
          return;
        }
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ key: 'DOC-7' }));
        return;
      }
      if (/\/rest\/api\/2\/issue\/DOC-7\/attachments$/.test(req.url) && req.method === 'POST') {
        seen.attachments.push({
          xsrf: req.headers['x-atlassian-token'],
          type: req.headers['content-type'],
          hasBytes: body.toString('latin1').includes('EVIDENCE-BYTES')
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('[]');
        return;
      }
      res.writeHead(404); res.end();
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

const conn = () => ({
  baseUrl, email: 'doc@example.com', apiToken: 'tok',
  projectKey: 'DOC', issueType: 'Bug', mapSeverityToPriority: true
});

const draft = {
  summary: 'Wrong total', overview: 'o', steps: '1. x', expected: '100', actual: '90',
  severity: 'Blocker', labels: ['automated-test']
};

const caseFile = {
  failure: {
    id: 't', title: 't', file: '/w/t.spec.ts', fileRelative: 't.spec.ts', line: 1,
    errorMessage: 'err', errorStack: '', attachments: [], detectedAt: '2026-07-01T00:00:00Z'
  }
};

test('verifyConnection authenticates with basic auth', async () => {
  const who = await verifyConnection(conn());
  assert.equal(who, 'Doc Bot');
  assert.equal(seen.auth, 'Basic ' + Buffer.from('doc@example.com:tok').toString('base64'));
});

test('raiseBug creates the issue and builds the browse URL', async () => {
  const bug = await raiseBug(conn(), draft, caseFile);
  assert.equal(bug.key, 'DOC-7');
  assert.equal(bug.url, `${baseUrl}/browse/DOC-7`);
  assert.equal(seen.issues.at(-1).fields.priority.name, 'Highest', 'Blocker → Highest');
});

test('raiseBug retries without priority when the project rejects it', async () => {
  seen.issues.length = 0;
  rejectPriorityOnce = true;
  const bug = await raiseBug(conn(), draft, caseFile);
  rejectPriorityOnce = false;
  assert.equal(bug.key, 'DOC-7');
  assert.equal(seen.issues.length, 2);
  assert.equal(seen.issues[1].fields.priority, undefined);
});

test('attachEvidence uploads multipart with XSRF bypass; failures reported not thrown', async () => {
  const tmp = path.join(os.tmpdir(), `doc-ev-${Date.now()}.txt`);
  fs.writeFileSync(tmp, 'EVIDENCE-BYTES');
  const result = await attachEvidence(conn(), 'DOC-7', [
    { name: 'evidence.txt', path: tmp, contentType: 'text/plain' },
    { name: 'ghost.png', path: tmp + '.missing', contentType: 'image/png' }
  ]);
  fs.unlinkSync(tmp);

  assert.deepEqual(result.uploaded, ['evidence.txt']);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0], /missing/);
  const a = seen.attachments[0];
  assert.equal(a.xsrf, 'no-check');
  assert.match(a.type, /multipart\/form-data/);
  assert.ok(a.hasBytes);
});
