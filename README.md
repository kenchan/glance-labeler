# Glance Labeler

Named after the chick sexer, who sorts a hatchling at a single glance: this action looks once at an issue or pull
request and sorts it into your labels.

A companion to [actions/labeler](https://github.com/actions/labeler). Where that one labels by changed paths,
Glance Labeler labels by what the title and body say. For every repository label that has a description, it asks
a decision model one yes/no question, built from that description, and adds the labels whose probability clears a
threshold.

- **No configuration file.** The label descriptions you already keep on GitHub are the whole configuration.
  A label without a description is never applied.
- **No generated text.** The model answers each question with a probability, not with prose. The action reads
  nothing else from the reply but the model's name, which it reduces to a safe character set. There is no comment
  to hijack, no command to run, no tool to call.
- **Only adds.** It never removes a label, comments, edits, or closes anything.
- **No dependencies.** Plain JavaScript on the runner's Node 24. Nothing to install, nothing bundled.

Two decision APIs are supported, chosen by the endpoint's path:

| API | `endpoint` | `model` (when omitted) |
| --- | --- | --- |
| [OpenAI Decisions](https://developers.openai.com/api/reference/resources/decisions/methods/create) (default) | `https://api.openai.com/v1/decisions` | `gpt-6-luna` |
| [TypeSafe Jev](https://docs.typesafe.ai) | `https://api.typesafe.ai/v1/systemone` | `jev-1.13.0` |

A path ending in `/decisions` speaks the OpenAI format; one ending in `/systemone` speaks Jev's. Any proxy or
gateway that relays one of these APIs under the same path works by pointing `endpoint` at it. The endpoint must be
`https`, and redirects are refused.

## Quick start

1. Store the API key as a repository secret:

   ```sh
   gh secret set OPENAI_API_KEY
   ```

2. Give your labels descriptions. The description is the prompt: a precise one labels precisely.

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
             dry-run: true # remove once the probabilities in the Job Summary look right
             exclude-labels: duplicate, invalid, wontfix # GitHub's default labels, which a maintainer decides
   ```

   No release or `v0` tag exists yet. Pin the action to a full commit SHA, as with any third-party action.

Start with `dry-run: true`: each new issue then gets a **Job Summary** with the probability of every label
evaluated and what would be applied, and nothing is touched. Drop `dry-run` and it adds every described label whose
probability is `0.8` or higher.

To use Jev instead, point `endpoint` at it; `model` then defaults to `jev-1.13.0`:

```yaml
- uses: kenchan/glance-labeler@<commit-sha> # v0
  with:
    api-key: ${{ secrets.TYPESAFE_API_KEY }}
    endpoint: https://api.typesafe.ai/v1/systemone
    exclude-labels: duplicate, invalid, wontfix
```

Through a gateway, use its endpoint and its name for the model. For example, Lolipop! AI Gateway relays Jev:

```yaml
- uses: kenchan/glance-labeler@<commit-sha> # v0
  with:
    api-key: ${{ secrets.GATEWAY_API_KEY }}
    endpoint: https://ai-gateway.lolipop.jp/v1/systemone
    model: typesafe/jev-latest
    exclude-labels: duplicate, invalid, wontfix
```

An alias such as `jev-latest` follows new versions, so the probabilities, and the threshold that suits them, can
shift when it moves. Prefer a versioned name when the gateway offers one.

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
      pull-requests: write # only needed for pull request numbers
    steps:
      - uses: kenchan/glance-labeler@<commit-sha> # v0
        with:
          api-key: ${{ secrets.OPENAI_API_KEY }}
          issue-number: ${{ inputs.issue }}
          exclude-labels: duplicate, invalid, wontfix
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
          exclude-labels: duplicate, invalid, wontfix
```

The `if:` matters: without it every label added by hand would trigger a run. With the default `GITHUB_TOKEN`, the
labels the action adds do not trigger workflows, so there is no loop. Pass a personal access token or an app token
as `github-token` and they do. `needs-triage` stays on the issue; the action does not remove labels, and does not
ask about labels already on the issue.

Pick one entry point. An issue opened with `needs-triage` already on it, as an issue template can do, fires both
`opened` and `labeled`, so a repository with both workflows asks about it twice.

## Pull requests

Besides the title and body, the model sees the changed files read from the API, one `git diff --stat`-like line
each:

```text
modified  README.md  +12 -3
added  src/new.js  +40 -0
```

At most 100 files are listed, followed by `and N more files` when there are more. Diff contents are never sent.

For pull requests from branches of the repository itself, use `pull_request`:

```yaml
on:
  pull_request:
    types: [opened]

permissions: {}

jobs:
  label:
    # Forks and Dependabot get no secrets on pull_request, so api-key would be empty.
    if: github.event.pull_request.head.repo.full_name == github.repository && github.event.pull_request.user.login != 'dependabot[bot]'
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write # to read the changed files and add labels
    steps:
      - uses: kenchan/glance-labeler@<commit-sha> # v0
        with:
          api-key: ${{ secrets.OPENAI_API_KEY }}
          exclude-labels: duplicate, invalid, wontfix
```

A pull request's labels are added through the Issues API, yet `issues: write` alone is refused for a pull request;
it takes `pull-requests: write`.

To label pull requests from forks too, trigger on `pull_request_target` instead, with the same job and no `if:`. It
runs with your secrets and a write token, whoever opened the pull request. That is safe here only because the action
never checks out or runs pull request code. **Do not add a step that does.**

On a public repository, GitHub blocks `pull_request_target` by default: the run ends in `startup_failure`, with
"GitHub restricts `pull_request_target` on public repositories by default" on the run page. Allow it for this one
workflow with an [Actions policy](https://docs.github.com/en/actions/how-tos/administer/control-workflow-execution):
under **Settings → Actions → Policies**, add an active policy that targets the workflow's path, for example
`.github/workflows/label.yml`, and restricts events to `pull_request_target`. The event rule is an allowlist, so name
every event that workflow is triggered by. The same policy through the API:

```sh
gh api -X POST repos/OWNER/REPO/actions/policies -H 'X-GitHub-Api-Version: 2026-03-10' --input - <<'EOF'
{
  "name": "Allow pull_request_target for labelling",
  "enforcement": "active",
  "conditions": { "workflow_path": { "include": [".github/workflows/label.yml"], "exclude": [] } },
  "rules": [{ "type": "restrict_action_events", "parameters": { "allowed_events": ["pull_request_target"] } }]
}
EOF
```

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `api-key` | *(required)* | API key for the endpoint. |
| `model` | *(from `endpoint`)* | Model to ask. `gpt-6-luna` for `/decisions`, `jev-1.13.0` for `/systemone`. |
| `endpoint` | `https://api.openai.com/v1/decisions` | Full `https` URL; its path picks the API format. |
| `threshold` | `0.8` | Apply a label at or above this probability. |
| `only-labels` | *(all labels)* | Consider only these labels, newline- or comma-separated. |
| `exclude-labels` | *(none)* | Labels never to apply, newline- or comma-separated. |
| `dry-run` | `false` | `true` writes the summary and outputs, and applies nothing. |
| `issue-number` | *(from the event)* | Issue or pull request to label, for `workflow_dispatch`. |
| `github-token` | `${{ github.token }}` | Needs `issues: write` for an issue, `pull-requests: write` for a pull request. |

In both lists a trailing `*` matches a prefix (`kind/*`, `A-*`); no other character is a wildcard. The two lists
cannot be used together.

A large label set can ask more questions than the API accepts in one request (the OpenAI Decisions API takes 400);
narrow it with `only-labels`, for example `only-labels: kind/*, sig/*`.

Labels already on the issue, labels outside `only-labels`, excluded labels and labels without a description are not
sent to the model.
Bodies longer than 6000 characters are truncated.

## Outputs

| Output | Description |
| --- | --- |
| `labels` | JSON array of the labels applied (or that would be, in a dry run). |
| `probabilities` | JSON object of label to probability, for the labels evaluated that got an answer. |
| `model` | The model that answered, as the API reported it, reduced to a safe character set. |

The summary and outputs are written after the labels are added, so a failed write fails the job instead of being
reported as applied.

## How a label is asked

Each described label becomes one question, worded as in
[jev-labeler-action](https://github.com/yamadashy/jev-labeler-action):

> A maintainer triaging this GitHub issue would put the label "bug" on it. The repository describes that label
> as: "Something isn't working".

Its accuracy was measured there for issues of one project, with Jev. It has not been measured with the OpenAI
API, nor for pull requests here, which is one more reason to start with a dry run.

All questions go in one request, alongside `{ kind, title, body }` (plus `files` for a pull request) as structured
data. With the OpenAI API they are `predicate` questions; with Jev, `noul` questions. A refused, missing or
out-of-range answer means the label is not applied. A reply from which no answer at all can be read fails the job.

## Security

> [!WARNING]
> **Anyone who can open an issue or pull request can steer the model through its text.** A model-applied label is
> never an authorization boundary. Keep every label that gates automation out of reach, with `only-labels` or
> `exclude-labels`: `safe-to-test`, `automerge`, `approved`, and any label that a bot or another workflow acts on.

- The model's reply is read for probabilities and the model name only. Nothing in an issue can become a comment,
  a command or a tool call.
- The issue is read from the event payload (or the REST API) inside the action, never through a shell.
  `issue-number` must be a plain number.
- Text from the issue and the APIs is never written to the log unescaped, so it cannot inject workflow commands.
  Error messages show the endpoint without its query string or credentials.
- Requests go to two places only: the GitHub API and `endpoint`. Redirects from `endpoint` are refused, so the
  API key and the issue text cannot be forwarded to another host.

## Development

```sh
node --test
```

The tests mock both HTTP APIs; no key is needed.

## License

MIT. The question wording and overall design come from
[yamadashy/jev-labeler-action](https://github.com/yamadashy/jev-labeler-action) (MIT, Kazuki Yamada).
