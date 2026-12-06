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

const twoAnswers = [
  { type: 'predicate', name: 'l0', probability: 0.97 },
  { type: 'predicate', name: 'l1', probability: 0.1 },
];

const repo = { full_name: 'o/r', description: 'Labels issues from label descriptions' };

function fakeFetch({ repoResponse = repo, repoLabels = labels, answers = twoAnswers, model = 'gpt-6-luna', issueResponse = issue, pullResponse, files = prFiles, addStatus = 200 } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ method, url, body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers, init });
    const reply = (body) => new Response(JSON.stringify(body), { status: 200 });
    if (url === DECISIONS) return reply({ model, answers });
    const page = Number(new URL(url).searchParams.get('page') ?? 1);
    if (url === `${API}/repos/o/r`) return reply(repoResponse);
    if (url.startsWith(`${API}/repos/o/r/labels`)) return reply(repoLabels.slice((page - 1) * 100, page * 100));
    if (url === `${API}/repos/o/r/issues/${issueResponse.number}` && method === 'GET') return reply(issueResponse);
    if (pullResponse && url === `${API}/repos/o/r/pulls/${pullResponse.number}`) return reply(pullResponse);
    if (url.match(/\/pulls\/\d+\/files\?per_page=100$/)) return reply(files);
    if (url.endsWith('/labels') && method === 'POST') return new Response('[]', { status: addStatus });
    return new Response('not found', { status: 404 });
  };
  return { calls, fetch };
}

// The runner fills every input from action.yml's defaults; so do the tests, which keeps the two in step.
const manifest = await readFile(new URL('../action.yml', import.meta.url), 'utf8');
const defaults = Object.fromEntries(
  [...manifest.matchAll(/^ {2}([a-z-]+):\n(?: {4}.*\n)*? {4}default: (.*)$/gm)].map(([, name, value]) => [
    name,
    value.replace(/^'(.*)'$/, '$1'),
  ]),
);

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
  };
  // Most tests fake the OpenAI format, so they name its endpoint; the default endpoint has a test of its own.
  const given = { ...defaults, endpoint: DECISIONS, 'api-key': 'sk-test', 'github-token': 'ghs-test', ...inputs };
  for (const [name, value] of Object.entries(given)) {
    env[`INPUT_${name.toUpperCase()}`] = value;
  }
  const logs = [];
  return { env, files, logs, log: (line) => logs.push(line) };
}

const posts = (calls) => calls.filter((call) => call.method === 'POST' && call.url.startsWith(API));

async function failing(options) {
  await main(options);
  const code = process.exitCode;
  process.exitCode = 0;
  return code;
}

