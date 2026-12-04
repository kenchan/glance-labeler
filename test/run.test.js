import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { escapeCommand, main, parseBoolean, parseList, parseThreshold, run, toSubject } from '../src/run.js';

const API = 'https://api.github.test';
const DECISIONS = 'https://api.openai.com/v1/decisions';

const labels = [
  { name: 'bug', description: 'Something is broken' },
  { name: 'docs', description: 'Documentation only' },
  { name: 'needs-triage', description: 'Not looked at yet' },
  { name: 'meta', description: null },
];

const issue = { number: 12, title: 'Crash', body: 'It crashes on start.', labels: [{ name: 'needs-triage' }] };

const prFiles = [
  { filename: 'README.md', status: 'modified', additions: 12, deletions: 3, patch: '@@ secret diff @@' },
  { filename: 'src/new.js', status: 'added', additions: 40, deletions: 0 },
];

function fakeFetch({ repoLabels = labels, answers, issueResponse = issue, pullResponse, files = prFiles } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ method, url, body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers });
    const reply = (body) => new Response(JSON.stringify(body), { status: 200 });
    if (url === DECISIONS) {
      return reply({ model: 'gpt-6-luna', answers: answers ?? [{ type: 'predicate', name: 'l0', probability: 0.97 }, { type: 'predicate', name: 'l1', probability: 0.1 }] });
    }
    const page = Number(new URL(url).searchParams.get('page') ?? 1);
    if (url.startsWith(`${API}/repos/o/r/labels`)) return reply(repoLabels.slice((page - 1) * 100, page * 100));
    if (url === `${API}/repos/o/r/issues/${issueResponse.number}` && method === 'GET') return reply(issueResponse);
    if (pullResponse && url === `${API}/repos/o/r/pulls/${pullResponse.number}`) return reply(pullResponse);
    if (url.match(/\/pulls\/\d+\/files\?per_page=100$/)) return reply(files);
    if (url.endsWith('/labels') && method === 'POST') return reply([]);
    return new Response('not found', { status: 404 });
  };
  return { calls, fetch };
}

async function setup({ event = { issue }, eventName = 'issues', inputs = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'glance-'));
  const files = { event: join(dir, 'event.json'), summary: join(dir, 'summary.md'), output: join(dir, 'output') };
  await writeFile(files.event, JSON.stringify(event));
  await writeFile(files.summary, '');
  await writeFile(files.output, '');
  const env = {
    GITHUB_API_URL: API,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_EVENT_NAME: eventName,
    GITHUB_EVENT_PATH: files.event,
    GITHUB_STEP_SUMMARY: files.summary,
    GITHUB_OUTPUT: files.output,
    'INPUT_API-KEY': 'sk-test',
    'INPUT_GITHUB-TOKEN': 'ghs-test',
  };
  for (const [name, value] of Object.entries(inputs)) env[`INPUT_${name.toUpperCase()}`] = value;
  const logs = [];
  return { env, files, logs, log: (line) => logs.push(line) };
}

const posts = (calls) => calls.filter((call) => call.method === 'POST' && call.url.startsWith(API));

describe('input parsing', () => {
  it('parses threshold, booleans and lists', () => {
    assert.equal(parseThreshold(''), 0.8);
    assert.equal(parseThreshold('1'), 1);
    assert.throws(() => parseThreshold('1.5'), /between zero and one/);
    assert.throws(() => parseThreshold('high'), /between zero and one/);
    assert.equal(parseBoolean(''), false);
    assert.equal(parseBoolean('TRUE'), true);
    assert.throws(() => parseBoolean('maybe'), /Expected/);
    assert.deepEqual(parseList('a, b\n\nc d\n'), ['a', 'b', 'c d']);
  });

  it('tells a pull request from an issue in both payload shapes', () => {
    assert.equal(toSubject({ number: 1, head: {}, labels: [] }).kind, 'pull_request');
    assert.equal(toSubject({ number: 1, pull_request: {}, labels: [] }).kind, 'pull_request');
    assert.deepEqual(toSubject({ number: 1, title: null, body: null }), {
      kind: 'issue',
      number: 1,
      title: '',
      body: '',
      labels: [],
    });
  });
});

