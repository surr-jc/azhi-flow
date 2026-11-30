---
name: handoff
model: haiku
description: Writes a short handoff note (Done, Stuck, Tried, Next, Files touched) so a fresh session or another person can pick up the work. Use before /clear, at the end of a session, or when stuck.
argument-hint: "[KEY]"
---

# Handoff

Write what the next session needs and nothing else. `/prime` reads this file first.

## Where

- With a key: `.claude/work/<KEY>/handoff.md`
- Without one: `.claude/work/handoff.md`

Overwrite the file; it is the current state, not a log.

## Gather (cheap, no full logs)

```bash
git status --short
git diff --stat HEAD
git log -5 --oneline
```

Read the plan in `.claude/plans/` for the key, if there is one, to know which tasks are left.

## Write

```markdown
# Handoff: <KEY or short title>   (<date>, branch <branch>)

## Done
- <what is finished and verified, with the check that proved it>

## Stuck
- <what is blocked, the exact error line, and who or what can unblock it>

## Tried
- <approaches that failed and why, so nobody repeats them>

## Next
1. <first concrete step, with file or command>

## Files touched
- `path/to/file` - <one line on the change>
```

## Rules

- At most 40 lines. Facts, file paths and commands; no narrative.
- "Stuck" and "Tried" say "none" rather than being dropped.
- Unknown is "unknown", never guessed (CLAUDE.md).
- Do not commit the file.

## Report

The path written and the first "Next" step.