describe('input parsing', () => {
  it('parses threshold, booleans and lists', () => {
    assert.equal(parseThreshold('0.8'), 0.8);
    assert.equal(parseThreshold('1'), 1);
    assert.throws(() => parseThreshold(''), /between zero and one/);
    assert.throws(() => parseThreshold('1.5'), /between zero and one/);
    assert.throws(() => parseThreshold('high'), /between zero and one/);
    assert.equal(parseBoolean('false', 'dry-run'), false);
    assert.equal(parseBoolean('true', 'dry-run'), true);
    assert.throws(() => parseBoolean('yes', 'dry-run'), /`dry-run` must be "true" or "false"/);
    assert.deepEqual(parseList('a, b\n\nc d\n'), ['a', 'b', 'c d']);
  });

  it('tells a pull request by its head', () => {
    assert.equal(toSubject({ number: 1, head: {}, labels: [] }).kind, 'pull_request');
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
    assert.deepEqual(decision.body.input[0].content[0].data, {
      repository: { name: 'o/r', description: 'Labels issues from label descriptions' },
      kind: 'issue',
      title: 'Crash',
      body: 'It crashes on start.',
    });
    assert.deepEqual(
      decision.body.questions.map((question) => question.name),
      ['l0', 'l1'],
      'needs-triage is already present and meta has no description',
    );
    assert.equal(decision.init.redirect, 'error');
    assert.ok(calls.every((call) => call.init.signal instanceof AbortSignal), 'every request has a timeout');
    assert.ok(calls.every((call) => call.headers['user-agent'] === 'glance-labeler'));
    assert.ok(
      calls.filter((call) => call.url.startsWith(API)).every((call) => call.headers.authorization === 'Bearer ghs-test'),
      'GitHub gets the github-token, never the api-key',
    );
    assert.deepEqual(
      posts(calls).map(({ url, body }) => ({ url, body })),
      [{ url: `${API}/repos/o/r/issues/12/labels`, body: { labels: ['bug'] } }],
    );
    assert.equal(logs[0], '::add-mask::sk-test');
    assert.equal(
      await readFile(files.output, 'utf8'),
      'labels=["bug"]\nprobabilities={"bug":0.97,"docs":0.1}\nmodel=gpt-6-luna\n',
    );
    assert.match(await readFile(files.summary, 'utf8'), /\| `bug` \| 0\.970 \| applied \|/);
  });

  it('applies nothing in a dry run but still reports', async () => {
    const { env, files, logs, log } = await setup({ inputs: { 'dry-run': 'true' } });
    const { calls, fetch } = fakeFetch();

    await run({ env, fetch, log });

    assert.deepEqual(posts(calls), []);
    assert.match(await readFile(files.output, 'utf8'), /^labels=\["bug"\]$/m);
    const text = await readFile(files.summary, 'utf8');
    assert.ok(logs.includes('"bug": 0.970 (would apply)'), 'the log agrees with the summary');
    assert.ok(!logs.some((line) => line.includes('(applied)')));
    assert.match(text, /Would apply: `bug`/);
    assert.match(text, /\| `bug` \| 0\.970 \| would apply \|/);
  });

  it('asks only about only-labels', async () => {
    const { env, files, log } = await setup({ inputs: { 'only-labels': 'Doc*' } });
    const { calls, fetch } = fakeFetch({ answers: [{ type: 'predicate', name: 'l0', probability: 0.9 }] });

    const result = await run({ env, fetch, log });

    assert.deepEqual(
      calls.find((call) => call.url === DECISIONS).body.questions.map((question) => question.instructions.match(/"([^"]+)"/)[1]),
      ['docs'],
    );
    assert.deepEqual(result.applied, ['docs']);
    assert.match(await readFile(files.summary, 'utf8'), /\| `bug` \| — \| not in only-labels \|/);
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
      repository: { name: 'o/r', description: 'Labels issues from label descriptions' },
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
    const { calls, fetch } = fakeFetch({ repoLabels: many });

    await run({ env, fetch, log });

    assert.equal(calls.filter((call) => call.url.includes('/labels?')).length, 2);
    assert.equal(calls.find((call) => call.url === DECISIONS).body.questions.length, 150);
  });

  it('skips the decision API when no label is described', async () => {
    const { env, files, log } = await setup();
    const { calls, fetch } = fakeFetch({ repoLabels: [{ name: 'meta', description: '' }] });

    const result = await run({ env, fetch, log });

    assert.equal(calls.some((call) => call.url === DECISIONS), false);
    assert.equal(calls.some((call) => call.url === `${API}/repos/o/r`), false, 'the repository is read only to ask');
    assert.deepEqual(result.applied, []);
    assert.match(await readFile(files.summary, 'utf8'), /\| `meta` \| — \| no description \|/);
  });

  it('names the repository without a description when it has none', async () => {
    const { env, log } = await setup();
    const { calls, fetch } = fakeFetch({ repoResponse: { full_name: 'o/r', description: null } });

    await run({ env, fetch, log });

    assert.deepEqual(calls.find((call) => call.url === DECISIONS).body.input[0].content[0].data.repository, { name: 'o/r' });
  });

  function jevFetch(host) {
    const calls = [];
    const fetch = async (url, init = {}) => {
      calls.push({ url, body: init.body && JSON.parse(init.body) });
      if (url.startsWith(host)) {
        return new Response(JSON.stringify({ model: 'jev-1.13.0', answers: { l1: { type: 'noul', noul: 0.85 } } }));
      }
      return fakeFetch().fetch(url, init);
    };
    return { calls, fetch, sent: () => calls.find((call) => call.url.startsWith(host)).body };
  }

  it('asks gpt-6-luna when model is omitted and the endpoint is the Decisions API', async () => {
    const { env, log } = await setup();
    assert.equal(env.INPUT_MODEL, '', 'action.yml leaves model empty');
    const { calls, fetch } = fakeFetch();

    await run({ env, fetch, log });

    assert.equal(calls.find((call) => call.url === DECISIONS).body.model, 'gpt-6-luna');
  });

  it('speaks the Jev format to Jev, and asks the pinned Jev version, when endpoint and model are omitted', async () => {
    assert.equal(defaults.endpoint, 'https://api.typesafe.ai/v1/systemone');
    const { env, log } = await setup({ inputs: { endpoint: defaults.endpoint } });
    assert.equal(env.INPUT_MODEL, '', 'action.yml leaves model empty');
    const { fetch, sent } = jevFetch('https://api.typesafe.ai');

    const result = await run({ env, fetch, log });

    assert.equal(sent().model, 'jev-1.13.0');
    assert.ok(sent().questions.l0.type === 'noul');
    assert.deepEqual(sent().state.repository, { name: 'o/r', description: 'Labels issues from label descriptions' });
    assert.deepEqual(result.applied, ['docs']);
  });

  it('sends the model given, as through a gateway that relays Jev', async () => {
    const endpoint = 'https://ai-gateway.example.com/v1/systemone';
    const { env, log } = await setup({ inputs: { endpoint, model: 'typesafe/jev-latest' } });
    const { fetch, sent } = jevFetch(endpoint);

    await run({ env, fetch, log });

    assert.equal(sent().model, 'typesafe/jev-latest');
  });

  it('names the default model in the summary when no label is asked about', async () => {
    const { env, files, log } = await setup({ inputs: { endpoint: 'https://api.typesafe.ai/v1/systemone' } });
    const { fetch } = fakeFetch({ repoLabels: [] });

    await run({ env, fetch, log });

    assert.match(await readFile(files.output, 'utf8'), /^model=jev-1\.13\.0$/m);
  });

  it('keeps labels named like Object.prototype members as ordinary keys', async () => {
    const { env, files, log } = await setup();
    const { fetch } = fakeFetch({
      repoLabels: [
        { name: '__proto__', description: 'a' },
        { name: 'constructor', description: 'b' },
      ],
      answers: [
        { type: 'predicate', name: 'l0', probability: 0.9 },
        { type: 'predicate', name: 'l1', probability: 0.2 },
      ],
    });

    await run({ env, fetch, log });

    assert.match(
      await readFile(files.output, 'utf8'),
      /^labels=\["__proto__"\]\nprobabilities=\{"__proto__":0\.9,"constructor":0\.2\}$/m,
    );
  });

  it('cannot be steered through the model name the API reports', async () => {
    const { env, files, log } = await setup();
    const { fetch } = fakeFetch({ model: 'evil\r\nlabels=["pwned"]`|<b>' });

    await run({ env, fetch, log });

    const output = await readFile(files.output, 'utf8');
    assert.equal(output.split('\n').filter((line) => line.startsWith('labels=')).length, 1);
    assert.match(output, /^model=evillabelspwnedb$/m);
    assert.match(await readFile(files.summary, 'utf8'), /model `evillabelspwnedb`/);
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

    assert.equal(await failing({ env, fetch, log }), 1);
    assert.equal(logs.at(-1), '::error::The `schedule` event carries no issue or pull request. Set `issue-number` to choose one.');
  });

  it('reports nothing as applied when adding the labels fails', async () => {
    const { env, files, logs, log } = await setup();
    const { fetch } = fakeFetch({ addStatus: 403 });

    assert.equal(await failing({ env, fetch, log }), 1);
    assert.equal(await readFile(files.summary, 'utf8'), '');
    assert.equal(await readFile(files.output, 'utf8'), '');
    assert.match(logs.at(-1), /^::error::GitHub POST \/issues\/12\/labels returned 403.* Adding labels to an issue needs `issues: write`\.$/);
    assert.ok(logs.includes('"bug": 0.970 (would apply)'), 'the probabilities stay in the log');
    assert.ok(!logs.some((line) => line.includes('(applied)') || line.startsWith('Applied')));
  });

  it('names the permission a pull request needs when adding its labels is forbidden', async () => {
    const pull = { number: 5, title: 'Fix typo', body: '', labels: [], head: { sha: 'abc' }, changed_files: 2 };
    const { env, logs, log } = await setup({ event: { pull_request: pull }, eventName: 'pull_request' });
    const { fetch } = fakeFetch({ addStatus: 403 });

    assert.equal(await failing({ env, fetch, log }), 1);
    assert.match(logs.at(-1), /returned 403.* Adding labels to a pull request needs `pull-requests: write`\.$/);
  });

  it('fails when the decision API answers in a shape it cannot read', async () => {
    const { env, files, logs, log } = await setup();
    const { calls, fetch } = fakeFetch({ answers: { l0: { type: 'predicate', probability: 0.9 } } });

    assert.equal(await failing({ env, fetch, log }), 1);
    assert.deepEqual(posts(calls), []);
    assert.equal(await readFile(files.output, 'utf8'), '');
    assert.equal(logs.at(-1), `::error::${DECISIONS} returned no answer this action can read.`);
  });

  it('fails on an empty api-key, as on a fork or Dependabot pull request', async () => {
    const { env, logs, log } = await setup({ inputs: { 'api-key': '' } });
    const { calls, fetch } = fakeFetch();

    assert.equal(await failing({ env, fetch, log }), 1);
    assert.deepEqual(calls, []);
    assert.match(logs.at(-1), /^::error::`api-key` is empty/);
  });

  it('escapes an API error body that tries to start a workflow command', async () => {
    const { env, logs, log } = await setup();
    const { fetch: github } = fakeFetch();
    const fetch = async (url, init) =>
      url === DECISIONS ? new Response('bad\n::warning::pwned', { status: 400 }) : github(url, init);

    assert.equal(await failing({ env, fetch, log }), 1);
    assert.equal(logs.at(-1), `::error::${DECISIONS} returned 400: bad%0A::warning::pwned`);
  });

  it('refuses only-labels together with exclude-labels before any request', async () => {
    const { env, logs, log } = await setup({ inputs: { 'only-labels': 'kind/*', 'exclude-labels': 'bug' } });
    const { calls, fetch } = fakeFetch();

    assert.equal(await failing({ env, fetch, log }), 1);
    assert.deepEqual(calls, []);
    assert.equal(logs.at(-1), '::error::only-labels and exclude-labels cannot be used together.');
  });

  it('refuses an endpoint carrying credentials without echoing them', async () => {
    const { env, logs, log } = await setup({ inputs: { endpoint: 'https://user:hunter2@gw.example.com/v1/decisions' } });
    const { calls, fetch } = fakeFetch();

    assert.equal(await failing({ env, fetch, log }), 1);
    assert.deepEqual(calls, []);
    assert.match(logs.at(-1), /^::error::`endpoint` must not contain credentials/);
    assert.ok(!logs.at(-1).includes('hunter2') && !logs.at(-1).includes('user'));
  });

  it('rejects an endpoint of unknown format before any request', async () => {
    const { env, logs, log } = await setup({ inputs: { endpoint: 'https://api.openai.com/v1' } });
    const { calls, fetch } = fakeFetch();

    assert.equal(await failing({ env, fetch, log }), 1);
    assert.deepEqual(calls, []);
    assert.match(logs.at(-1), /^::error::`endpoint` must end in \/decisions/);
  });

  it('rejects a malformed issue-number before any request', async () => {
    const { env, logs, log } = await setup({ inputs: { 'issue-number': '1; rm -rf /' } });
    const { calls, fetch } = fakeFetch();

    assert.equal(await failing({ env, fetch, log }), 1);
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
      if (req.url === '/repos/o/r') return res.end(JSON.stringify(repo));
      res.end('[]');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
      const { env, files } = await setup({ inputs: { endpoint: `${base}/v1/decisions` } });
      const { stdout } = await promisify(execFile)(process.execPath, ['src/index.js'], {
        env: { PATH: process.env.PATH, ...env, GITHUB_API_URL: base },
      });

      assert.match(stdout, /^"bug": 0\.900 \(applied\)$/m);
      assert.deepEqual(requests.find((request) => request.url === '/v1/decisions').body.input[0].content[0].data.repository, {
        name: 'o/r',
        description: 'Labels issues from label descriptions',
      });
      assert.deepEqual(requests.at(-1), { method: 'POST', url: '/repos/o/r/issues/12/labels', body: { labels: ['bug'] }, agent: 'glance-labeler' });
      assert.ok(requests.every((request) => request.agent === 'glance-labeler'), 'GitHub rejects requests without a User-Agent');
      assert.match(await readFile(files.output, 'utf8'), /^labels=\["bug"\]$/m);
    } finally {
      server.close();
    }
  });
});
