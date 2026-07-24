// AI Assisted Playwright Test Debugger — webview renderer.
// Dumb view layer: renders the state snapshots the extension posts, and posts
// user intents back. All AI-provided text is inserted via textContent (no
// innerHTML), so nothing the model says can inject markup.

(function () {
  'use strict';

  const vscode = acquireVsCodeApi();
  const app = document.getElementById('app');

  let S = { cases: [], caseFile: null, stage: 'diagnose', busy: null, error: null, setupNote: null, hasPendingPatch: false };

  // User's in-progress edits to the bug form, so re-renders don't eat them.
  let bugEdits = null;
  let bugStamp = '';

  const send = (msg) => vscode.postMessage(msg);

  // ── tiny DOM helper ──
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (v !== undefined && v !== null) el.setAttribute(k, String(v));
    }
    for (const kid of kids) {
      if (kid === null || kid === undefined) continue;
      el.appendChild(typeof kid === 'string' ? document.createTextNode(kid) : kid);
    }
    return el;
  }

  const btn = (label, onclick, cls) => h('button', { class: 'act' + (cls ? ' ' + cls : ''), onclick }, label);

  // ── render ──
  function render() {
    app.textContent = '';
    const c = S.caseFile;

    if (S.setupNote) {
      app.appendChild(h('div', { class: 'alert info', text: S.setupNote }));
    }

    // case picker
    if (S.cases.length) {
      const sel = h('select', {
        class: 'case-picker',
        onchange: (e) => send({ cmd: 'selectCase', id: e.target.value })
      });
      for (const item of S.cases) {
        const opt = h('option', { value: item.id, text: '❌ ' + item.title });
        if (c && item.id === c.failure.id) opt.selected = true;
        sel.appendChild(opt);
      }
      app.appendChild(sel);
    }

    if (!c) {
      app.appendChild(h('div', { class: 'empty' },
        h('div', { class: 'big dbg-mark' },
          h('span', { class: 'bug', text: '🐞' }),
          h('span', { class: 'play', text: '▶' })
        ),
        h('div', { text: 'No failed test on the table.' }),
        h('div', { class: 'muted', text: 'Run your Playwright tests; failures show up here.' }),
        h('div', { class: 'btns empty-actions' },
          btn('🔄 Rescan Results', () => send({ cmd: 'rescan' })),
          btn('🛠️ Check Setup', () => send({ cmd: 'checkSetup' }), 'sec'))
      ));
      return;
    }

    app.appendChild(renderStepper(c));

    if (S.error) app.appendChild(h('div', { class: 'alert err', text: S.error }));

    if (S.busy) {
      app.appendChild(h('div', { class: 'card' },
        h('div', { class: 'busy' }, h('div', { class: 'spin' }), h('span', { text: S.busy.label })),
        h('div', { class: 'mono log', id: 'busylog', text: S.busy.log.join('\n') })
      ));
      return; // one thing at a time
    }

    switch (S.stage) {
      case 'diagnose': renderDiagnose(c); break;
      case 'plan': renderPlan(c); break;
      case 'fix': renderFix(c); break;
      case 'bug': renderBug(c); break;
    }
  }

  function renderStepper(c) {
    const steps = [
      { id: 'diagnose', n: '1', label: 'Root Cause', done: !!c.diagnosis, locked: false },
      { id: 'plan', n: '2', label: 'Plan Fix', done: !!c.chosenApproachId, locked: !c.diagnosis },
      { id: 'fix', n: '3', label: 'Fix Script', done: c.lastRun && c.lastRun.outcome === 'passed', locked: !c.chosenApproachId },
      { id: 'bug', n: '4', label: 'Jira Bug', done: !!c.raisedBug, locked: !c.diagnosis }
    ];
    const bar = h('div', { class: 'stepper' });
    for (const s of steps) {
      bar.appendChild(h('button', {
        class: 'step' + (S.stage === s.id ? ' active' : '') + (s.done ? ' done' : '') + (s.locked ? ' locked' : ''),
        onclick: () => { if (!s.locked) send({ cmd: 'stage', stage: s.id }); }
      }, h('span', { class: 'n', text: s.n }), h('span', { text: s.label })));
    }
    return bar;
  }

  const kv = (label, valueNode) => h('div', { class: 'kv' }, h('span', { class: 'kv-label', text: label }), valueNode);

  // ── Stage 1 ──
  function renderDiagnose(c) {
    const f = c.failure;
    app.appendChild(h('div', { class: 'card' },
      h('h3', { text: '🎭 Failed test' }),
      kv('Script Name', h('div', { style: 'font-weight:600', text: f.title })),
      kv('Error Location', h('span', {
        class: 'filelink',
        text: f.fileRelative + ':' + f.line,
        onclick: () => send({ cmd: 'openFile', file: f.file, line: f.line })
      })),
      kv('Terminal Log', h('div', { class: 'mono', text: firstLines(f.errorMessage, 5) }))
    ));

    const d = c.diagnosis;
    if (!d) {
      app.appendChild(h('div', { class: 'btns' },
        btn('🔍 Identify Root Cause', () => send({ cmd: 'diagnose' }))
      ));
      return;
    }

    const meta = {
      TEST_SCRIPT: ['🧪 Test script issue — the app looks fine', 'Suggested: fix the script (stage 3).'],
      APPLICATION: ['🐞 Genuine application bug', 'Suggested: raise a Jira bug (stage 4).'],
      FLAKINESS: ['🎲 Flaky — likely passes on retry', 'Suggested: re-run before changing anything.'],
      ENVIRONMENT: ['⚙️ Environment / configuration problem', 'Suggested: fix config, then re-run.'],
      UNCLEAR: ['❓ Verdict unclear', 'Review the evidence and pick a path yourself.']
    }[d.culprit] || ['❓', ''];

    const verdictBtns = h('div', { class: 'btns' });
    if (d.culprit === 'APPLICATION') {
      verdictBtns.append(
        btn('🐞 Raise Jira Bug →', () => send({ cmd: 'stage', stage: 'bug' })),
        btn('Plan a script change instead', () => send({ cmd: 'stage', stage: 'plan' }), 'sec'));
    } else if (d.culprit === 'FLAKINESS') {
      verdictBtns.append(
        btn('🔁 Re-run test', () => send({ cmd: 'rerun' })),
        btn('📋 Plan a fix', () => send({ cmd: 'stage', stage: 'plan' }), 'sec'));
    } else {
      verdictBtns.append(
        btn('📋 Plan the Fix →', () => send({ cmd: 'stage', stage: 'plan' })),
        btn('Raise Jira bug instead', () => send({ cmd: 'stage', stage: 'bug' }), 'sec'));
    }

    app.appendChild(h('div', { class: 'card verdict ' + d.culprit },
      h('div', { class: 'headline', text: meta[0] }),
      h('div', {}, h('span', { class: 'tag', text: d.kind }), h('span', { class: 'tag', text: d.confidence + ' confidence' })),
      h('div', { text: d.plainEnglish }),
      h('div', { class: 'muted', text: 'Why: ' + (d.reasoning || d.headline) }),
      d.evidenceQuote ? h('div', { class: 'mono', text: d.evidenceQuote }) : null,
      h('div', { class: 'muted', text: meta[1] + ' Nothing happens without your click.' }),
      verdictBtns
    ));

    if (c.lastRun) app.appendChild(renderRunResult(c));

    app.appendChild(h('div', { class: 'btns' },
      btn('Re-diagnose', () => send({ cmd: 'diagnose' }), 'sec')
    ));
  }

  // ── Stage 2 ──
  function renderPlan(c) {
    if (!c.approaches || !c.approaches.length) {
      app.appendChild(h('div', { class: 'btns' },
        btn('📋 Generate Fix Approaches', () => send({ cmd: 'plan' }))
      ));
      return;
    }
    const wrap = h('div', { class: 'card' }, h('h3', { text: 'Pick an approach' }));
    const ranks = ['Best bet', 'Alternative', 'Fallback', 'Option 4'];
    c.approaches.forEach((a, i) => {
      wrap.appendChild(h('div', {
        class: 'approach' + (c.chosenApproachId === a.id ? ' chosen' : ''),
        onclick: () => send({ cmd: 'choose', id: a.id })
      },
        h('div', { class: 'muted', text: ranks[i] || '' }),
        h('div', { class: 't', text: a.title }),
        h('div', { class: 'muted', text: a.details }),
        h('div', {},
          h('span', { class: 'tag', text: a.confidence }),
          h('span', { class: 'filelink', text: a.targetFile, onclick: (e) => { e.stopPropagation(); send({ cmd: 'openFile', file: a.targetFile, line: 1 }); } })),
        a.tradeoff ? h('div', { class: 'muted', text: 'Trade-off: ' + a.tradeoff }) : null
      ));
    });
    app.appendChild(wrap);
    app.appendChild(h('div', { class: 'btns' },
      c.chosenApproachId ? btn('⚡ Proceed to Fix →', () => send({ cmd: 'stage', stage: 'fix' })) : null,
      btn('Regenerate', () => send({ cmd: 'plan' }), 'sec')
    ));
  }

  // ── Stage 3 ──
  function renderFix(c) {
    const chosen = (c.approaches || []).find(a => a.id === c.chosenApproachId);
    if (chosen) {
      app.appendChild(h('div', { class: 'card' },
        h('h3', { text: 'Approved approach' }),
        h('div', { class: 't', style: 'font-weight:600', text: chosen.title }),
        h('div', { class: 'muted', text: chosen.details })
      ));
    }

    if (!c.patch) {
      app.appendChild(h('div', { class: 'btns' },
        btn('⚡ Generate Fix (preview only)', () => send({ cmd: 'fix' }))
      ));
      app.appendChild(h('div', { class: 'muted', text: 'The change is previewed first — your files are untouched until you approve.' }));
      return;
    }

    const card = h('div', { class: 'card' },
      h('h3', { text: 'Proposed change' }),
      h('div', { text: c.patch.explanation })
    );
    for (const e of c.patch.edits) {
      card.appendChild(h('span', { class: 'filelink', text: e.file, onclick: () => send({ cmd: 'openFile', file: e.file, line: 1 }) }));
      const block = h('div', { class: 'mono edit-block' });
      for (const line of e.search.split('\n')) block.appendChild(h('div', { class: 'del', text: '- ' + line }));
      for (const line of e.replace.split('\n')) block.appendChild(h('div', { class: 'add', text: '+ ' + line }));
      card.appendChild(block);
    }
    app.appendChild(card);

    if (!c.patchApplied) {
      app.appendChild(h('div', { class: 'btns' },
        S.hasPendingPatch ? btn('✅ Apply & Re-run', () => send({ cmd: 'apply' })) : null,
        S.hasPendingPatch ? btn('Open diff preview', () => send({ cmd: 'preview' }), 'sec') : null,
        btn('Regenerate', () => send({ cmd: 'fix' }), 'sec'),
        btn('Discard', () => send({ cmd: 'discard' }), 'danger')
      ));
    } else {
      app.appendChild(h('div', { class: 'alert ok', text: 'Fix applied to your files.' }));
    }

    if (c.lastRun) {
      app.appendChild(renderRunResult(c));
      if (c.lastRun.outcome === 'failed') {
        app.appendChild(h('div', { class: 'btns' },
          btn('Try another approach', () => send({ cmd: 'stage', stage: 'plan' }), 'sec'),
          btn('Maybe it’s an app bug → Jira', () => send({ cmd: 'stage', stage: 'bug' }), 'sec')
        ));
      }
    }
  }

  function renderRunResult(c) {
    const r = c.lastRun;
    const cls = r.outcome === 'passed' ? 'ok' : 'err';
    const label = r.outcome === 'passed' ? '✅ Test passed on re-run.' : r.outcome === 'failed' ? '❌ Test still fails.' : '⚠️ Re-run problem.';
    return h('div', {},
      h('div', { class: 'alert ' + cls, text: label }),
      h('div', { class: 'mono log', text: r.tail })
    );
  }

  // ── Stage 4 ──
  function renderBug(c) {
    if (c.raisedBug) {
      app.appendChild(h('div', { class: 'alert ok', text: '✅ Bug ' + c.raisedBug.key + ' raised in Jira.' }));
      app.appendChild(h('div', { class: 'btns' },
        btn('🔗 Open ' + c.raisedBug.key, () => send({ cmd: 'openUrl', url: c.raisedBug.url }))
      ));
      return;
    }

    if (!c.bugDraft) {
      app.appendChild(h('div', { class: 'muted', text: 'The Doctor drafts a complete bug report from the evidence. You review and edit every field; nothing reaches Jira until you approve.' }));
      app.appendChild(h('div', { class: 'btns' },
        btn('📝 Draft Bug Report', () => send({ cmd: 'draftBug' })),
        btn('Configure Jira', () => send({ cmd: 'configureJira' }), 'sec')
      ));
      return;
    }

    // Preserve user edits across re-renders; reset when a new draft arrives.
    const stamp = JSON.stringify(c.bugDraft);
    if (stamp !== bugStamp) { bugStamp = stamp; bugEdits = null; }
    const d = bugEdits || c.bugDraft;

    const field = (label, key, kind) => {
      const input = kind === 'textarea'
        ? h('textarea', { oninput: (e) => keep(key, e.target.value) })
        : h('input', { type: 'text', oninput: (e) => keep(key, e.target.value) });
      input.value = key === 'labels' ? d.labels.join(', ') : d[key];
      return h('div', { class: 'field' }, h('label', { text: label }), input);
    };
    const keep = (key, value) => {
      bugEdits = bugEdits || JSON.parse(JSON.stringify(c.bugDraft));
      if (key === 'labels') bugEdits.labels = value.split(',').map(s => s.trim()).filter(Boolean);
      else bugEdits[key] = value;
    };

    const sevSel = h('select', { onchange: (e) => keep('severity', e.target.value) });
    for (const s of ['Blocker', 'Critical', 'Major', 'Minor', 'Trivial']) {
      const o = h('option', { value: s, text: s });
      if (s === d.severity) o.selected = true;
      sevSel.appendChild(o);
    }

    const attBoxes = [];
    const attWrap = h('div', { class: 'field' }, h('label', { text: 'Attach evidence' }));
    for (const a of c.failure.attachments) {
      const cb = h('input', { type: 'checkbox' });
      cb.checked = true;
      cb.dataset.name = a.name;
      attBoxes.push(cb);
      attWrap.appendChild(h('div', { class: 'attach' }, cb, h('span', { text: '📎 ' + a.name })));
    }

    app.appendChild(h('div', { class: 'card' },
      h('h3', { text: 'Bug report — review & edit' }),
      field('Summary', 'summary'),
      field('Overview', 'overview', 'textarea'),
      field('Steps to reproduce', 'steps', 'textarea'),
      field('Expected', 'expected', 'textarea'),
      field('Actual', 'actual', 'textarea'),
      h('div', { class: 'field' }, h('label', { text: 'Severity' }), sevSel),
      field('Labels (comma-separated)', 'labels'),
      c.failure.attachments.length ? attWrap : null
    ));

    app.appendChild(h('div', { class: 'btns' },
      btn('🐞 Raise Bug in Jira', () => {
        const draft = bugEdits || c.bugDraft;
        if (!draft.summary.trim()) { S.error = 'Summary is required.'; render(); return; }
        send({ cmd: 'raiseBug', draft, attachments: attBoxes.filter(b => b.checked).map(b => b.dataset.name) });
      }),
      btn('Re-draft', () => send({ cmd: 'draftBug' }), 'sec'),
      btn('Configure Jira', () => send({ cmd: 'configureJira' }), 'sec')
    ));
    app.appendChild(h('div', { class: 'muted', text: 'You will get one final confirmation naming the Jira project before anything is created.' }));
  }

  function firstLines(s, n) {
    return (s || '').split('\n').slice(0, n).join('\n');
  }

  // ── messages from the extension ──
  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m.type === 'state') {
      S = m;
      render();
    } else if (m.type === 'log') {
      const el = document.getElementById('busylog');
      if (el) {
        el.textContent += (el.textContent ? '\n' : '') + m.line;
        el.scrollTop = el.scrollHeight;
      }
    }
  });

  send({ cmd: 'ready' });
})();
