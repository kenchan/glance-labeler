import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { apiFor, ask } from '../src/decision.js';

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const recorder = (...responses) => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return responses.shift();
  };
  return { calls, fetch };
};

const questions = [
  { id: 'l0', label: 'bug', instructions: 'is a bug' },
  { id: 'l1', label: 'docs', instructions: 'is docs' },
];
const input = { kind: 'issue', title: 'Crash', body: 'It crashes.' };

describe('apiFor', () => {
  it('picks the format from the path, whatever the host', () => {
    assert.equal(apiFor('https://api.openai.com/v1/decisions'), 'openai');
    assert.equal(apiFor('https://gateway.example.com/openai/v1/decisions/'), 'openai');
    assert.equal(apiFor('https://api.typesafe.ai/v1/systemone'), 'jev');
  });

  it('rejects any other path', () => {
    assert.throws(() => apiFor('https://api.openai.com/v1'), /must end in \/decisions/);
    assert.throws(() => apiFor('not a url'), TypeError);
  });
});

describe('ask with the OpenAI Decisions API', () => {
  const endpoint = 'https://api.openai.com/v1/decisions';

  it('sends predicate questions named by id and the subject as JSON input', async () => {
    const { calls, fetch } = recorder(json({ model: 'gpt-6-luna', answers: [] }));
    await ask({ endpoint, apiKey: 'sk-test', model: 'gpt-6-luna', input, questions, fetch });

    assert.equal(calls[0].url, endpoint);
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test');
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
});

describe('ask with the Jev API', () => {
  const endpoint = 'https://api.typesafe.ai/v1/systemone';

  it('sends noul questions keyed by id and the subject as state', async () => {
    const { calls, fetch } = recorder(json({ model: 'jev-1.13.0', answers: {} }));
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
});

describe('ask on errors', () => {
  const endpoint = 'https://api.openai.com/v1/decisions';
  const ok = json({ model: 'gpt-6-luna', answers: [{ type: 'predicate', name: 'l0', probability: 1 }] });

  it('retries a rate limit, honouring retry-after', async () => {
    const slept = [];
    const { calls, fetch } = recorder(json({}, 429, { 'retry-after': '2' }), ok);
    const result = await ask({ endpoint, apiKey: 'k', model: 'm', input, questions, fetch, sleep: async (ms) => slept.push(ms) });
    assert.equal(calls.length, 2);
    assert.deepEqual(slept, [2000]);
    assert.deepEqual(result.probabilities, { l0: 1 });
  });

  it('gives up after three attempts', async () => {
    const { calls, fetch } = recorder(json({}, 503), json({}, 503), new Response('overloaded', { status: 503 }));
    await assert.rejects(
      ask({ endpoint, apiKey: 'k', model: 'm', input, questions, fetch, sleep: async () => {} }),
      /returned 503: overloaded/,
    );
    assert.equal(calls.length, 3);
  });

  it('fails at once on a client error', async () => {
    const { calls, fetch } = recorder(new Response('{"error":"bad key"}', { status: 401 }));
    await assert.rejects(ask({ endpoint, apiKey: 'k', model: 'm', input, questions, fetch }), /returned 401: \{"error":"bad key"\}/);
    assert.equal(calls.length, 1);
  });
});
