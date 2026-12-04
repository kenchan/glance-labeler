# Glance Labeler

Named after the chick sexer, who sorts a hatchling at a single glance: this action looks once at an issue or pull
request and sorts it into your labels.

A companion to [actions/labeler](https://github.com/actions/labeler). Where that one labels by changed paths,
Glance Labeler labels by what the title and body say. For every repository label that has a description, it asks
a decision model one yes/no question, built from that description, and adds the labels whose probability clears a
threshold.

- **No configuration file.** The label descriptions you already keep on GitHub are the whole configuration.
  A label without a description is never applied.
- **Only probabilities come back.** The model returns one number per label, never text. A hostile issue body can
  at worst earn a wrong label: there is no comment to hijack, no command to run, no tool to call.
- **Only adds.** It never removes a label, comments, edits, or closes anything.
- **No dependencies.** Plain JavaScript on the runner's Node 24. Nothing to install, nothing bundled.

Two decision APIs are supported, chosen by the endpoint's path:

| API | `endpoint` | `model` |
| --- | --- | --- |
| [OpenAI Decisions](https://developers.openai.com/api/reference/resources/decisions/methods/create) (default) | `https://api.openai.com/v1/decisions` | `gpt-6-luna` |
| [TypeSafe Jev](https://docs.typesafe.ai) | `https://api.typesafe.ai/v1/systemone` | `jev-1.13.0` |

A path ending in `/decisions` speaks the OpenAI format; one ending in `/systemone` speaks Jev's. Any proxy or
gateway that relays one of these APIs under the same path works by pointing `endpoint` at it.

## Quick start

1. Store the API key as a repository secret:

   ```sh
   gh secret set OPENAI_API_KEY
   ```

2. Give your labels descriptions. The description is the prompt: a precise one labels precisely.

   `duplicate`, `invalid` and `wontfix` record a maintainer's decision rather than anything the text says, so
   they are excluded by default. Labels such as `question` or `good first issue` are judged like any other.

3. Add `.github/workflows/label.yml`:

   ```yaml
   name: Label

   on:
     issues:
       types: [opened]

   permissions: {}

   jobs:
     label:
       runs-on: ubuntu-latest
       permissions:
         issues: write
       steps:
         - uses: kenchan/glance-labeler@<commit-sha> # v0
           with:
             api-key: ${{ secrets.OPENAI_API_KEY }}
   ```

   Pin the action to a full commit SHA, as with any third-party action.

The next issue gets every described label whose probability is `0.8` or higher. The run's **Job Summary** shows
the probability of each label. Add `dry-run: true` to see those numbers without touching the issue.

To use Jev instead:

```yaml
- uses: kenchan/glance-labeler@<commit-sha> # v0
  with:
    api-key: ${{ secrets.TYPESAFE_API_KEY }}
    endpoint: https://api.typesafe.ai/v1/systemone
    model: jev-1.13.0
```

## Triage an existing issue

### On demand, by number

Run it from the Actions tab (or `gh workflow run triage.yml -f issue=123`) for any issue or pull request:

```yaml
name: Triage

on:
  workflow_dispatch:
    inputs:
      issue:
        description: Issue or pull request number
        required: true
        type: number

permissions: {}

jobs:
  label:
    runs-on: ubuntu-latest
    permissions:
      issues: write
      pull-requests: write # only if you also pass pull request numbers
    steps:
      - uses: kenchan/glance-labeler@<commit-sha> # v0
        with:
          api-key: ${{ secrets.OPENAI_API_KEY }}
          issue-number: ${{ inputs.issue }}
```

### When a label is added

Put `needs-triage` on an issue and the action labels it:

```yaml
name: Triage

on:
  issues:
    types: [labeled]

permissions: {}

jobs:
  label:
    if: github.event.label.name == 'needs-triage'
    runs-on: ubuntu-latest
    permissions:
      issues: write
    steps:
      - uses: kenchan/glance-labeler@<commit-sha> # v0
        with:
          api-key: ${{ secrets.OPENAI_API_KEY }}
```

The `if:` matters: without it every label added by hand would trigger a run. Labels the action adds itself do
not, because changes made with `GITHUB_TOKEN` never start a workflow. `needs-triage` stays on the issue; the
action does not remove labels, and does not ask about labels already on the issue.

## Pull requests

The same action on `pull_request_target`, which also works for pull requests from forks. Besides the title and
body, the model sees the changed files read from the API, one `git diff --stat`-like line each:

```text
modified  README.md  +12 -3
added  src/new.js  +40 -0
```

At most 100 files are listed, followed by `and N more files` when there are more. Diff contents are never sent.

```yaml
on:
  pull_request_target:
    types: [opened]

permissions: {}

jobs:
  label:
    runs-on: ubuntu-latest
    permissions:
      issues: write
      pull-requests: write
    steps:
      - uses: kenchan/glance-labeler@<commit-sha> # v0
        with:
          api-key: ${{ secrets.OPENAI_API_KEY }}
```

`pull_request_target` runs with your secrets and a write token. That is safe here only because the action never
checks out or runs pull request code. **Do not add a step that does.**

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `api-key` | *(required)* | API key for the endpoint. |
| `model` | `gpt-6-luna` | Model to ask. |
| `endpoint` | `https://api.openai.com/v1/decisions` | Full URL; its path picks the API format. |
| `threshold` | `0.8` | Apply a label at or above this probability. |
| `exclude-labels` | `duplicate, invalid, wontfix` | Labels never to apply, newline- or comma-separated. `''` excludes nothing. |
| `dry-run` | `false` | Write the summary and outputs, apply nothing. |
| `issue-number` | *(from the event)* | Issue or pull request to label, for `workflow_dispatch`. |
| `github-token` | `${{ github.token }}` | Needs `issues: write`, plus `pull-requests: write` for pull requests. |

Labels already on the issue, excluded labels and labels without a description are not sent to the model.
Bodies longer than 6000 characters are truncated.

## Outputs

| Output | Description |
| --- | --- |
| `labels` | JSON array of the labels applied (or that would be, in a dry run). |
| `probabilities` | JSON object of label to probability, for every label evaluated. |
| `model` | The model that answered, as the API reported it. |

## How a label is asked

Each described label becomes one question, worded as in
[jev-labeler-action](https://github.com/yamadashy/jev-labeler-action), whose accuracy was measured with it:

> A maintainer triaging this GitHub issue would put the label "bug" on it. The repository describes that label
> as: "Something isn't working".

All questions go in one request, alongside `{ kind, title, body }` (plus `files` for a pull request) as structured
data. With the OpenAI API they
are `predicate` questions; with Jev, `noul` questions. A refused or missing answer means the label is not applied.

## Security

- The model's whole reply is one number per label. Nothing in an issue can become a comment, a command or a tool
  call.
- The issue is read from the event payload (or the REST API) inside the action, never through a shell.
  `issue-number` must be a plain number.
- Text from the issue and the API is never written to the log unescaped, so it cannot inject workflow commands.
- Requests leave the runner for two places only: the GitHub API and `endpoint`.

## Development

```sh
node --test
```

The tests mock both HTTP APIs; no key is needed.

## License

MIT. The question wording and overall design come from
[yamadashy/jev-labeler-action](https://github.com/yamadashy/jev-labeler-action) (MIT, Kazuki Yamada).
