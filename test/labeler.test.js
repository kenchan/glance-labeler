import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decide, matcher, selectCandidates, selection, STATUS, summary } from '../src/labeler.js';

const subject = { kind: 'issue', number: 7 };

describe('selectCandidates', () => {
  const repoLabels = [
    { name: 'bug', description: 'Something is broken' },
    { name: 'needs-triage', description: 'Not looked at yet' },
    { name: 'wontfix', description: 'Will not be worked on' },
    { name: 'good first issue', description: null },
    { name: 'blank', description: '   ' },
    { name: 'docs', description: ' Documentation only ' },
  ];

  it('keeps described labels that are neither present nor excluded, with trimmed descriptions', () => {
    const result = selectCandidates(repoLabels, { excludes: ['WONTFIX'], currentLabels: ['Needs-Triage'] });
    assert.deepEqual(result.candidates, [
      { name: 'bug', description: 'Something is broken' },
      { name: 'docs', description: 'Documentation only' },
    ]);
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

describe('matcher', () => {
  it('matches names case-insensitively, and a trailing * as a prefix only', () => {
    const matches = matcher(['Bug', 'kind/*', 'A-*']);
    assert.ok(matches('bug'));
    assert.ok(matches('kind/feature'));
    assert.ok(matches('KIND/'));
    assert.ok(matches('a-docs'));
    assert.ok(!matches('bugfix'), 'no * means an exact name');
    assert.ok(!matches('sig/kind/x'), 'a prefix, not a substring');
  });

  it('treats any other wildcard character literally', () => {
    const matches = matcher(['k*nd', 'area/?']);
    assert.ok(matches('k*nd'));
    assert.ok(!matches('kind'));
    assert.ok(matches('area/?'));
    assert.ok(!matches('area/x'));
    assert.ok(matcher(['*'])('anything'), 'a lone * is the empty prefix');
  });

  it('matches nothing when empty', () => {
    assert.ok(!matcher([])('bug'));
  });
});

describe('selectCandidates with only-labels and prefixes', () => {
  const repoLabels = [
    { name: 'kind/bug', description: 'Broken' },
    { name: 'kind/feature', description: 'New' },
    { name: 'priority/critical-urgent', description: 'Now' },
    { name: 'lgtm', description: 'Looks good' },
    { name: 'kind/meta', description: null },
  ];

  it('asks only about the labels only-labels names', () => {
    const result = selectCandidates(repoLabels, { only: ['kind/*'] });
    assert.deepEqual(
      result.candidates.map(({ name }) => name),
      ['kind/bug', 'kind/feature'],
    );
    assert.deepEqual(
      result.skipped.map(({ label, status }) => [label, status]),
      [
        ['priority/critical-urgent', STATUS.notOnly],
        ['lgtm', STATUS.notOnly],
        ['kind/meta', STATUS.undescribed],
      ],
    );
  });

  it('excludes by prefix', () => {
    const result = selectCandidates(repoLabels, { excludes: ['priority/*', 'LGTM'] });
    assert.deepEqual(
      result.candidates.map(({ name }) => name),
      ['kind/bug', 'kind/feature'],
    );
    assert.equal(result.skipped.filter(({ status }) => status === STATUS.excluded).length, 2);
  });

  it('still skips labels already present, even when only-labels names them', () => {
    const result = selectCandidates(repoLabels, { only: ['kind/*'], currentLabels: ['kind/bug'] });
    assert.deepEqual(result.skipped[0], { label: 'kind/bug', probability: null, status: STATUS.present });
  });

  it('refuses only-labels together with exclude-labels', () => {
    assert.throws(() => selectCandidates(repoLabels, { only: ['kind/*'], excludes: ['lgtm'] }), /cannot be used together/);
    assert.throws(() => selection({ only: ['a'], excludes: ['b'] }), /cannot be used together/);
    assert.doesNotThrow(() => selection({ only: [], excludes: ['b'] }));
  });
});

describe('decide', () => {
  const questions = [
    { id: 'l0', label: 'bug' },
    { id: 'l1', label: 'docs' },
    { id: 'l2', label: 'question' },
  ];

  it('keeps the probabilities map free of prototype tricks', () => {
    const result = decide([{ id: 'l0', label: '__proto__' }], { l0: 0.9 }, 0.5);
    assert.deepEqual(Object.keys(result.probabilities), ['__proto__']);
    assert.equal(JSON.stringify(result.probabilities), '{"__proto__":0.9}');
  });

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
        '| `bug` | 0.900 | applied |',
        '| `docs` | 0.100 | below threshold |',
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
