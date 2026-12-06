import { appendFile, readFile } from 'node:fs/promises';
import { ask, cleanModel, DEFAULT_MODEL, parseEndpoint } from './decision.js';
import { github } from './github.js';
import { decide, fileList, modelInput, plan, shownStatus, summary } from './labeler.js';

export function parseThreshold(raw) {
  const value = raw === '' ? Number.NaN : Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`\`threshold\` must be a number between zero and one, got "${raw}".`);
  }
  return value;
}

export function parseBoolean(raw, name) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`\`${name}\` must be "true" or "false", got "${raw}".`);
}

export function parseList(raw) {
  return raw
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function toSubject(item) {
  return {
    kind: item.head ? 'pull_request' : 'issue',
    number: item.number,
    title: typeof item.title === 'string' ? item.title : '',
    body: typeof item.body === 'string' ? item.body : '',
    labels: (item.labels ?? []).map((label) => (typeof label === 'string' ? label : label.name)),
  };
}

// Named here because GitHub's 403 says only "Resource not accessible by integration", and a pull request needs
// `pull-requests: write` even though its labels are added through the Issues API.
const PERMISSION = {
  issue: 'Adding labels to an issue needs `issues: write`.',
  pull_request: 'Adding labels to a pull request needs `pull-requests: write`.',
};

// Escaped as the runner expects, because a line of untrusted text could otherwise be read as a workflow command.
export const escapeCommand = (text) => String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

export async function run({ env = process.env, fetch = globalThis.fetch, sleep, log = console.log } = {}) {
  const input = (name) => (env[`INPUT_${name.toUpperCase()}`] ?? '').trim();

  const apiKey = input('api-key');
  if (!apiKey) throw new Error('`api-key` is empty. Pass it from a secret; forks and Dependabot get no secrets.');
  log(`::add-mask::${escapeCommand(apiKey)}`);

  const endpoint = input('endpoint');
  const model = input('model') || DEFAULT_MODEL[parseEndpoint(endpoint).api];
  const threshold = parseThreshold(input('threshold'));
  const only = parseList(input('only-labels'));
  const excludes = parseList(input('exclude-labels'));
  if (only.length && excludes.length) throw new Error('only-labels and exclude-labels cannot be used together.');
  const dryRun = parseBoolean(input('dry-run'), 'dry-run');
  const issueNumber = input('issue-number');
  if (issueNumber && !/^[1-9]\d*$/.test(issueNumber)) {
    throw new Error(`\`issue-number\` must be a positive whole number, got "${issueNumber}".`);
  }

  const gh = github({ apiUrl: env.GITHUB_API_URL, token: input('github-token'), repository: env.GITHUB_REPOSITORY, fetch });

  let item;
  if (issueNumber) {
    item = await gh.issue(issueNumber);
    if (item.pull_request) item = await gh.pull(issueNumber);
  } else {
    const event = env.GITHUB_EVENT_PATH ? JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8')) : {};
    item = event.pull_request ?? event.issue;
    if (!item) {
      throw new Error(
        `The \`${env.GITHUB_EVENT_NAME}\` event carries no issue or pull request. Set \`issue-number\` to choose one.`,
      );
    }
  }
  const subject = toSubject(item);
  if (subject.kind === 'pull_request') subject.files = fileList(await gh.files(subject.number), item.changed_files);

  const { questions, skipped } = plan(await gh.labels(), subject, { only, excludes });
  let answer = { model, probabilities: {} };
  if (questions.length) {
    const repository = { name: env.GITHUB_REPOSITORY, description: (await gh.repository()).description };
    answer = await ask({ endpoint, apiKey, model, input: modelInput(subject, repository), questions, fetch, sleep });
  }
  const answeredBy = cleanModel(answer.model);
  const decision = decide(questions, answer.probabilities, threshold);

  // Labels first: the summary and outputs must not claim labels that a failed write never applied.
  let writeError;
  if (!dryRun && decision.applied.length) {
    await gh.addLabels(subject.number, decision.applied).catch((error) => {
      writeError = error.status === 403 ? new Error(`${error.message} ${PERMISSION[subject.kind]}`) : error;
    });
  }
  // JSON-quoted so that a label name can never start a line with `::`. Logged after the write, still on failure, so
  // the probabilities stay in the log without claiming labels that were not added.
  for (const row of decision.rows) {
    const status = shownStatus(row.status, dryRun || writeError !== undefined);
    log(`${JSON.stringify(row.label)}: ${row.probability === null ? '-' : row.probability.toFixed(3)} (${status})`);
  }
  if (writeError) throw writeError;
  log(`${dryRun ? 'Dry run, would apply' : 'Applied'}: ${JSON.stringify(decision.applied)}`);

  if (env.GITHUB_STEP_SUMMARY) {
    const rows = [...decision.rows, ...skipped];
    await appendFile(
      env.GITHUB_STEP_SUMMARY,
      summary({ subject, model: answeredBy, threshold, dryRun, applied: decision.applied, rows }),
    );
  }
  if (env.GITHUB_OUTPUT) {
    await appendFile(
      env.GITHUB_OUTPUT,
      `labels=${JSON.stringify(decision.applied)}\n` +
        `probabilities=${JSON.stringify(decision.probabilities)}\n` +
        `model=${answeredBy}\n`,
    );
  }
  return { subject, ...decision, model: answeredBy };
}

export async function main(options) {
  try {
    await run(options);
  } catch (error) {
    (options?.log ?? console.log)(`::error::${escapeCommand(error?.message ?? error)}`);
    process.exitCode = 1;
  }
}
