import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApi } from '../src/api/app.js';
import { bootstrapLocal } from '../src/api/auth.js';
import { migrate } from '../src/db/migrate.js';
import { newId } from '../src/lib/ids.js';
import { createContext, type AppContext } from '../src/server/context.js';
import { createRun } from '../src/server/runs.js';
import { setSecret } from '../src/server/secrets.js';
import { resultText } from '../src/server/slack-runs.js';
import { parseRunQuery, statusText, whyText, type RunReport } from '../src/server/slack-status.js';
import { resolveVersion, uploadPackage, type VersionRow } from '../src/server/workflows.js';
import { startFakeAnthropic } from '../src/testing/fake-anthropic.js';
import { startFakeSlack } from '../src/testing/fake-slack.js';

/**
 * `@azhi status` and `@azhi why` in Slack. Runs in-process on PGlite with the fake Slack API: runs are
 * created and their recorded state is written directly, so no Temporal is needed.
 */
const LINK = 'http://x/ui/runs/run_1';
const report = (o: Partial<RunReport> = {}): RunReport => ({ runId: 'run_1', workflow: 'wf', state: 'failed', steps: null, running: [], waiting: [], failures: [], actions: [], children: [], ...o });
// Built at run time so no token-shaped literal sits in the source.
const TOKEN = `ghp_${'a1'.repeat(16)}`;

describe('parseRunQuery', () => {
  it('reads status and why, with an optional run id', () => {
    expect(parseRunQuery('status')).toEqual({ verb: 'status' });
    expect(parseRunQuery(' Why? ')).toEqual({ verb: 'why' });
    expect(parseRunQuery('why run_0abc?')).toEqual({ verb: 'why', runId: 'run_0abc' });
    expect(parseRunQuery('status `run_0abc`')).toEqual({ verb: 'status', runId: 'run_0abc' });
  });

  it('leaves everything else to the assistant, hostile text included', () => {
    for (const t of ['', 'why did it fail?', 'status of everything', 'run wf', 'status run_1 run_2', "status run_1'; DROP TABLE runs;--", 'why ../../etc/passwd', 'why <!channel>', `status run_${'a'.repeat(100)}`]) {
      expect(parseRunQuery(t), t).toBeUndefined();
    }
  });
});

describe('statusText', () => {
  it('shows live progress, and says unavailable for what was not recorded', () => {
    const t = statusText(report({ state: 'waiting', started_at: '2026-01-01T00:00:00Z', steps: { total: 3, succeeded: 2, failed: [] }, running: ['build'], waiting: ['gate'] }), LINK, Date.parse('2026-01-01T00:00:42Z'));
    expect(t).toContain('Duration: 42s so far');
    expect(t).toContain('Steps attempted: 3, succeeded: 2');
    expect(t).toContain('Running: `build`');
    expect(t).toContain('Waiting for approval: `gate`');
    expect(t).toContain(`<${LINK}|Open in mission control>`);
    expect(statusText(report({ state: 'failed' }), LINK)).toContain('Duration: unavailable');
  });
});

