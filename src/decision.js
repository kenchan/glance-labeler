const RETRYABLE = new Set([429, 500, 502, 503, 529]);
const MAX_ATTEMPTS = 3;
const TIMEOUT_MS = 30_000;
const MAX_RETRY_AFTER_MS = 60_000;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export const DEFAULT_MODEL = {
  openai: 'gpt-6-luna',
  // A version rather than jev-latest, so a threshold tuned against one version does not shift when the alias moves.
  jev: 'jev-1.13.0',
};

export function parseEndpoint(endpoint) {
  const url = new URL(endpoint);
  if (url.username || url.password) {
    throw new Error(`\`endpoint\` must not contain credentials; pass the key as \`api-key\`, got ${url.protocol}//${url.host}`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
    throw new Error(`\`endpoint\` must be an https URL, got ${url.protocol}//${url.host}`);
  }
  const where = `${url.origin}${url.pathname}`;
  // Chosen by path rather than hostname, so a gateway that keeps the upstream path works without another input.
  const path = url.pathname.replace(/\/+$/, '');
  if (path.endsWith('/decisions')) return { api: 'openai', where };
  if (path.endsWith('/systemone')) return { api: 'jev', where };
  throw new Error(`\`endpoint\` must end in /decisions (OpenAI Decisions API) or /systemone (TypeSafe Jev), got ${where}`);
}

const isProbability = (value) => Number.isFinite(value) && value >= 0 && value <= 1;

const formats = {
  openai: {
    body: (model, input, questions) => ({
      model,
      // input_json rather than one string, so the title cannot be read as the first line of the body.
      input: [{ role: 'user', content: [{ type: 'input_json', data: input }] }],
      questions: questions.map(({ id, instructions }) => ({ type: 'predicate', name: id, instructions })),
    }),
    answers: (answers) => (Array.isArray(answers) ? answers : []).map((answer) => [answer?.name, answer]),
    probability: (answer) => (answer?.type === 'predicate' ? answer.probability : undefined),
  },
  jev: {
    body: (model, input, questions) => ({
      model,
      state: input,
      questions: Object.fromEntries(questions.map(({ id, instructions }) => [id, { type: 'noul', instructions }])),
    }),
    answers: (answers) => (answers && typeof answers === 'object' ? Object.entries(answers) : []),
    probability: (answer) => (answer?.type === 'noul' ? answer.noul : undefined),
  },
};

export const cleanModel = (model) =>
  String(model ?? '')
    .replace(/[^\w.:/@+-]/g, '')
    .slice(0, 100);

// The cause rather than the error's own message, and with the URL scrubbed: fetch quotes the full URL, query string
// included, in some messages.
const reason = (error, endpoint, where) =>
  String(error.cause?.code ?? error.cause?.message ?? error.name)
    .split(endpoint)
    .join(where)
    .replace(/\?\S*/g, '');

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function ask({ endpoint, apiKey, model, input, questions, fetch = globalThis.fetch, sleep = defaultSleep }) {
  const { api, where } = parseEndpoint(endpoint);
  const format = formats[api];
  const body = JSON.stringify(format.body(model, input, questions));

  for (let attempt = 1; ; attempt++) {
    let response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', 'user-agent': 'glance-labeler' },
        body,
        // An error rather than following, so the key and the issue text never reach a host other than `endpoint`.
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      if (attempt === MAX_ATTEMPTS) throw new Error(`Could not reach ${where}: ${reason(error, endpoint, where)}`);
      await sleep(1000 * 2 ** (attempt - 1));
      continue;
    }

    if (response.ok) {
      const json = await response.json();
      const entries = format.answers(json.answers);
      const probabilities = Object.fromEntries(
        entries.map(([id, answer]) => [id, format.probability(answer)]).filter(([, value]) => isProbability(value)),
      );
      const refused = entries.some(([, answer]) => answer?.type === 'refusal');
      if (questions.length && !Object.keys(probabilities).length && !refused) {
        throw new Error(`${where} returned no answer this action can read.`);
      }
      return { model: cleanModel(json.model) || model, probabilities };
    }
    if (!RETRYABLE.has(response.status) || attempt === MAX_ATTEMPTS) {
      const detail = (await response.text().catch(() => '')).trim().slice(0, 300);
      throw new Error(`${where} returned ${response.status}${detail ? `: ${detail}` : ''}`);
    }
    const retryAfter = Number(response.headers.get('retry-after')) * 1000;
    await sleep(retryAfter > 0 ? Math.min(retryAfter, MAX_RETRY_AFTER_MS) : 1000 * 2 ** (attempt - 1));
  }
}
