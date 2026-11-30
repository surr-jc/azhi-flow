# Run workflows from Slack

Type `/azhi run <workflow> key=value ...` in Slack. Azhi Flow starts the workflow as you, then follows it in
one Slack thread: the run's approvals are asked there, and its final result is posted there once.

This builds on [approvals in Slack](mission-control-plan.md): the same bot token, signing secret and
Slack-user-to-Azhi-user link. To chat with the assistant in Slack instead of starting runs, see
[chat with the assistant in Slack](slack-assistant.md).

## Set up

1. Secrets: `slack-bot-token` (scope `chat:write`) and `slack-signing-secret` (the app's signing secret).
2. In the Slack app, add a slash command `/azhi` with the request URL shown under **System, Slack, Run workflows from
   Slack** in mission control (`<public url>/v1/slack/commands`).
   Without a public URL, use [Socket Mode](slack-assistant.md#no-public-url-socket-mode) instead of request URLs.
3. Link each person's Slack user to their Azhi Flow user on the Users page.
4. As an admin, turn on **Allow runs from Slack** and list the workflow slugs Slack may start. Nothing can be
   started until a slug is listed. Optionally set a channel ID for the threads; otherwise the thread is created in
   the channel where the command was typed (the bot must be a member).

### Tagging the app

Instead of (or as well as) the slash command, people can tag the app in a channel it has been invited to:

```
@azhi run quality-report
@azhi run pr-review repo=acme/api pr=123
```

Setup, in the Slack app: turn on **Event Subscriptions**, set the request URL to `<public url>/v1/slack/events`
(Slack sends a signed check that the server answers, so enable the setting and set both secrets first), subscribe
to the bot event `app_mention`, and add the scope `app_mentions:read`.

The checks and the result are the same as for the command, with two differences: the message you typed is the
thread root (so replies, approvals and the result appear under it), and a refusal is answered in that thread
because a mention has no private reply. Mentions by bots and resent events are ignored.

## What happens

| Step | Behaviour |
| --- | --- |
| Verify | The request must carry a valid Slack signature (5 minute window). Anything else is a 401. |
| Who | The Slack user must be linked to an enabled Azhi Flow user with the `operator` role or above. |
| What | The workflow slug must be on the allowlist. The newest **published** version runs, so a draft cannot be started from Slack. |
| Start | The run starts through the same path as `POST /v1/runs`: plan blockers, budgets and role checks all apply. |
| Thread | A message in the channel opens the thread. Approvals for this run are asked in it, with the usual buttons. |
| Result | When the run ends, one message with the state, the duration, how many steps succeeded (and which failed) and a link to mission control. A run the Slack assistant starts after you press Confirm posts its result in that conversation's thread the same way. |

Refusals (unlinked user, low role, not allowed, usage errors, blockers) are private replies and start nothing.
Slack resends a command it thinks timed out; those retries are ignored so a run starts once.

## Ask about a run

In a run's thread, ask:

```
@azhi status
@azhi why
```

Elsewhere, name the run: `@azhi status <run_id>` or `@azhi why <run_id>`. In a direct message no mention is
needed. This needs the Event Subscriptions setup under "Tagging the app" (plus `message.im` and the `im:history`
scope for direct messages); the `/azhi` command does not answer these, because Slack does not run slash commands
inside threads. No new setting is needed: it works when runs from Slack or the Slack assistant is turned on.

- **`status`** replies with the state, the duration, the steps attempted so far, what is running or waiting for
  approval, and a link to mission control.
- **`why`** replies, for a run that failed, expired or failed to deliver, with the recorded run error, each failed
  step's latest error, any external write that failed or whose outcome is unknown, and any failed subworkflow run to
  ask about next. No model is involved and no cause is inferred: what was not recorded reads "unavailable".
- Any Slack user linked to an enabled Azhi Flow user may ask, whatever their role. Runs of other workspaces are not
  visible.
- If a thread has several runs, the newest is shown and the reply says so.
- Only these exact forms are fixed commands. Something like "why did it fail?" goes to the
  [assistant](slack-assistant.md) if it is on, which is told which run the thread follows.

The replies are seen by everyone in the channel, including people who are not Azhi Flow users. Run inputs, outputs
and transcripts are not posted. Error messages have token-shaped strings redacted, which does not catch every kind of
sensitive text, so choose the channel with that in mind.

## Inputs are data

Everything after the workflow slug is untrusted text. It only becomes string inputs: keys must look like
identifiers, at most 20 pairs, values at most 1000 characters, quoted values may contain spaces. The workflow is
chosen by exact slug, never by a version, path or tool name taken from the text.

## Reading the result

The result line shows the run state and duration. A duration or error that is not recorded reads
"unavailable"; nothing is guessed.

## Not included

Progress posted as each step runs, `cancel` as a command or a mention, and `status` or `why` as a slash command.
