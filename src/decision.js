const RETRYABLE = new Set([429, 500, 502, 503, 529]);
const MAX_ATTEMPTS = 3;

export function apiFor(endpoint) {
  // Chosen by path rather than hostname, so a gateway that keeps the upstream path works without another input.
  const path = new URL(endpoint).pathname.replace(/\/+$/, '');
  if (path.endsWith('/decisions')) return 'openai';
  if (path.endsWith('/systemone')) return 'jev';
  throw new Error(
    `\`endpoint\` must end in /decisions (OpenAI Decisions API) or /systemone (TypeSafe Jev), got ${endpoint}`,
  );
}

const formats = {
  openai: {
    body: (model, input, questions) => ({
      model,
      // input_json rather than one string, so the title cannot be read as the first line of the body.
      input: [{ role: 'user', content: [{ type: 'input_json', data: input }] }],
      questions: questions.map(({ id, instructions }) => ({ type: 'predicate', name: id, instructions })),
    }),
    probabilities: (answers) =>
      Object.fromEntries(
        (Array.isArray(answers) ? answers : [])
          .filter((answer) => answer?.type === 'predicate' && typeof answer.probability === 'number')
          .map((answer) => [answer.name, answer.probability]),
      ),
  },
  jev: {
    body: (model, input, questions) => ({
      model,
      state: input,
      questions: Object.fromEntries(questions.map(({ id, instructions }) => [id, { type: 'noul', instructions }])),
    }),
    probabilities: (answers) =>
      Object.fromEntries(
        Object.entries(answers ?? {})
          .filter(([, answer]) => answer?.type === 'noul' && typeof answer.noul === 'number')
          .map(([id, answer]) => [id, answer.noul]),
      ),
  },
};

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function ask({ endpoint, apiKey, model, input, questions, fetch = globalThis.fetch, sleep = defaultSleep }) {
  const format = formats[apiFor(endpoint)];
  const body = JSON.stringify(format.body(model, input, questions));

  for (let attempt = 1; ; attempt++) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body,
    });
    if (response.ok) {
      const json = await response.json();
      return { model: json.model ?? model, probabilities: format.probabilities(json.answers) };
    }
    if (!RETRYABLE.has(response.status) || attempt === MAX_ATTEMPTS) {
      const detail = (await response.text().catch(() => '')).trim().slice(0, 300);
      throw new Error(`${endpoint} returned ${response.status}${detail ? `: ${detail}` : ''}`);
    }
    const retryAfter = Number(response.headers.get('retry-after'));
    await sleep(retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** (attempt - 1));
  }
}
