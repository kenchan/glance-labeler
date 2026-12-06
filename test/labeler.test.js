import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decide, fileList, instructions, matcher, MAX_BODY_CHARS, MAX_FILES, modelInput, plan, STATUS, summary } from '../src/labeler.js';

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
    const result = plan(repoLabels, subject, { excludes: ['WONTFIX'] });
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

describe('plan with only-labels and prefixes', () => {
  const repoLabels = [
    { name: 'kind/bug', description: 'Broken' },
    { name: 'kind/feature', description: 'New' },
    { name: 'priority/critical-urgent', description: 'Now' },
    { name: 'lgtm', description: 'Looks good' },
    { name: 'kind/meta', description: null },
  ];
  const fresh = { ...subject, labels: [] };

  it('asks only about the labels only-labels names', () => {
    const result = plan(repoLabels, fresh, { only: ['kind/*'] });
    assert.deepEqual(
      result.questions.map(({ label }) => label),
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
    const result = plan(repoLabels, fresh, { excludes: ['priority/*', 'LGTM'] });
    assert.deepEqual(
      result.questions.map(({ label }) => label),
      ['kind/bug', 'kind/feature'],
    );
    assert.equal(result.skipped.filter(({ status }) => status === STATUS.excluded).length, 2);
  });

  it('still skips labels already present, even when only-labels names them', () => {
    const result = plan(repoLabels, { ...subject, labels: ['kind/bug'] }, { only: ['kind/*'] });
    assert.deepEqual(result.skipped[0], { label: 'kind/bug', probability: null, status: STATUS.present });
  });
});

describe('modelInput', () => {
  const repository = { name: 'o/r', description: 'A command-line tool' };

  it('keeps title and body apart, after the repository they belong to', () => {
    assert.deepEqual(modelInput(subject, repository), {
      repository: { name: 'o/r', description: 'A command-line tool' },
      kind: 'issue',
      title: 'Crash',
      body: 'It crashes.',
    });
  });

  it('trims the repository description and leaves it out when there is none', () => {
    assert.deepEqual(modelInput(subject, { name: 'o/r', description: '  A tool \n' }).repository, { name: 'o/r', description: 'A tool' });
    for (const description of [null, undefined, '', '   ']) {
      assert.deepEqual(modelInput(subject, { name: 'o/r', description }).repository, { name: 'o/r' });
    }
  });

  it('adds the file list for a pull request', () => {
    assert.deepEqual(modelInput({ ...subject, kind: 'pull_request', files: 'added  a.js  +1 -0' }, repository), {
      repository: { name: 'o/r', description: 'A command-line tool' },
      kind: 'pull_request',
      title: 'Crash',
      body: 'It crashes.',
      files: 'added  a.js  +1 -0',
    });
  });

  it('never leaves half a surrogate pair at the cut', () => {
    const { body } = modelInput({ ...subject, body: `${'x'.repeat(MAX_BODY_CHARS - 1)}😀tail` }, repository);
    assert.ok(body.isWellFormed());
    assert.ok(body.endsWith('\n\n[truncated]'));
  });

  it('truncates a long body', () => {
    const { body } = modelInput({ ...subject, body: 'x'.repeat(MAX_BODY_CHARS + 1) }, repository);
    assert.equal(body, `${'x'.repeat(MAX_BODY_CHARS)}\n\n[truncated]`);
  });
});

describe('fileList', () => {
  const file = (i) => ({ filename: `f${i}.js`, status: 'modified', additions: i, deletions: 1, patch: 'diff' });

  it('writes one diffstat line per file, without the patch', () => {
    assert.equal(
      fileList([{ filename: 'README.md', status: 'modified', additions: 12, deletions: 3, patch: '+x' }, { filename: 'a b.txt', status: 'removed', additions: 0, deletions: 7 }]),
      'modified  README.md  +12 -3\nremoved  a b.txt  +0 -7',
    );
  });

  it('stops at the cap and counts the rest from the total', () => {
    const lines = fileList(Array.from({ length: MAX_FILES }, (_, i) => file(i)), 250).split('\n');
    assert.equal(lines.length, MAX_FILES + 1);
    assert.equal(lines.at(-2), 'modified  f99.js  +99 -1');
    assert.equal(lines.at(-1), 'and 150 more files');
  });

  it('adds no overflow line when everything fits', () => {
    assert.equal(fileList([file(1)], 1), 'modified  f1.js  +1 -1');
    assert.equal(fileList([]), '');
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
