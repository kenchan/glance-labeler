import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ask, cleanModel, parseEndpoint } from '../src/decision.js';

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const recorder = (...responses) => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { calls, fetch };
};

const questions = [
  { id: 'l0', label: 'bug', instructions: 'is a bug' },
  { id: 'l1', label: 'docs', instructions: 'is docs' },
];
const input = { kind: 'issue', title: 'Crash', body: 'It crashes.' };
const noSleep = async () => {};

describe('parseEndpoint', () => {
  it('picks the format from the path, whatever the host', () => {
    assert.equal(parseEndpoint('https://api.openai.com/v1/decisions').api, 'openai');
    assert.equal(parseEndpoint('https://gateway.example.com/openai/v1/decisions/').api, 'openai');
    assert.equal(parseEndpoint('https://api.typesafe.ai/v1/systemone').api, 'jev');
  });

  it('rejects any other path', () => {
    assert.throws(() => parseEndpoint('https://api.openai.com/v1'), /must end in \/decisions/);
    assert.throws(() => parseEndpoint('not a url'), TypeError);
  });

  it('accepts plain http only on loopback', () => {
    assert.equal(parseEndpoint('http://127.0.0.1:8080/v1/decisions').api, 'openai');
    assert.equal(parseEndpoint('http://localhost/v1/systemone').api, 'jev');
    assert.equal(parseEndpoint('http://[::1]/v1/decisions').api, 'openai');
    assert.throws(() => parseEndpoint('http://gateway.example.com/v1/decisions'), /must be an https URL/);
    assert.throws(() => parseEndpoint('ftp://example.com/v1/decisions'), /must be an https URL/);
  });

  it('names the endpoint without its query', () => {
    assert.equal(parseEndpoint('https://gw.example.com/v1/decisions?key=secret#x').where, 'https://gw.example.com/v1/decisions');
  });

  it('refuses credentials in the URL without repeating them', () => {
    for (const endpoint of ['https://user:secret@gw.example.com/v1/decisions', 'https://token@gw.example.com/v1/decisions']) {
      assert.throws(
        () => parseEndpoint(endpoint),
        (error) => /must not contain credentials/.test(error.message) && !/secret|token/.test(error.message),
      );
    }
  });
});

describe('cleanModel', () => {
  it('keeps model names and drops anything that could break a line, a table or code span', () => {
    assert.equal(cleanModel('gpt-6-luna-2026-11-01'), 'gpt-6-luna-2026-11-01');
    assert.equal(cleanModel('openai/jev-1.13.0'), 'openai/jev-1.13.0');
    assert.equal(cleanModel('a\r\nb`c|d<e>'), 'abcde');
    assert.equal(cleanModel('x'.repeat(500)).length, 100);
    assert.equal(cleanModel(undefined), '');
  });
});

describe('ask with the OpenAI Decisions API', () => {
  const endpoint = 'https://api.openai.com/v1/decisions';

  it('sends predicate questions named by id and the subject as JSON input', async () => {
    const { calls, fetch } = recorder(json({ model: 'gpt-6-luna', answers: [{ type: 'refusal', name: 'l0' }] }));
    await ask({ endpoint, apiKey: 'sk-test', model: 'gpt-6-luna', input, questions, fetch });

    assert.equal(calls[0].url, endpoint);
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.redirect, 'error');
    assert.ok(calls[0].init.signal instanceof AbortSignal);
    assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test');
    assert.equal(calls[0].init.headers['user-agent'], 'glance-labeler');
    assert.deepEqual(calls[0].body, {
      model: 'gpt-6-luna',
      input: [{ role: 'user', content: [{ type: 'input_json', data: input }] }],
      questions: [
        { type: 'predicate', name: 'l0', instructions: 'is a bug' },
        { type: 'predicate', name: 'l1', instructions: 'is docs' },
      ],
    });
  });

  it('reads predicate probabilities by name and leaves a refusal unanswered', async () => {
    const { fetch } = recorder(
      json({
        model: 'gpt-6-luna-2026-11-01',
        answers: [
          { type: 'predicate', name: 'l0', probability: 0.93 },
          { type: 'refusal', name: 'l1' },
        ],
      }),
    );
    const result = await ask({ endpoint, apiKey: 'k', model: 'gpt-6-luna', input, questions, fetch });
    assert.deepEqual(result, { model: 'gpt-6-luna-2026-11-01', probabilities: { l0: 0.93 } });
  });

  it('accepts a reply where every question was refused', async () => {
    const { fetch } = recorder(json({ answers: [{ type: 'refusal', name: 'l0' }, { type: 'refusal', name: 'l1' }] }));
    const result = await ask({ endpoint, apiKey: 'k', model: 'gpt-6-luna', input, questions, fetch });
    assert.deepEqual(result, { model: 'gpt-6-luna', probabilities: {} });
  });

  it('treats a probability outside zero to one as no answer', async () => {
    const { fetch } = recorder(
      json({
        answers: [
          { type: 'predicate', name: 'l0', probability: 1.5 },
          { type: 'predicate', name: 'l1', probability: 0 },
          { type: 'predicate', name: 'l2', probability: -0.1 },
          { type: 'predicate', name: 'l3', probability: '0.9' },
        ],
      }),
    );
    const result = await ask({ endpoint, apiKey: 'k', model: 'm', input, questions, fetch });
    assert.deepEqual(result.probabilities, { l1: 0 });
  });

  it('fails when no answer can be read', async () => {
    const { fetch } = recorder(json({ answers: [{ type: 'predicate', name: 'l0', probability: Number.NaN }] }));
    await assert.rejects(ask({ endpoint, apiKey: 'k', model: 'm', input, questions, fetch }), /returned no answer this action can read/);
  });
});