describe('run', () => {
  it('labels the issue from the event and records the evidence', async () => {
    const { env, files, logs, log } = await setup();
    const { calls, fetch } = fakeFetch();

    await run({ env, fetch, log });

    const decision = calls.find((call) => call.url === DECISIONS);
    assert.equal(calls.some((call) => call.url.includes('/pulls/')), false, 'an issue has no file list');
    assert.equal(decision.headers.authorization, 'Bearer sk-test');
    assert.deepEqual(decision.body.input[0].content[0].data, { kind: 'issue', title: 'Crash', body: 'It crashes on start.' });
    assert.deepEqual(
      decision.body.questions.map((question) => question.name),
      ['l0', 'l1'],
      'needs-triage is already present and meta has no description',
    );
    assert.equal(calls.find((call) => call.url.includes('/labels?')).headers.authorization, 'Bearer ghs-test');
    assert.deepEqual(posts(calls), [
      { method: 'POST', url: `${API}/repos/o/r/issues/12/labels`, body: { labels: ['bug'] }, headers: posts(calls)[0].headers },
    ]);
    assert.equal(logs[0], '::add-mask::sk-test');
    assert.equal(
      await readFile(files.output, 'utf8'),
      'labels=["bug"]\nprobabilities={"bug":0.97,"docs":0.1}\nmodel=gpt-6-luna\n',
    );
    assert.match(await readFile(files.summary, 'utf8'), /\| `bug` \| 0\.97 \| applied \|/);
  });

  it('applies nothing in a dry run but still reports', async () => {
    const { env, files, log } = await setup({ inputs: { 'dry-run': 'true' } });
    const { calls, fetch } = fakeFetch();

    await run({ env, fetch, log });

    assert.deepEqual(posts(calls), []);
    assert.match(await readFile(files.output, 'utf8'), /^labels=\["bug"\]$/m);
    assert.match(await readFile(files.summary, 'utf8'), /Would apply: `bug`/);
  });

  it('honours threshold and exclude-labels', async () => {
    const { env, log } = await setup({ inputs: { threshold: '0.05', 'exclude-labels': 'bug' } });
    const { calls, fetch } = fakeFetch({ answers: [{ type: 'predicate', name: 'l0', probability: 0.1 }] });

    const result = await run({ env, fetch, log });

    assert.deepEqual(calls.find((call) => call.url === DECISIONS).body.questions.length, 1);
    assert.deepEqual(result.applied, ['docs']);
  });

  it('fetches the issue named by issue-number, for workflow_dispatch', async () => {
    const { env, log } = await setup({ event: { inputs: { issue: '34' } }, eventName: 'workflow_dispatch', inputs: { 'issue-number': '34' } });
    const { calls, fetch } = fakeFetch({
      issueResponse: { ...issue, number: 34, pull_request: {} },
      pullResponse: { ...issue, number: 34, head: {}, changed_files: 102 },
    });

    const result = await run({ env, fetch, log });

    assert.equal(result.subject.kind, 'pull_request');
    assert.equal(
      calls.find((call) => call.url === DECISIONS).body.input[0].content[0].data.files,
      'modified  README.md  +12 -3\nadded  src/new.js  +40 -0\nand 100 more files',
      'the total comes from the pull request, which the issues API does not report',
    );
    assert.match(calls.find((call) => call.url === DECISIONS).body.questions[0].instructions, /GitHub pull request/);
    assert.equal(posts(calls)[0].url, `${API}/repos/o/r/issues/34/labels`);
  });

  it('labels a pull request from a pull_request_target event', async () => {
    const pull = { number: 5, title: 'Fix typo', body: '', labels: [], head: { sha: 'abc' }, changed_files: 2 };
    const { env, log } = await setup({ event: { pull_request: pull }, eventName: 'pull_request_target' });
    const { calls, fetch } = fakeFetch();

    await run({ env, fetch, log });

    assert.ok(calls.some((call) => call.url === `${API}/repos/o/r/pulls/5/files?per_page=100`));
    const sent = calls.find((call) => call.url === DECISIONS);
    assert.deepEqual(sent.body.input[0].content[0].data, {
      kind: 'pull_request',
      title: 'Fix typo',
      body: '',
      files: 'modified  README.md  +12 -3\nadded  src/new.js  +40 -0',
    });
    assert.equal(posts(calls)[0].url, `${API}/repos/o/r/issues/5/labels`);
  });

  it('reads every page of labels', async () => {
    const many = Array.from({ length: 150 }, (_, i) => ({ name: `label-${i}`, description: `Label ${i}` }));
    const { env, log } = await setup();
    const { calls, fetch } = fakeFetch({ repoLabels: many, answers: [] });

    await run({ env, fetch, log });

    assert.equal(calls.filter((call) => call.url.includes('/labels?')).length, 2);
    assert.equal(calls.find((call) => call.url === DECISIONS).body.questions.length, 150);
  });

  it('skips the decision API when no label is described', async () => {
    const { env, files, log } = await setup();
    const { calls, fetch } = fakeFetch({ repoLabels: [{ name: 'meta', description: '' }] });

    const result = await run({ env, fetch, log });

    assert.equal(calls.some((call) => call.url === DECISIONS), false);
    assert.deepEqual(result.applied, []);
    assert.match(await readFile(files.summary, 'utf8'), /\| `meta` \| — \| no description \|/);
  });

  it('speaks the Jev format when the endpoint is Jev', async () => {
    const { env, log } = await setup({ inputs: { endpoint: 'https://api.typesafe.ai/v1/systemone', model: 'jev-1.13.0' } });
    const calls = [];
    const fetch = async (url, init = {}) => {
      calls.push({ url, body: init.body && JSON.parse(init.body) });
      if (url.startsWith('https://api.typesafe.ai')) {
        return new Response(JSON.stringify({ model: 'jev-1.13.0', answers: { l1: { type: 'noul', noul: 0.85 } } }));
      }
      return fakeFetch().fetch(url, init);
    };

    const result = await run({ env, fetch, log });

    assert.equal(calls.find((call) => call.url.includes('typesafe')).body.model, 'jev-1.13.0');
    assert.deepEqual(result.applied, ['docs']);
  });

  it('never lets a label name or API text start a workflow command', async () => {
    const { env, logs, log } = await setup();
    const { fetch } = fakeFetch({ repoLabels: [{ name: 'x\n::warning::pwned', description: 'd' }] });

    await run({ env, fetch, log });

    assert.ok(logs.every((line) => !line.includes('\n')));
    assert.ok(logs.slice(1).every((line) => !line.startsWith('::')));
    assert.equal(escapeCommand('a%b\r\n::c'), 'a%25b%0D%0A::c');
  });
});

