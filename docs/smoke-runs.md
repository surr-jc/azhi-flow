# Smoke runs, scope checks and follow-ups

Tests that pass do not show that the program runs. A small change can quietly grow into a large one. An agent that
notices an unrelated bug tends to fix it in the same diff. This page covers three checks for those cases in coding
steps and in the delivery workflows (`ai-sdlc-v2`, `sdlc-lean`, `sdlc-universal`).

## `workspace.smoke`

A write-mode agent step can name a command that runs the changed program the way a user would:

```yaml
workspace:
  repo: {ref: inputs.repo}
  ref: HEAD
  mode: write
  test:
    command: npm test
    attempts: 3
  smoke:
    command: npm run azhi -- validate examples/ai-sdlc-v2   # start it, call it, print what it returned
    timeout: 3m                                              # default 2m
```

- It runs once after the tests pass (or after the agent submits, when there is no `test`), in the checkout, with
  the same environment as the tests: no secrets.
- Its exit code and the end of its output (redacted, at most 8,000 characters) are in the step's output as
  `workspace.smoke` (`status`, `command`, `exit_code`, `output`).
- If it fails, the output goes back to the agent once. A second failure is reported, not retried.
- The command comes from the workflow, never from the agent or the ticket. It needs `mode: write`; the compiler
  refuses it on a read-only checkout.
- `azhi plan` lists it as `unobservable`: it proves only what the command exercises.

In the delivery workflows, `finalize` adds a "Smoke run" line to the evidence record. A failed smoke run flags the
pull request for a person and shows its output.

## Files changed outside the plan

`finalize` compares the changed files with the plan's files (`plan.files` in `sdlc-lean` and `sdlc-universal`,
`planned_files` in `ai-sdlc-v2`). A changed file that is not planned, is not a test file and is not named in the
deviations is listed under "Files changed outside the plan" in the pull request and in `files_outside_plan`. More
than `max_outside_plan` such files (default 2, a config value in `ai-sdlc-v2`) flags the pull request for a person.
It never blocks: a change may truly need a file the plan missed, and the deviations say why.

## Follow-ups

The engineer's report has `follow_ups`: problems it noticed outside the plan and left alone (title, reason, files;
at most 10). The engineer is told not to go looking for them. They appear in the pull request under "Noticed, not
done here". Nothing files them as issues; a person decides which are worth a ticket.

## Decisions in the design

Next to `open_questions` (the decisions that are a person's: scope, behaviour a user can see, data and migrations,
public APIs and defaults), the plan lists `decisions_made`: the calls the planner made itself, with a reason each.
Both show at the design review, so the approver can overturn a decision before any code is written.

## Harness size in the run plan

For each OpenCode step, `azhi plan` prints a `context` line: an estimate of the harness's size in tokens (four
characters each). The agent and command files count every turn, each skill once loaded. Above 12,000 estimated
tokens the line is highlighted as a hint to trim rules the model no longer needs. It is an estimate, never a count,
and it never blocks. The run plan API returns it as `harness_context`.
