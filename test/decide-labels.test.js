import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decideLabels, modelInput, selectCandidates } from 'glance-labeler';

const DECISIONS = 'https://api.openai.com/v1/decisions';
const JEV = 'https://api.typesafe.ai/v1/systemone';

const input = {
  repository: { name: 'o/r', description: 'A command-line tool' },
  kind: 'issue',
  title: 'Crash',
  body: 'It crashes on start.',
};
const candidates = [
  { name: 'bug', description: 'Something is broken' },
  { name: 'docs', description: 'Documentation only' },
];

function decisionApi(reply) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify(reply));
  };
  return { calls, fetch };
}

const openai = (answers, model = 'gpt-6-luna') => decisionApi({ model, answers });
const predicate = (name, probability) => ({ type: 'predicate', name, probability });
const at = (endpoint, name) => ({ endpoint, apiKey: 'sk', ...(name ? { name } : {}) });

describe('decideLabels', () => {
  it('asks the decision API once about every candidate, sending the input as given', async () => {
    const { calls, fetch } = openai([predicate('l0', 0.97), predicate('l1', 0.1)]);

    const result = await decideLabels({ input, candidates, threshold: 0.8, model: at(DECISIONS), fetch });

    assert.deepEqual(
      calls.map((call) => call.url),
      [DECISIONS],
    );
    assert.deepEqual(calls[0].body.input[0].content[0].data, input);
    assert.deepEqual(
      result.questions.map(({ id, label }) => [id, label]),
      [
        ['l0', 'bug'],
        ['l1', 'docs'],
      ],
    );
    assert.deepEqual(
      calls[0].body.questions.map(({ name, instructions }) => [name, instructions]),
      result.questions.map(({ id, instructions }) => [id, instructions]),
    );
    assert.match(result.questions[1].instructions, /this GitHub issue .* as: "Documentation only"\.$/);
    assert.deepEqual(result.applied, ['bug']);
    assert.deepEqual(result.probabilities, { bug: 0.97, docs: 0.1 });
    assert.equal(result.model, 'gpt-6-luna');
  });

  it('words the question for the kind of item', async () => {
    const { calls, fetch } = openai([predicate('l0', 0.9)]);

    await decideLabels({ input: { ...input, kind: 'pull_request', files: '' }, candidates, threshold: 0.8, model: at(DECISIONS), fetch });

    assert.match(calls[0].body.questions[0].instructions, /this GitHub pull request/);
  });

  it('applies the threshold, a probability equal to it included', async () => {
    const { fetch } = openai([predicate('l0', 0.8), predicate('l1', 0.79)]);

    const result = await decideLabels({ input, candidates, threshold: 0.8, model: at(DECISIONS), fetch });

    assert.deepEqual(result.applied, ['bug']);
  });

  it('refuses a threshold that is missing or outside zero to one, before asking', async () => {
    const { calls, fetch } = openai([]);
    for (const threshold of [undefined, '0.8', -0.1, 1.1, Number.NaN]) {
      await assert.rejects(decideLabels({ input, candidates, threshold, model: at(DECISIONS), fetch }), /`threshold` must be a number between zero and one/);
    }
    assert.deepEqual(calls, []);
    await assert.doesNotReject(decideLabels({ input, candidates: [], threshold: 0, model: at(DECISIONS), fetch }));
    await assert.doesNotReject(decideLabels({ input, candidates: [], threshold: 1, model: at(DECISIONS), fetch }));
  });

  it('calls nothing without candidates, and names the model it would have asked', async () => {
    const { calls, fetch } = openai([]);

    const result = await decideLabels({ input, candidates: [], threshold: 0.8, model: at(JEV), fetch });

    assert.deepEqual(calls, []);
    assert.deepEqual(result.applied, []);
    assert.equal(result.model, 'jev-1.13.0');
  });

  it('asks gpt-6-luna by default at the Decisions API', async () => {
    const { calls, fetch } = openai([predicate('l0', 0.9)]);

    await decideLabels({ input, candidates, threshold: 0.8, model: at(DECISIONS), fetch });

    assert.equal(calls[0].body.model, 'gpt-6-luna');
  });

  it('speaks the Jev format to Jev, asking the pinned version by default', async () => {
    const { calls, fetch } = decisionApi({ model: 'jev-1.13.0', answers: { l1: { type: 'noul', noul: 0.85 } } });

    const result = await decideLabels({ input, candidates, threshold: 0.8, model: at(JEV), fetch });

    assert.equal(calls[0].body.model, 'jev-1.13.0');
    assert.equal(calls[0].body.questions.l0.type, 'noul');
    assert.deepEqual(calls[0].body.state, input);
    assert.deepEqual(result.applied, ['docs']);
  });

  it('sends the model named, as through a gateway that relays Jev', async () => {
    const endpoint = 'https://ai-gateway.example.com/v1/systemone';
    const { calls, fetch } = decisionApi({ model: 'typesafe/jev-latest', answers: { l0: { type: 'noul', noul: 0.9 } } });

    const result = await decideLabels({ input, candidates, threshold: 0.8, model: at(endpoint, 'typesafe/jev-latest'), fetch });

    assert.equal(calls[0].url, endpoint);
    assert.equal(calls[0].body.model, 'typesafe/jev-latest');
    assert.equal(result.model, 'typesafe/jev-latest');
  });

  it('reports the model the API names, cleaned', async () => {
    const { fetch } = openai([predicate('l0', 0.9)], 'evil\r\nlabels=["pwned"]');

    const result = await decideLabels({ input, candidates, threshold: 0.8, model: at(DECISIONS), fetch });

    assert.equal(result.model, 'evillabelspwned');
  });
});

describe('the package entry point', () => {
  it('chains selection, input and decision the way the action does', async () => {
    const { calls, fetch } = openai([predicate('l0', 0.9)]);
    const labels = [
      { name: 'bug', description: 'Something is broken' },
      { name: 'meta', description: null },
    ];

    const selected = selectCandidates(labels, { currentLabels: [] });
    const result = await decideLabels({
      input: modelInput({
        repository: { name: 'o/r', description: null },
        item: { kind: 'pull_request', title: 'Fix', body: '', diffStat: [{ path: 'a.js', status: 'modified', additions: 1, deletions: 1 }] },
      }),
      candidates: selected.candidates,
      threshold: 0.8,
      model: at(DECISIONS),
      fetch,
    });

    assert.deepEqual(calls[0].body.input[0].content[0].data, {
      repository: { name: 'o/r' },
      kind: 'pull_request',
      title: 'Fix',
      body: '',
      files: 'modified  a.js  +1 -1',
    });
    assert.deepEqual(result.applied, ['bug']);
  });
});