describe('ask with the Jev API', () => {
  const endpoint = 'https://api.typesafe.ai/v1/systemone';

  it('sends noul questions keyed by id and the subject as state', async () => {
    const { calls, fetch } = recorder(json({ model: 'jev-1.13.0', answers: { l0: { type: 'noul', noul: 0.5 } } }));
    await ask({ endpoint, apiKey: 'k', model: 'jev-1.13.0', input, questions, fetch });

    assert.deepEqual(calls[0].body, {
      model: 'jev-1.13.0',
      state: input,
      questions: { l0: { type: 'noul', instructions: 'is a bug' }, l1: { type: 'noul', instructions: 'is docs' } },
    });
  });

  it('reads noul probabilities and ignores answers of another type', async () => {
    const { fetch } = recorder(
      json({ model: 'jev-1.13.0', answers: { l0: { type: 'noul', noul: 0.2 }, l1: { type: 'choice', choice: 'x' } } }),
    );
    const result = await ask({ endpoint, apiKey: 'k', model: 'jev-1.13.0', input, questions, fetch });
    assert.deepEqual(result.probabilities, { l0: 0.2 });
  });

  it('fails on an OpenAI-shaped reply, rather than ending green with nothing', async () => {
    const { fetch } = recorder(json({ answers: [{ type: 'predicate', name: 'l0', probability: 0.9 }] }));
    await assert.rejects(ask({ endpoint, apiKey: 'k', model: 'm', input, questions, fetch }), /no answer this action can read/);
  });
});

describe('ask on errors', () => {
  const endpoint = 'https://api.openai.com/v1/decisions';
  const ok = () => json({ model: 'gpt-6-luna', answers: [{ type: 'predicate', name: 'l0', probability: 1 }] });

  it('retries a rate limit, honouring retry-after', async () => {
    const slept = [];
    const { calls, fetch } = recorder(json({}, 429, { 'retry-after': '2' }), ok());
    const result = await ask({ endpoint, apiKey: 'k', model: 'm', input, questions, fetch, sleep: async (ms) => slept.push(ms) });
    assert.equal(calls.length, 2);
    assert.deepEqual(slept, [2000]);
    assert.deepEqual(result.probabilities, { l0: 1 });
  });

  it('caps a long retry-after at a minute', async () => {
    const slept = [];
    const { fetch } = recorder(json({}, 429, { 'retry-after': '3600' }), ok());
    await ask({ endpoint, apiKey: 'k', model: 'm', input, questions, fetch, sleep: async (ms) => slept.push(ms) });
    assert.deepEqual(slept, [60_000]);
  });

  it('retries a network error or timeout', async () => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const { calls, fetch } = recorder(new TypeError('fetch failed'), timeout, ok());
    const result = await ask({ endpoint, apiKey: 'k', model: 'm', input, questions, fetch, sleep: noSleep });
    assert.equal(calls.length, 3);
    assert.deepEqual(result.probabilities, { l0: 1 });
  });

  it('gives up on network errors after three attempts, never quoting the error text that carries the URL', async () => {
    const leaky = () =>
      new TypeError(`Request to ${endpoint}?key=secret failed`, { cause: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) });
    const { fetch } = recorder(leaky(), leaky(), leaky());
    await assert.rejects(
      ask({ endpoint: `${endpoint}?key=secret`, apiKey: 'k', model: 'm', input, questions, fetch, sleep: noSleep }),
      { message: `Could not reach ${endpoint}: ECONNREFUSED` },
    );
  });

  it('keeps a key in the query out of real fetch failures, and still says why', async () => {
    const { createServer } = await import('node:net');
    const server = createServer().listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address();
    await new Promise((resolve) => server.close(resolve));

    for (const [endpoint, why] of [
      [`http://127.0.0.1:${port}/v1/decisions?key=secret`, 'ECONNREFUSED'],
      // Port 9 is one fetch refuses outright; its cause has a message and no code.
      ['http://127.0.0.1:9/v1/decisions?key=secret', 'bad port'],
    ]) {
      await assert.rejects(ask({ endpoint, apiKey: 'k', model: 'm', input, questions, sleep: noSleep }), (error) => {
        assert.equal(error.message, `Could not reach ${endpoint.split('?')[0]}: ${why}`);
        return true;
      });
    }
  });

  it('scrubs the URL from a cause message that quotes it', async () => {
    const quoting = () => new TypeError('fetch failed', { cause: new Error(`refused ${endpoint}?key=secret now`) });
    const { fetch } = recorder(quoting(), quoting(), quoting());
    await assert.rejects(
      ask({ endpoint: `${endpoint}?key=secret`, apiKey: 'k', model: 'm', input, questions, fetch, sleep: noSleep }),
      (error) => !error.message.includes('secret') && error.message.endsWith(`refused ${endpoint} now`),
    );
  });

  it('gives up after three attempts', async () => {
    const { calls, fetch } = recorder(json({}, 503), json({}, 503), new Response('overloaded', { status: 503 }));
    await assert.rejects(ask({ endpoint, apiKey: 'k', model: 'm', input, questions, fetch, sleep: noSleep }), /returned 503: overloaded/);
    assert.equal(calls.length, 3);
  });

  it('fails at once on a client error', async () => {
    const { calls, fetch } = recorder(new Response('{"error":"bad key"}', { status: 401 }));
    await assert.rejects(ask({ endpoint, apiKey: 'k', model: 'm', input, questions, fetch }), /returned 401: \{"error":"bad key"\}/);
    assert.equal(calls.length, 1);
  });
});