describe('main', () => {
  it('turns a failure into an escaped error annotation and a failing exit code', async () => {
    const { env, logs, log } = await setup({ event: { action: 'created' }, eventName: 'schedule' });
    const { fetch } = fakeFetch();

    await main({ env, fetch, log });

    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
    assert.equal(logs.at(-1), '::error::The `schedule` event carries no issue or pull request. Set `issue-number` to choose one.');
  });

  it('escapes an API error body that tries to start a workflow command', async () => {
    const { env, logs, log } = await setup();
    const { fetch: github } = fakeFetch();
    const fetch = async (url, init) =>
      url === DECISIONS ? new Response('bad\n::warning::pwned', { status: 400 }) : github(url, init);

    await main({ env, fetch, log });

    process.exitCode = 0;
    assert.equal(logs.at(-1), `::error::${DECISIONS} returned 400: bad%0A::warning::pwned`);
  });

  it('rejects an endpoint of unknown format before any request', async () => {
    const { env, logs, log } = await setup({ inputs: { endpoint: 'https://api.openai.com/v1' } });
    const { calls, fetch } = fakeFetch();

    await main({ env, fetch, log });

    process.exitCode = 0;
    assert.deepEqual(calls, []);
    assert.match(logs.at(-1), /^::error::`endpoint` must end in \/decisions/);
  });

  it('rejects a malformed issue-number before any request', async () => {
    const { env, logs, log } = await setup({ inputs: { 'issue-number': '1; rm -rf /' } });
    const { calls, fetch } = fakeFetch();

    await main({ env, fetch, log });

    process.exitCode = 0;
    assert.deepEqual(calls, []);
    assert.match(logs.at(-1), /^::error::`issue-number` must be a positive whole number/);
  });
});

describe('the action entry point', () => {
  it('runs as the runner runs it, against local fakes of both APIs', async () => {
    const requests = [];
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      requests.push({ method: req.method, url: req.url, body: body && JSON.parse(body), agent: req.headers['user-agent'] });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/decisions') {
        return res.end(JSON.stringify({ model: 'gpt-6-luna', answers: [{ type: 'predicate', name: 'l0', probability: 0.9 }] }));
      }
      if (req.url.startsWith('/repos/o/r/labels')) return res.end(JSON.stringify(labels));
      res.end('[]');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
      const { env, files } = await setup({ inputs: { endpoint: `${base}/v1/decisions` } });
      const { stdout } = await promisify(execFile)(process.execPath, ['src/index.js'], {
        env: { PATH: process.env.PATH, ...env, GITHUB_API_URL: base },
      });

      assert.match(stdout, /^"bug": 0\.90 \(applied\)$/m);
      assert.deepEqual(requests.at(-1), { method: 'POST', url: '/repos/o/r/issues/12/labels', body: { labels: ['bug'] }, agent: 'glance-labeler' });
      assert.ok(requests.every((request) => request.agent), 'GitHub rejects requests without a User-Agent');
      assert.match(await readFile(files.output, 'utf8'), /^labels=\["bug"\]$/m);
    } finally {
      server.close();
    }
  });
});
