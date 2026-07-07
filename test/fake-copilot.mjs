#!/usr/bin/env node
// A stand-in for the GitHub Copilot CLI, used by the test suites.
// Behaviour is selected with the FAKE_COPILOT env var.
// Mirrors the real CLI's programmatic surface that the extension relies on:
//   fake -p "<driver text>" [--add-dir <dir>] [--model <m>] / fake --version

import fs from 'node:fs';

const args = process.argv.slice(2);

if (args.includes('--version')) {
  console.log('fake-copilot 9.9.9');
  process.exit(0);
}

const mode = process.env.FAKE_COPILOT || 'diagnose';
const pIdx = args.indexOf('-p');
const driver = pIdx >= 0 ? args[pIdx + 1] ?? '' : '';

// File prompt mode: the driver names a task file — read it like the real CLI would.
let task = driver;
const fileMatch = driver.match(/Read the file (\S+) /);
if (fileMatch && fs.existsSync(fileMatch[1])) {
  task = fs.readFileSync(fileMatch[1], 'utf-8');
}

const die = (msg, code) => { console.error(msg); process.exit(code); };

switch (mode) {
  case 'fail':
    die('authentication required: run `copilot` and sign in', 3);
    break;

  case 'empty':
    process.exit(0);
    break;

  case 'slow':
    setTimeout(() => process.exit(0), 10_000);
    break;

  case 'echo-task':
    // Lets tests assert exactly what prompt the adapter delivered.
    console.log(task);
    process.exit(0);
    break;

  case 'diagnose': {
    if (!task.includes('FAILED TEST')) die('task did not contain failure evidence', 4);
    const j = {
      kind: 'ASSERTION',
      culprit: /received:?\s*90/i.test(task) ? 'APPLICATION' : 'TEST_SCRIPT',
      confidence: 'HIGH',
      headline: 'The checkout API returns 90 instead of the discounted 100.',
      plainEnglish: 'The app shows the wrong total price. The test noticed the mismatch — this is a real product bug, not a broken test.',
      reasoning: 'The page rendered correctly and the selector matched; only the value differs.',
      evidenceQuote: 'Expected: 100 / Received: 90',
      suggestedNext: 'bug'
    };
    console.log('Sure! Here is my analysis:\n```json\n' + JSON.stringify(j, null, 2) + '\n```');
    process.exit(0);
    break;
  }

  case 'plan': {
    const j = {
      approaches: [
        { id: 'a1', title: 'Wait for the totals API before asserting', details: 'Add expect.poll on the total', targetFile: 'tests/example.spec.ts', confidence: 'HIGH', tradeoff: 'Slightly slower test' },
        { id: 'a2', title: 'Assert on the API response instead', details: 'Intercept and assert the payload', targetFile: 'tests/example.spec.ts', confidence: 'MEDIUM', tradeoff: 'Less end-to-end' }
      ]
    };
    console.log(JSON.stringify(j));
    process.exit(0);
    break;
  }

  case 'fix':
    console.log(`WHAT: Use the corrected link name.

<<<<<<< SEARCH tests/example.spec.ts
  await page.getByRole('link', { name: 'Get startedd' }).click();
=======
  await page.getByRole('link', { name: 'Get started' }).click();
>>>>>>> REPLACE`);
    process.exit(0);
    break;

  case 'bug': {
    const j = {
      summary: 'Checkout total is 90 instead of 100 for discounted items',
      overview: 'Automated Playwright test caught a wrong order total.',
      steps: '1. Add a discounted item to the cart\n2. Open the cart page',
      expected: 'Total shows 100',
      actual: 'Total shows 90',
      severity: 'Critical',
      labels: ['automated-test', 'checkout']
    };
    console.log('Here you go:\n' + JSON.stringify(j));
    process.exit(0);
    break;
  }

  default:
    die(`unknown FAKE_COPILOT mode: ${mode}`, 5);
}
