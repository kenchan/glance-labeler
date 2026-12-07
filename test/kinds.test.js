import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { diffStatText, KINDS, kindOf, MAX_BODY_CHARS, MAX_FILES, modelInput } from '../src/kinds.js';

const repository = { name: 'o/r', description: 'A command-line tool' };
const issue = { kind: 'issue', title: 'Crash', body: 'It crashes.' };
const pull = { kind: 'pull_request', title: 'Fix crash', body: 'Fixes it.', diffStat: [{ path: 'a.js', status: 'added', additions: 1, deletions: 0 }] };

describe('KINDS', () => {
  it('asks the measured jev-labeler sentence, with the noun for the kind', () => {
    assert.equal(
      KINDS.pull_request.question('bug', 'Something is broken'),
      'A maintainer triaging this GitHub pull request would put the label "bug" on it. ' +
        'The repository describes that label as: "Something is broken".',
    );
    assert.match(KINDS.issue.question('bug', 'x'), /^A maintainer triaging this GitHub issue /);
  });

  it('knows only issues and pull requests', () => {
    assert.equal(kindOf('issue'), KINDS.issue);
    assert.throws(() => kindOf('discussion'), /Unknown kind "discussion"; expected issue or pull_request\./);
    assert.throws(() => kindOf('__proto__'), /Unknown kind/);
  });
});

describe('modelInput', () => {
  it('sends an issue as its title and body, after the repository it belongs to', () => {
    assert.deepEqual(modelInput({ repository, item: issue }), {
      repository: { name: 'o/r', description: 'A command-line tool' },
      kind: 'issue',
      title: 'Crash',
      body: 'It crashes.',
    });
  });

  it('adds the diffstat for a pull request', () => {
    assert.deepEqual(modelInput({ repository, item: pull }), {
      repository: { name: 'o/r', description: 'A command-line tool' },
      kind: 'pull_request',
      title: 'Fix crash',
      body: 'Fixes it.',
      files: 'added  a.js  +1 -0',
    });
  });

  it('trims the repository description and leaves it out when there is none', () => {
    assert.deepEqual(modelInput({ repository: { name: 'o/r', description: '  A tool \n' }, item: issue }).repository, {
      name: 'o/r',
      description: 'A tool',
    });
    for (const description of [null, undefined, '', '   ']) {
      assert.deepEqual(modelInput({ repository: { name: 'o/r', description }, item: issue }).repository, { name: 'o/r' });
    }
  });

  it('reads a missing title or body as empty', () => {
    const { title, body } = modelInput({ repository, item: { kind: 'issue', title: null } });
    assert.equal(title, '');
    assert.equal(body, '');
  });

  it('refuses an item whose shape does not match its kind', () => {
    assert.throws(() => modelInput({ repository, item: { ...pull, diffStat: undefined } }), /pull request carries a diffStat/);
    assert.throws(() => modelInput({ repository, item: { ...issue, diffStat: [] } }), /an issue carries none/);
    assert.throws(() => modelInput({ repository, item: { ...issue, kind: 'commit' } }), /Unknown kind "commit"/);
  });

  it('never leaves half a surrogate pair at the cut', () => {
    const { body } = modelInput({ repository, item: { ...issue, body: `${'x'.repeat(MAX_BODY_CHARS - 1)}😀tail` } });
    assert.ok(body.isWellFormed());
    assert.ok(body.endsWith('\n\n[truncated]'));
  });

  it('truncates a long body', () => {
    const { body } = modelInput({ repository, item: { ...pull, body: 'x'.repeat(MAX_BODY_CHARS + 1) } });
    assert.equal(body, `${'x'.repeat(MAX_BODY_CHARS)}\n\n[truncated]`);
  });
});

describe('diffStatText', () => {
  const file = (i) => ({ path: `f${i}.js`, status: 'modified', additions: i, deletions: 1 });

  it('writes one line per file', () => {
    assert.equal(
      diffStatText([
        { path: 'README.md', status: 'modified', additions: 12, deletions: 3 },
        { path: 'a b.txt', status: 'removed', additions: 0, deletions: 7 },
      ]),
      'modified  README.md  +12 -3\nremoved  a b.txt  +0 -7',
    );
  });

  it('stops at the cap and counts the rest', () => {
    const lines = diffStatText(Array.from({ length: 250 }, (_, i) => file(i))).split('\n');
    assert.equal(lines.length, MAX_FILES + 1);
    assert.equal(lines.at(-2), 'modified  f99.js  +99 -1');
    assert.equal(lines.at(-1), 'and 150 more files');
  });

  it('adds no overflow line when everything fits', () => {
    assert.equal(diffStatText(Array.from({ length: MAX_FILES }, (_, i) => file(i))).split('\n').length, MAX_FILES);
    assert.equal(diffStatText([]), '');
  });
});
