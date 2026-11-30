# Failure modes

A run can finish green and still not have done its job. This page lists seven ways that happens, what Azhi does
about each one, and how `azhi plan` reports it for a workflow. The list follows "7 Ways AI Agents Fail in
Production (and How to Catch Each One)" (machinelearningmastery.com, November 2026). That article gives a
regression check for each failure: a fault fixture that must be caught and a control that must pass.
`test/failure-modes.test.ts` has those checks for this platform.

## In the run plan

`azhi plan` prints a **failure modes** block, and the run plan API returns it as `failure_modes`. Each mode gets
one label:

- **enforced**: the platform stops this failure for this workflow.
- **partial**: some paths are covered and others are not. The detail names the uncovered steps.
- **unobservable**: the platform cannot see this failure. Cover it with an eval set (docs/eval.md) or an
  approval.
- **not_applicable**: the workflow has nothing this mode applies to, for example no writes.

The labels are read from the compiled plan (`src/plan/failure-modes.ts`). Like policy coverage, they never claim
more than the code enforces.

## The seven modes

| # | Mode | What Azhi does | Label |
|---|---|---|---|
| 1 | Wrong tool contract | The gateway validates tool arguments. Agent output is checked against `output_schema`, with at most 2 repairs. | enforced |
| 2 | Wrong or stale evidence | Agents may cite only the excerpts they were given, from pinned dataset revisions. Nothing checks extracted values against their source. | partial with datasets, otherwise unobservable |
| 3 | Untrusted text treated as a command | Compile-time taint rule. Event-mapped trigger inputs are taint sources unless the `inputs` schema limits them to a number, a boolean or an `enum`. | enforced |
| 4 | Call crosses a permission boundary | The run token allows only each step's declared tools. That an approval binds to the exact payload written is not yet proven by a test. | partial |
| 5 | Retry repeats a side effect | Exactly-once action ledger. A harness changing a checkout (`workspace.mode: write`) is outside the ledger. | enforced, or partial with write checkouts |
| 6 | False "done" | An agent step with `completes_with` cannot submit its output until each named write tool has returned a receipt. | enforced with `completes_with`, otherwise partial |
| 7 | Loop with no progress | A step stops (`budget_exceeded`, "no progress") when it repeats the same call with the same result a third time. Repeated failing calls stop as before. `max_tool_calls` bounds loops of changing calls. | enforced with `max_tool_calls`, otherwise partial |

## `completes_with`

An agent step that exists to make a write names that write:

```yaml
- id: file-ticket
  type: agent
  profile: triager@1
  tools: [jira.create@1]
  completes_with: [jira.create@1]
  output_schema: schemas/ticket.json
```

If the agent submits its result before `jira.create@1` has succeeded, the submission is refused with a
`contract_violation` and counts as a repair. After 2 repairs the step fails. The compiler rejects a
`completes_with` entry that is not in the step's `tools`, or that is a read tool. In a test run with mocked
writes, a mocked call counts as the receipt.

Leave `completes_with` off a step that may correctly decide not to write, such as a review that finds nothing to
post. The plan then labels mode 6 partial for that step.

For coding steps, a passing test command is not the same as a working program. `workspace.smoke` runs the changed
program once after the tests pass and records the result as evidence (docs/smoke-runs.md). It does not change the
mode 6 label: it proves only what its command exercises.

## No-progress detection

Both the built-in model agent (`src/agents/model-agent.ts`) and the gateway bridge used by harness executors
(`src/agents/gateway-mcp.ts`) keep a count of each successful call, keyed by tool, arguments and result. When
one call comes back unchanged for the third time, the step stops (`MAX_NO_PROGRESS` in `src/agents/limits.ts`).
A poll that should wait for a change belongs in a loop node with an exit rule, not in repeated agent calls.

## Not built yet

- Grounding checks for mode 2: comparing extracted values against their source document.
- A conformance test showing that an approved payload is the payload written (mode 4).
- Failure-mode labels in Mission Control. Today they appear in `azhi plan` and the run plan API only.
