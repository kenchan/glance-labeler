import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decide, instructions, MAX_BODY_CHARS, modelInput, plan, STATUS, summary } from '../src/labeler.js';

const subject = { kind: 'issue', number: 7, title: 'Crash', body: 'It crashes.', labels: ['Needs-Triage'] };

describe('instructions', () => {
  it('asks the measured jev-labeler sentence, with the noun for the kind', () => {
    assert.equal(
      instructions('pull_request', 'bug', 'Something is broken'),
      'A maintainer triaging this GitHub pull request would put the label "bug" on it. ' +
        'The repository describes that label as: "Something is broken".',
    );
  });
});

describe('plan', () => {
  const repoLabels = [
    { name: 'bug', description: 'Something is broken' },
    { name: 'needs-triage', description: 'Not looked at yet' },
    { name: 'wontfix', description: 'Will not be worked on' },
    { name: 'good first issue', description: null },
    { name: 'blank', description: '   ' },
    { name: 'docs', description: ' Documentation only ' },
  ];

  it('asks only about described labels that are neither present nor excluded', () => {
    const result = plan(repoLabels, subject, ['WONTFIX']);
    assert.deepEqual(
      result.questions.map(({ id, label }) => [id, label]),
      [
        ['l0', 'bug'],
        ['l1', 'docs'],
      ],
    );
    assert.match(result.questions[1].instructions, /as: "Documentation only"\.$/);
    assert.deepEqual(
      result.skipped.map(({ label, status }) => [label, status]),
      [
        ['needs-triage', STATUS.present],
        ['wontfix', STATUS.excluded],
        ['good first issue', STATUS.undescribed],
        ['blank', STATUS.undescribed],
      ],
    );
  });
});

describe('modelInput', () => {
  it('keeps title and body apart', () => {
    assert.deepEqual(modelInput(subject), { kind: 'issue', title: 'Crash', body: 'It crashes.' });
  });

  it('truncates a long body', () => {
    const { body } = modelInput({ ...subject, body: 'x'.repeat(MAX_BODY_CHARS + 1) });
    assert.equal(body, `${'x'.repeat(MAX_BODY_CHARS)}\n\n[truncated]`);
  });
});

describe('decide', () => {
  const questions = [
    { id: 'l0', label: 'bug' },
    { id: 'l1', label: 'docs' },
    { id: 'l2', label: 'question' },
  ];

  it('applies labels at or above the threshold and marks missing answers', () => {
    const result = decide(questions, { l0: 0.8, l1: 0.79 }, 0.8);
    assert.deepEqual(result.applied, ['bug']);
    assert.deepEqual(result.probabilities, { bug: 0.8, docs: 0.79 });
    assert.deepEqual(
      result.rows.map(({ label, status }) => [label, status]),
      [
        ['bug', STATUS.applied],
        ['docs', STATUS.below],
        ['question', STATUS.noAnswer],
      ],
    );
  });
});

describe('summary', () => {
  const rows = [
    { label: 'docs', probability: 0.1, status: STATUS.below },
    { label: 'a|b', probability: null, status: STATUS.undescribed },
    { label: 'bug', probability: 0.9, status: STATUS.applied },
  ];

  it('lists rows by probability and escapes pipes', () => {
    const text = summary({ subject, model: 'gpt-6-luna', threshold: 0.8, dryRun: false, applied: ['bug'], rows });
    assert.equal(
      text,
      [
        '## Glance Labeler',
        '',
        'Issue #7 · model `gpt-6-luna` · threshold 0.8',
        '',
        'Applied: `bug`.',
        '',
        '| Label | Probability | Result |',
        '| --- | --- | --- |',
        '| `bug` | 0.90 | applied |',
        '| `docs` | 0.10 | below threshold |',
        '| `a\\|b` | — | no description |',
        '',
      ].join('\n'),
    );
  });

  it('says nothing was applied in a dry run', () => {
    const text = summary({ subject, model: 'm', threshold: 0.8, dryRun: true, applied: [], rows: [] });
    assert.match(text, /^## Glance Labeler \(dry run\)$/m);
    assert.match(text, /^Dry run: nothing was applied\. Would apply: nothing\.$/m);
  });
});