describe('whyText', () => {
  it('reports the run error, failed steps, unsettled writes and failed child runs', () => {
    const t = whyText(
      report({
        error: { class: 'permanent', message: 'boom', details: { node: 'open_pr' } },
        failures: [{ node: 'open_pr', attempt: 3, error: { class: 'permanent', message: 'boom' } }],
        actions: [{ node: 'open_pr', tool: 'github.open-pr@1', state: 'outcome_unknown', error: null }],
        children: [{ id: 'run_child', node: 'sub', state: 'failed' }],
      }),
      LINK,
    );
    expect(t).toContain('Run error at step `open_pr`: permanent: boom');
    expect(t).toContain('• `open_pr` (attempt 3): permanent: boom');
    expect(t).toContain('it may or may not have happened (error message unavailable)');
    expect(t).toContain('ask `@azhi why run_child`');
  });

  it('does not guess a reason, and does not call a run failed that has not', () => {
    expect(whyText(report(), LINK)).toContain('Reason: unavailable');
    expect(whyText(report({ state: 'succeeded' }), LINK)).toContain('no failure to explain');
    expect(whyText(report({ state: 'cancelled' }), LINK)).toContain('was cancelled');
    expect(whyText(report({ state: 'running' }), LINK)).toContain('has not failed');
  });

  it('redacts, escapes and caps recorded text, in the answer and in the posted result', () => {
    const message = `<!channel> used ${TOKEN} ${'e'.repeat(800)}`;
    const failures = Array.from({ length: 7 }, (_, i) => ({ node: `n${i}`, attempt: 1, error: { message: 'x' } }));
    for (const t of [whyText(report({ error: { message }, failures }), LINK), resultText({ workflow: 'wf', state: 'failed', error: { message } }, LINK)]) {
      expect(t).not.toContain(TOKEN);
      expect(t).toContain('[redacted]');
      expect(t).not.toContain('<!channel>');
    }
    expect(whyText(report({ failures }), LINK)).toContain('and 2 more');
    // A token that straddles the cut is redacted before the text is cut.
    expect(whyText(report({ error: { message: `${'p'.repeat(485)} ${TOKEN}` } }), LINK)).not.toContain('ghp_');
  });
});

const SECRET = 'shh-status';
const profile = `model: {provider: anthropic, name: default, credential: anthropic-api-key}\nmax_turns: 2\ninstructions: |\n  Summarise the notes.\n`;
const schema = JSON.stringify({ type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false });
const workflow = `schema_version: "2.0"
id: standup-summary
name: Standup summary
trigger: {manual: true}
inputs:
  type: object
  properties: {notes: {type: string}}
nodes:
  - id: summarise
    type: agent
    profile: summariser@1
    input: {ref: inputs.notes}
    output_schema: schemas/summary.json
    budget: {max_output_tokens: 1000, max_tool_calls: 0}
`;
const b64 = (s: string) => Buffer.from(s).toString('base64');

