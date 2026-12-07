import { kindOf } from './kinds.js';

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

export function selection({ only = [], excludes = [] } = {}) {
  if (only.length && excludes.length) throw new Error('only-labels and exclude-labels cannot be used together.');
  return { isOnly: only.length ? matcher(only) : () => true, isExcluded: matcher(excludes) };
}

export function selectCandidates(labels, { only = [], excludes = [], currentLabels = [] } = {}) {
  const { isOnly, isExcluded } = selection({ only, excludes });
  const present = new Set(currentLabels.map(canonical));
  const candidates = [];
  const skipped = [];

  for (const { name, description } of labels) {
    const text = description?.trim();
    if (present.has(canonical(name))) skipped.push({ label: name, probability: null, status: STATUS.present });
    else if (!isOnly(name)) skipped.push({ label: name, probability: null, status: STATUS.notOnly });
    else if (isExcluded(name)) skipped.push({ label: name, probability: null, status: STATUS.excluded });
    else if (!text) skipped.push({ label: name, probability: null, status: STATUS.undescribed });
    else candidates.push({ name, description: text });
  }
  return { candidates, skipped };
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
  const noun = kindOf(subject.kind).heading;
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
