export const MAX_BODY_CHARS = 6000;
export const MAX_FILES = 100;

const NOUN = { issue: 'GitHub issue', pull_request: 'GitHub pull request' };

export const STATUS = {
  applied: 'applied',
  below: 'below threshold',
  noAnswer: 'no answer',
  present: 'already on it',
  excluded: 'excluded',
  notOnly: 'not in only-labels',
  undescribed: 'no description',
};

export const shownStatus = (status, dryRun) => (dryRun && status === STATUS.applied ? 'would apply' : status);

// jev-labeler-action's wording, not reworded: its accuracy was measured with exactly this sentence.
export function instructions(kind, label, description) {
  return (
    `A maintainer triaging this ${NOUN[kind]} would put the label "${label}" on it. ` +
    `The repository describes that label as: "${description}".`
  );
}

const canonical = (name) => name.trim().toLowerCase();

// Only a trailing `*` is special: label names may contain any other character, so a fuller glob would misread some.
export function matcher(patterns) {
  const exact = new Set();
  const prefixes = [];
  for (const pattern of patterns.map(canonical)) {
    if (pattern.endsWith('*')) prefixes.push(pattern.slice(0, -1));
    else exact.add(pattern);
  }
  return (name) => exact.has(canonical(name)) || prefixes.some((prefix) => canonical(name).startsWith(prefix));
}

export function plan(repoLabels, subject, { only = [], excludes = [] } = {}) {
  const present = new Set(subject.labels.map(canonical));
  const isOnly = matcher(only);
  const isExcluded = matcher(excludes);
  const questions = [];
  const skipped = [];

  for (const { name, description } of repoLabels) {
    const key = canonical(name);
    const text = description?.trim();
    if (present.has(key)) skipped.push({ label: name, probability: null, status: STATUS.present });
    else if (only.length && !isOnly(name)) skipped.push({ label: name, probability: null, status: STATUS.notOnly });
    else if (isExcluded(name)) skipped.push({ label: name, probability: null, status: STATUS.excluded });
    else if (!text) skipped.push({ label: name, probability: null, status: STATUS.undescribed });
    // Generated ids rather than label names: names are arbitrary text and the APIs constrain question keys.
    else questions.push({ id: `l${questions.length}`, label: name, instructions: instructions(subject.kind, name, text) });
  }
  return { questions, skipped };
}

export function modelInput(subject, repository) {
  const body =
    subject.body.length > MAX_BODY_CHARS
      ? `${subject.body.slice(0, MAX_BODY_CHARS).toWellFormed()}\n\n[truncated]`
      : subject.body;
  const description = typeof repository.description === 'string' ? repository.description.trim() : '';
  return {
    repository: { name: repository.name, ...(description ? { description } : {}) },
    kind: subject.kind,
    title: subject.title,
    body,
    ...(subject.files === undefined ? {} : { files: subject.files }),
  };
}

// Paths and line counts only, no patches: jev-labeler measured that diffs cost tokens without improving any label.
export function fileList(files, total = files.length) {
  const lines = files
    .slice(0, MAX_FILES)
    .map(({ filename, status, additions, deletions }) => `${status}  ${filename}  +${additions} -${deletions}`);
  const rest = total - lines.length;
  if (rest > 0) lines.push(`and ${rest} more files`);
  return lines.join('\n');
}

export function decide(questions, probabilities, threshold) {
  const rows = questions.map(({ id, label }) => {
    const probability = Object.hasOwn(probabilities, id) ? probabilities[id] : null;
    if (probability === null) return { label, probability, status: STATUS.noAnswer };
    return { label, probability, status: probability >= threshold ? STATUS.applied : STATUS.below };
  });
  const answered = rows.filter((row) => row.probability !== null);
  return {
    applied: answered.filter((row) => row.status === STATUS.applied).map((row) => row.label),
    // fromEntries rather than assignment, so a label named __proto__ is kept as an ordinary key.
    probabilities: Object.fromEntries(answered.map((row) => [row.label, row.probability])),
    rows,
  };
}

export function summary({ subject, model, threshold, dryRun, applied, rows }) {
  const sorted = [...rows].sort((a, b) => (b.probability ?? -1) - (a.probability ?? -1));
  const noun = subject.kind === 'pull_request' ? 'Pull request' : 'Issue';
  const verdict = dryRun
    ? `Dry run: nothing was applied. Would apply: ${list(applied)}.`
    : `Applied: ${list(applied)}.`;
  return [
    `## Glance Labeler${dryRun ? ' (dry run)' : ''}`,
    '',
    `${noun} #${subject.number} · model \`${model}\` · threshold ${threshold}`,
    '',
    verdict,
    '',
    '| Label | Probability | Result |',
    '| --- | --- | --- |',
    ...sorted.map(
      ({ label, probability, status }) =>
        `| \`${cell(label)}\` | ${probability === null ? '—' : probability.toFixed(3)} | ${shownStatus(status, dryRun)} |`,
    ),
    '',
  ].join('\n');
}

const list = (labels) => (labels.length ? labels.map((label) => `\`${cell(label)}\``).join(', ') : 'nothing');
const cell = (text) => text.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
