export const MAX_BODY_CHARS = 6000;
export const MAX_FILES = 100;

const cut = (body) =>
  body.length > MAX_BODY_CHARS ? `${body.slice(0, MAX_BODY_CHARS).toWellFormed()}\n\n[truncated]` : body;

// Paths and line counts only, no patches: jev-labeler measured that diffs cost tokens without improving any label.
export function diffStatText(diffStat) {
  const lines = diffStat
    .slice(0, MAX_FILES)
    .map(({ path, status, additions, deletions }) => `${status}  ${path}  +${additions} -${deletions}`);
  const rest = diffStat.length - lines.length;
  if (rest > 0) lines.push(`and ${rest} more files`);
  return lines.join('\n');
}

// jev-labeler-action's wording, not reworded: its accuracy was measured with exactly this sentence.
const question = (noun) => (label, description) =>
  `A maintainer triaging this ${noun} would put the label "${label}" on it. ` +
  `The repository describes that label as: "${description}".`;

export const KINDS = {
  issue: {
    heading: 'Issue',
    question: question('GitHub issue'),
    input: ({ title, body }) => ({ title, body: cut(body) }),
  },
  pull_request: {
    heading: 'Pull request',
    question: question('GitHub pull request'),
    input: ({ title, body, diffStat }) => ({ title, body: cut(body), files: diffStatText(diffStat) }),
  },
};

export function kindOf(kind) {
  if (!Object.hasOwn(KINDS, kind)) throw new Error(`Unknown kind "${kind}"; expected ${Object.keys(KINDS).join(' or ')}.`);
  return KINDS[kind];
}

export function modelInput({ repository, item }) {
  const kind = kindOf(item.kind);
  // Checked rather than inferred, so that a mistyped evaluation case fails instead of sending a different input.
  if ((item.kind === 'pull_request') !== Array.isArray(item.diffStat)) {
    throw new Error('A pull request carries a diffStat array, and an issue carries none.');
  }
  const description = typeof repository.description === 'string' ? repository.description.trim() : '';
  return {
    repository: { name: repository.name, ...(description ? { description } : {}) },
    kind: item.kind,
    ...kind.input({ ...item, title: item.title ?? '', body: item.body ?? '' }),
  };
}
