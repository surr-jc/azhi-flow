---
name: try-it
model: sonnet
description: Runs the real app after a user-visible change, drives it in the browser pane (web/) or the CLI, and saves screenshots or command output as evidence. Use after a UI, API or CLI change, before /code-review, and when a plan's blast radius is deep.
argument-hint: "[KEY] [what to check]"
---

# Try it

Tests prove the code; this proves the feature. Use the app the way a user would and keep the proof.

## Evidence folder

`.claude/work/<KEY>/evidence/` (or `.claude/work/evidence/` with no key). Name files by step:
`01-<step>.png`, `02-<step>.txt`. Do not commit them.

## What to check

From the plan's acceptance criteria and "Evidence I will produce", or from `$ARGUMENTS`. Write the list
(happy path first, then one or two error paths) before starting.

## Web (`web/` or a server route it shows)

1. Start a configuration from `.claude/launch.json` with the preview tools: `web-dev` for UI-only work
   (port 5173), `azhi` for the full server (port 7410). Never start servers with Bash.
2. Drive the page in the browser pane: navigate, click, fill. Read state with `read_page`/`get_page_text`
   rather than guessing from screenshots.
3. For each step, save a screenshot to the evidence folder and note what it proves.
4. Check `read_console_messages` (errors only) and the server logs; any error fails the step.
5. Stop the server you started.

## CLI

Run each command from source and save its output:

```bash
npm run azhi -- <cmd> [args] > .claude/work/<KEY>/evidence/01-<step>.txt 2>&1; echo "exit=$?" >> .claude/work/<KEY>/evidence/01-<step>.txt
```

Check the exit code and the lines that prove the behaviour, not just "no error".

## Rules

- No secrets in screenshots or saved output; never print env values.
- Use test data only; nothing merges, closes or force-pushes.
- If the app will not start, report the first error line and stop. Do not fix code here.

## Report

| Step | Expected | Seen | Evidence file | PASS/FAIL |
|---|---|---|---|---|

Overall: **PASS / FAIL**, and any check you could not run, with why.
