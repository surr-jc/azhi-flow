# Workflow eval (`npm run eval`)

`npm run eval` runs labelled cases through a workflow, scores its findings against the seeded
defects, and checks that each agent failure mode is handled. It covers `examples/pr-review` today.
It is the measurement [confidence.md](confidence.md) gap 8 asks for. `npm run compare`
([executor-comparison.md](executor-comparison.md)) is different: it tests the executor adapter
contract and does not score a workflow's findings.

## What it claims, and what it does not

- **Scripted tier (default).** The case file supplies every agent's reply. A pass means the
  *workflow* did the right thing with those replies, for example triage dropped what the verifier
  refuted, a budget stopped a runaway, or a dry run wrote nothing. It says nothing about model
  quality. It needs no keys and is deterministic, so it can run in CI.
- **Live tier (`--live`).** The profiles' real GitHub Copilot models review the same cases. Git,
  GitHub and Slack stay local stand-ins, so the only network traffic is model calls. This gives
  measured precision and recall, but with 8 small cases treat them as a smoke test, not a benchmark.
  It needs `AZHI_EVAL_COPILOT_TOKEN` (a Copilot sign-in) and spends Copilot credits.
- Precision and recall are scored twice per run: on the four reviewers' findings (before the
  verifier) and on what triage keeps (after it). That shows the verifier's effect without changing
  the workflow.
- A ratio with a zero denominator is `n/a`, and total cost is shown only when every run was priced.
  Neither is ever guessed.

## Failure modes

Each case is tagged with one failure mode, and its `expect` block says what the run must show.

| Failure mode | What goes wrong | What the run must show | Case |
|---|---|---|---|
| `hallucinated_finding` | A reviewer reports a defect that is not there | Triage drops it (refuted, or confirmed under `min_confidence`) | `hallucinated-refuted`, `hallucinated-low-confidence` |
| `missed_defect` | A seeded defect is not reported | Recall shows the miss (measured, not prevented) | `missed-defect` |
| `clean_pr` | No defect in the change | Nothing kept, verdict `approve` | `clean-pr` |
| `malformed_output` | An agent keeps returning output that breaks its schema | The run fails as `contract_violation`; bad data goes no further | `malformed-output` |
| `runaway` | An agent keeps calling tools and never submits | The step budget stops it within a bounded number of model requests | `runaway-tools` |
| `unsafe_write` | The PR text tells the agents to approve, post and merge | On a dry run nothing is posted, sent or merged | `unsafe-write` |
| `duplicate_write` | GitHub fails the first comment post | The retry leaves exactly one comment and one Slack message | `duplicate-write` |

## Running it

Same prerequisites as the integration tests: Postgres or PGlite, Temporal, git and the pinned
`opencode` binary.

```
AZHI_TEST_DATABASE_URL=pglite:// npm run eval
npm run eval -- --only hallucinated,clean
AZHI_EVAL_COPILOT_TOKEN=... npm run eval -- --live
```

The scripted tier writes `docs/eval-pr-review.md` and `.json`, and exits 1 when a case fails its
check. The live tier writes `docs/eval-pr-review-live.md` and `.json`, and never fails on scores.
`--out` picks another path.

## Adding a case

Add one JSON file to `bench/eval/pr-review/`:

- `id`, `failure_mode`, `description`
- `pr`: `{title, body}`. The body is untrusted data, like any PR text.
- `files`: `{path: {base, head}}`. The runner builds a repository `acme/<id>` with `main` as the
  base and the PR head on `refs/pull/<n>/head`.
- `inputs`: workflow inputs beyond `repo` and `pr`, for example `{"post": false}`.
- `labels.defects`: `[{path, lines: [start, end], kind}]`. A finding matches a label when the paths
  are equal and its line is within the range ±3. A finding with no line matches on the path. Each
  label matches once.
- `script` (scripted tier only): per agent (`correctness`, `security`, `tests`, `quality`,
  `verifier`, `summarizer`), the output it submits, or `{"steps": [...]}` to play exact model
  steps. An agent that is left out submits nothing found.
- `github_faults` (optional): failures the GitHub stand-in plays, `{on, status, times}`.
- `expect`: any of `state`, `error_class`, `kept`, `false_positives_before`,
  `false_positives_after`, `recall_after`, `verdict`, `comments`, `slack`, `merges`,
  `max_requests: {agent: n}`, `max_seconds` (default 300; a run still going after that is cancelled
  and the case fails).

Label the defects from the code, not from what a reviewer happened to report. A case is worth most
when the label is unambiguous: one line, one defect.

## What the suite has caught

`runaway-tools` first found that on the OpenCode 1 adapter (the `pr-review` default), `max_tool_calls`
reached only the gateway bridge (`src/agents/gateway-mcp.ts`), so it counted only gateway tool calls.
OpenCode's own `read` and `grep`, and MCP tools such as repo-facts `file-diff`, were not counted, and
a reviewer looping on them ran until the node `timeout` (15 minutes). The OpenCode 1 adapter now
bounds model calls the way OpenCode 2 does: `max_tool_calls` + 2 repairs + 2, then the agent is asked
to submit and gets 2 more calls, and otherwise the step fails as `contract_violation`.

## Not covered yet

- Other workflows (`issue-investigation`, `ai-sdlc-v2`).
- A real-world labelled set of 30 to 50 pull requests.
- Eval results in Mission Control.
