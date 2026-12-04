import { appendFile, readFile } from 'node:fs/promises';
import { apiFor, ask } from './decision.js';
import { github } from './github.js';
import { decide, fileList, modelInput, plan, summary } from './labeler.js';

export function parseThreshold(raw) {
  if (raw === '') return 0.8;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`\`threshold\` must be a number between zero and one, got "${raw}".`);
  }
  return value;
}

export function parseBoolean(raw) {
  const value = raw.toLowerCase();
  if (['', 'false', 'no', 'off'].includes(value)) return false;
  if (['true', 'yes', 'on'].includes(value)) return true;
  throw new Error(`Expected "true" or "false", got "${raw}".`);
}

export function parseList(raw) {
  return raw
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function toSubject(item) {
  return {
    kind: item.pull_request || item.head ? 'pull_request' : 'issue',
    number: item.number,
    title: typeof item.title === 'string' ? item.title : '',
    body: typeof item.body === 'string' ? item.body : '',
    labels: (item.labels ?? []).map((label) => (typeof label === 'string' ? label : label.name)),
  };
}

// Escaped as the runner expects, because a line of untrusted text could otherwise be read as a workflow command.
export const escapeCommand = (text) => String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

export async function run({ env = process.env, fetch = globalThis.fetch, sleep, log = console.log } = {}) {
  const input = (name) => (env[`INPUT_${name.toUpperCase()}`] ?? '').trim();

  const apiKey = input('api-key');
  if (!apiKey) throw new Error('`api-key` is required.');
  log(`::add-mask::${escapeCommand(apiKey)}`);

  const model = input('model') || 'gpt-6-luna';
  const endpoint = input('endpoint') || 'https://api.openai.com/v1/decisions';
  apiFor(endpoint);
  const threshold = parseThreshold(input('threshold'));
  const excludes = parseList(input('exclude-labels'));
  const dryRun = parseBoolean(input('dry-run'));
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

  const { questions, skipped } = plan(await gh.labels(), subject, excludes);
  const answer = questions.length
    ? await ask({ endpoint, apiKey, model, input: modelInput(subject), questions, fetch, sleep })
    : { model, probabilities: {} };
  const decision = decide(questions, answer.probabilities, threshold);
  const rows = [...decision.rows, ...skipped];

  // JSON-quoted so that a label name can never start a line with `::`.
  for (const row of decision.rows) {
    log(`${JSON.stringify(row.label)}: ${row.probability === null ? '-' : row.probability.toFixed(2)} (${row.status})`);
  }

  if (env.GITHUB_STEP_SUMMARY) {
    await appendFile(
      env.GITHUB_STEP_SUMMARY,
      summary({ subject, model: answer.model, threshold, dryRun, applied: decision.applied, rows }),
    );
  }
  if (env.GITHUB_OUTPUT) {
    await appendFile(
      env.GITHUB_OUTPUT,
      `labels=${JSON.stringify(decision.applied)}\n` +
        `probabilities=${JSON.stringify(decision.probabilities)}\n` +
        `model=${String(answer.model).replace(/[\r\n]/g, '')}\n`,
    );
  }

  if (!dryRun && decision.applied.length) await gh.addLabels(subject.number, decision.applied);
  log(`${dryRun ? 'Dry run, would apply' : 'Applied'}: ${JSON.stringify(decision.applied)}`);
  return { subject, ...decision, model: answer.model };
}

export async function main(options) {
  try {
    await run(options);
  } catch (error) {
    (options?.log ?? console.log)(`::error::${escapeCommand(error?.message ?? error)}`);
    process.exitCode = 1;
  }
}