describe('status and why in a Slack thread', () => {
  let ctx: AppContext;
  let app: ReturnType<typeof buildApi>;
  let fake: Awaited<ReturnType<typeof startFakeAnthropic>>;
  let slack: Awaited<ReturnType<typeof startFakeSlack>>;
  let ws: string;
  let version: VersionRow;
  const prompts: string[] = [];
  let n = 0;

  const user = async (role: string, slackUser: string) => ctx.pool.query(`INSERT INTO users(id, workspace_id, display_name, role, slack_user_id) VALUES ($1,$2,$3,$4,$5)`, [newId('usr'), ws, role, role, slackUser]);

  /** A run in `state`, bound to the thread `threadTs` when one is given. */
  const run = async (state: string, o: { thread?: string; error?: object } = {}) => {
    const { runId } = await createRun(ctx, ws, { version, inputs: { notes: 'private-input' }, trigger: 'api', createdBy: null, interpreterBuild: 'test' });
    await ctx.pool.query(`UPDATE runs SET state=$2, error=$3, started_at=now() - interval '5 seconds' WHERE id=$1`, [runId, state, o.error ? JSON.stringify(o.error) : null]);
    if (o.thread) await ctx.pool.query(`INSERT INTO slack_run_threads(run_id, workspace_id, channel, thread_ts, requested_by, slack_user_id) VALUES ($1,$2,'C-RUN',$3,'u','U0OP')`, [runId, ws, o.thread]);
    return runId;
  };

  const event = async (text: string, o: { user?: string; thread_ts?: string; dm?: boolean; event_id?: string; ts?: string } = {}) => {
    const ts = o.ts ?? `1700200${String(++n).padStart(3, '0')}.000100`;
    const body = {
      type: 'event_callback',
      event_id: o.event_id ?? `Ev${ts}`,
      event: { type: o.dm ? 'message' : 'app_mention', ...(o.dm ? { channel_type: 'im' } : {}), user: o.user ?? 'U0VIEW', channel: o.dm ? 'D-ONE' : 'C-RUN', text: o.dm ? text : `<@U0BOT> ${text}`, ts, ...(o.thread_ts ? { thread_ts: o.thread_ts } : {}) },
    };
    const raw = JSON.stringify(body);
    const stamp = String(Math.floor(Date.now() / 1000));
    const headers = { 'content-type': 'application/json', 'x-slack-request-timestamp': stamp, 'x-slack-signature': `v0=${createHmac('sha256', SECRET).update(`v0:${stamp}:${raw}`).digest('hex')}` };
    expect((await app.inject({ method: 'POST', url: '/v1/slack/events', headers, payload: raw })).statusCode).toBe(200);
    return o.thread_ts ?? ts;
  };
  const inThread = (ts: string) => slack.messages.filter((m) => m.thread_ts === ts);
  const reply = async (ts: string, count = 1) => {
    for (let i = 0; i < 300; i++) {
      if (inThread(ts).length >= count) return inThread(ts)[count - 1]!.text;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('timed out');
  };
  const assistant = (enabled: boolean) => ctx.pool.query(`UPDATE workspaces SET settings = jsonb_set(settings, '{slack_assistant}', $2::jsonb) WHERE id=$1`, [ws, JSON.stringify({ enabled })]);

  beforeAll(async () => {
    fake = await startFakeAnthropic({
      script: (r) => {
        prompts.push(r.system);
        return [{ text: 'from the assistant' }];
      },
    });
    slack = await startFakeSlack();
    const dataDir = mkdtempSync(join(tmpdir(), 'azhi-slack-status-'));
    ctx = createContext({ databaseUrl: 'pglite://memory', dataDir, artifactDir: join(dataDir, 'artifacts'), anthropicApiUrl: fake.url, slackApiUrl: slack.url, builderProvider: undefined, builderModel: undefined });
    await migrate(ctx.pool);
    await bootstrapLocal(ctx);
    ws = (await ctx.pool.query(`SELECT id FROM workspaces LIMIT 1`)).rows[0].id;
    app = buildApi({ ctx, interpreterBuild: 'test' });
    await user('viewer', 'U0VIEW');
    await user('operator', 'U0OP');
    await setSecret(ctx, ws, 'anthropic-api-key', 'sk-test', 'test');
    await setSecret(ctx, ws, 'slack-bot-token', 'xoxb-test', 'test');
    await setSecret(ctx, ws, 'slack-signing-secret', SECRET, 'test');
    const up = await uploadPackage(ctx, ws, { workflow: 'workflow.yaml', files: { 'workflow.yaml': b64(workflow), 'profiles/summariser@1.yaml': b64(profile), 'schemas/summary.json': b64(schema) } }, 'test');
    if (!up.ok) throw new Error('upload failed');
    version = (await resolveVersion(ctx, ws, up.version.id))!;
    // Commands on, assistant off: the signature verifies and only the fixed commands answer.
    await ctx.pool.query(`UPDATE workspaces SET settings = jsonb_set(settings, '{slack_commands}', '{"enabled":true,"workflows":[]}'::jsonb) WHERE id=$1`, [ws]);
  }, 120_000);
  afterAll(async () => {
    await app?.close();
    await fake?.close();
    await slack?.close();
  });

  it('answers status and why about the thread’s run, to any linked user, without the assistant', async () => {
    const thread = '1700300001.000100';
    const id = await run('failed', { thread, error: { class: 'permanent', message: 'the build broke', details: { node: 'summarise' } } });
    await ctx.pool.query(
      `INSERT INTO node_attempts(workspace_id, run_id, node_id, attempt, state, error) VALUES ($1,$2,'summarise',1,'failed','{"class":"transient","message":"first try"}'), ($1,$2,'summarise',2,'failed','{"class":"permanent","message":"the build broke"}')`,
      [ws, id],
    );
    await event('status', { thread_ts: thread });
    const status = await reply(thread);
    expect(status).toContain(`*standup-summary* \`${id}\`: failed`);
    expect(status).toContain('failed: `summarise`');
    await event('why', { thread_ts: thread });
    const why = await reply(thread, 2);
    expect(why).toContain('• `summarise` (attempt 2): permanent: the build broke');
    expect(why).not.toContain('first try');
    expect(why).not.toContain('private-input');
    expect(prompts).toHaveLength(0);
  });

  it('reads a failure recorded only as an event, and an unsettled write from the ledger', async () => {
    const thread = '1700300002.000100';
    const id = await run('delivery_failed', { thread });
    await ctx.pool.query(`INSERT INTO run_events(workspace_id, run_id, kind, node_id, data) VALUES ($1,$2,'node.failed','gate','{"error":{"class":"internal","message":"no one answered"}}')`, [ws, id]);
    await ctx.pool.query(
      `INSERT INTO actions(id, workspace_id, run_id, node_id, tool, effect, operation_hash, idempotency_key, state, fence) VALUES ($1,$2,$3,'tell','slack.post-message@1','write-dedupable','h','k','outcome_unknown',1)`,
      [newId('act'), ws, id],
    );
    await event('why', { thread_ts: thread });
    const why = await reply(thread);
    expect(why).toContain('• `gate`: internal: no one answered');
    expect(why).toContain('it may or may not have happened');
  });

  it('takes a run id in a DM, and picks the newest of a thread with several runs', async () => {
    const thread = '1700300003.000100';
    const older = await run('succeeded', { thread });
    const newer = await run('running', { thread });
    await ctx.pool.query(`UPDATE slack_run_threads SET created_at = now() - interval '1 minute' WHERE run_id=$1`, [older]);
    await event('status', { thread_ts: thread });
    const latest = await reply(thread);
    expect(latest).toContain(`\`${newer}\`: running`);
    expect(latest).toContain('This thread has 2 runs');
    const dm = await event(`why ${older}`, { dm: true });
    expect(await reply(dm)).toContain('no failure to explain');
  });

  it('tells an unlinked user nothing, and hides runs of another workspace', async () => {
    const thread = '1700300004.000100';
    const id = await run('failed', { thread, error: { message: 'secret detail' } });
    await event('why', { thread_ts: thread, user: 'U0NOBODY' });
    const refused = await reply(thread);
    expect(refused).toContain('not linked');
    expect(refused).not.toContain('secret detail');

    await ctx.pool.query(`INSERT INTO workspaces(id, name) VALUES ('ws_other','other')`);
    await ctx.pool.query(`UPDATE runs SET workspace_id='ws_other' WHERE id=$1`, [id]);
    const dm = await event(`why ${id}`, { dm: true });
    const hidden = await reply(dm);
    expect(hidden).toContain('There is no run');
    expect(hidden).not.toContain('secret detail');
  });

  it('answers a resent event once', async () => {
    const thread = '1700300005.000100';
    await run('queued', { thread });
    await event('status', { thread_ts: thread, event_id: 'EvSame', ts: '1700300005.000200' });
    await reply(thread);
    await event('status', { thread_ts: thread, event_id: 'EvSame', ts: '1700300005.000200' });
    await new Promise((r) => setTimeout(r, 500));
    expect(inThread(thread)).toHaveLength(1);
  });

  it('explains the usage when there is no run and the assistant is off', async () => {
    const dm = await event('why', { dm: true });
    expect(await reply(dm)).toContain('@azhi status <run_id>');
  });

  it('hands other messages to the assistant, which is told the thread’s run', async () => {
    await assistant(true);
    const thread = '1700300006.000100';
    const id = await run('failed', { thread });
    const asked = async (count: number) => {
      for (let i = 0; i < 300 && prompts.length < count; i++) await new Promise((r) => setTimeout(r, 50));
      expect(prompts).toHaveLength(count);
      return prompts.at(-1)!;
    };
    await event('why did it fail?', { thread_ts: thread, user: 'U0OP' });
    expect(await asked(1)).toContain(`This Slack thread follows run \`${id}\``);
    // With no run to answer about, a bare "why" is a follow-up in the chat.
    await event('why', { dm: true, user: 'U0OP' });
    expect(await asked(2)).not.toContain('This Slack thread follows run');
  });
});
