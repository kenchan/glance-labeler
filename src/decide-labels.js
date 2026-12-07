import { ask, cleanModel, DEFAULT_MODEL, parseEndpoint } from './decision.js';
import { kindOf } from './kinds.js';
import { decide } from './labeler.js';

export { KINDS, modelInput } from './kinds.js';
export { selectCandidates } from './labeler.js';

export async function decideLabels({ input, candidates, threshold, model, fetch = globalThis.fetch, sleep }) {
  if (!(typeof threshold === 'number' && threshold >= 0 && threshold <= 1)) {
    throw new Error(`\`threshold\` must be a number between zero and one, got ${threshold}.`);
  }
  const { endpoint, apiKey, name = '' } = model;
  const asked = name || DEFAULT_MODEL[parseEndpoint(endpoint).api];
  const { question } = kindOf(input.kind);
  // Generated ids rather than label names: names are arbitrary text and the APIs constrain question keys.
  const questions = candidates.map(({ name: label, description }, index) => ({
    id: `l${index}`,
    label,
    instructions: question(label, description),
  }));
  const answer = questions.length
    ? await ask({ endpoint, apiKey, model: asked, input, questions, fetch, sleep })
    : { model: asked, probabilities: {} };
  return { questions, model: cleanModel(answer.model), ...decide(questions, answer.probabilities, threshold) };
}
