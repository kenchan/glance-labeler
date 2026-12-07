# Glance Labeler

Labels issues and pull requests by what their title and body say, judging only by metadata the repository already
has on GitHub. For every label that has a description, it asks a decision model one yes/no question built from that
description, with the repository's name and description as context, and adds the labels whose probability reaches
a threshold. There is no prompt or configuration file: to change what it decides, edit the descriptions. It only
adds labels; it never removes, comments or edits.

| Input to the model | From |
| --- | --- |
| Name and description of each label, one question per label | The repository's labels |
| Name and description of the repository | The repository's About |
| Title, and body up to 6,000 characters | The issue or pull request |
| Changed files, one path-and-line-count line each, at most 100; never the diff | Pull requests only |

Nothing else is sent: no comments, no diff, no other metadata. Labels without a description, and labels already on
the issue or pull request, are not asked about.

| Output | Content |
| --- | --- |
| Labels added | Those at or above `threshold`; none with `dry-run` |
| `labels` | JSON array of the labels applied, or that would be with `dry-run` |
| `probabilities` | JSON object of the probability for each label asked |
| `model` | The model as the API reported it |
| Job Summary | Every label with its probability and result |

## Quick start

Store a [TypeSafe](https://docs.typesafe.ai) API key as a secret (`gh secret set TYPESAFE_API_KEY`), give your
labels precise descriptions and the repository a description (its About text), and add
`.github/workflows/label.yml`:

```yaml
name: Label

on:
  issues:
    types: [opened] # or [labeled], with `if: github.event.label.name == 'needs-triage'` on the job
  workflow_dispatch:
    inputs:
      issue:
        description: Issue or pull request number
        required: true
        type: number

permissions: {}

jobs:
  label:
    runs-on: ubuntu-slim
    permissions:
      issues: write
      pull-requests: write # only for pull request numbers
    steps:
      - uses: kenchan/glance-labeler@v0
        with:
          api-key: ${{ secrets.TYPESAFE_API_KEY }} # Jev by default; for another API, see Endpoints
          issue-number: ${{ inputs.issue }}
          exclude-labels: duplicate, invalid, wontfix
          dry-run: true # remove once the probabilities in the Job Summary look right
```

With a [lockfile](https://docs.github.com/en/actions/concepts/security/workflow-dependency-lockfiles)
(`gh actions-lock`), the tag is locked to a commit.

## Pull requests

Labelling a pull request needs `pull-requests: write`; `issues: write` alone is refused.

- **Pull requests from branches of the repository:** trigger on `pull_request`. Forks and Dependabot get no
  secrets there, so skip them with
  `if: github.event.pull_request.head.repo.full_name == github.repository && github.event.pull_request.user.login != 'dependabot[bot]'`.
- **Pull requests from forks too:** trigger on `pull_request_target`, which runs with your secrets. That is safe
  only because the action never checks out or runs pull request code; do not add a step that does. On a public
  repository GitHub blocks this event until an
  [Actions policy](https://docs.github.com/en/actions/how-tos/administer/control-workflow-execution) allows it
  (Settings → Actions → Policies, restrict events to the workflow's events); without one the run ends in
  `startup_failure`.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `api-key` | *(required)* | API key for the endpoint. |
| `endpoint` | `https://api.typesafe.ai/v1/systemone` | Full `https` URL; its path picks the API format. |
| `model` | *(from `endpoint`)* | Model to ask. See [Endpoints](#endpoints). |
| `threshold` | `0.8` | Apply a label at or above this probability. |
| `only-labels` | *(all)* | Consider only these labels, comma- or newline-separated. A trailing `*` matches a prefix. |
| `exclude-labels` | *(none)* | Never apply these labels. Same syntax; cannot be combined with `only-labels`. |
| `dry-run` | `false` | `true` writes the Job Summary and outputs, and applies nothing. |
| `issue-number` | *(from the event)* | Issue or pull request to label, for `workflow_dispatch`. |
| `github-token` | `${{ github.token }}` | Needs `issues: write` for an issue, `pull-requests: write` for a pull request. |

## Endpoints

| API | `endpoint` | `model` default |
| --- | --- | --- |
| TypeSafe Jev (default) | `https://api.typesafe.ai/v1/systemone` | `jev-1.13.0` |
| OpenAI Decisions | `https://api.openai.com/v1/decisions` | `gpt-6-luna` |
| Lolipop! AI Gateway (Jev) | `https://ai-gateway.lolipop.jp/v1/systemone` | set `model: typesafe/jev-latest` |

A path ending in `/decisions` speaks the OpenAI format, one ending in `/systemone` speaks Jev's. The OpenAI API
takes at most 400 questions per request; narrow a large label set with `only-labels`.

## Security

- **Exclude every label that gates automation** (`safe-to-test`, `automerge`, `approved`, anything a bot acts on)
  with `exclude-labels` or `only-labels`. Anyone who can open an issue can steer the model through its text.
- **Never treat a label the model added as an authorization decision.**
- **The inputs above and the API key are sent to `endpoint`.** Redirects are refused, so they go nowhere else.

## License

MIT. The question wording and design come from
[yamadashy/jev-labeler-action](https://github.com/yamadashy/jev-labeler-action) (MIT, Kazuki Yamada).
