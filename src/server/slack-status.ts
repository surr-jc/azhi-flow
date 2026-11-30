import { redactor } from '../agents/transcript.js';
import { postMessage } from '../gateway/tools/slack.js';
import { clip, escapeMrkdwn, runLink } from '../gateway/tools/slack-format.js';
import { LIVE_STATES } from '../runtime/types.js';
import { audit } from './catalog.js';
import type { AppContext } from './context.js';
import { getRunDetail } from './runs.js';
import { resolveSecret } from './secrets.js';
import { stepSummary, type StepSummary } from './slack-runs.js';
import { linkedSlackUser } from './slack-start.js';

/**
 * `@azhi status` and `@azhi why` (docs/slack-runs.md): fixed answers about a run, built only from what
 * was recorded; no model is involved. The text is untrusted: it only picks the verb and, optionally, a run id.
 */
export interface RunQuery {
  verb: 'status' | 'why';
  runId?: string;
}

export const RUN_QUERY_USAGE = 'Ask in a run’s thread with `@azhi status` or `@azhi why`, or name the run: `@azhi status <run_id>`.';
const QUERY = /^(status|why)(?:\s+`?(run_[A-Za-z0-9_-]{1,76})`?)?\s*\??$/i;
const MAX_ITEMS = 5;
const MAX_MESSAGE = 500;
const FAILED_STATES = ['failed', 'delivery_failed', 'expired'];

/** Only the exact form is a command; anything else (such as "why did it fail?") is left to the assistant. */
export function parseRunQuery(text: string): RunQuery | undefined {
  const m = QUERY.exec(text.trim());
  if (!m) return undefined;
  return { verb: m[1]!.toLowerCase() as RunQuery['verb'], ...(m[2] ? { runId: m[2] } : {}) };
}

/** The runs bound to a Slack thread, newest first. */
export async function threadRuns(ctx: AppContext, workspaceId: string, channel: string, threadTs: string): Promise<string[]> {
  return (
    await ctx.pool.query(`SELECT run_id FROM slack_run_threads WHERE workspace_id=$1 AND channel=$2 AND thread_ts=$3 ORDER BY created_at DESC, run_id DESC`, [workspaceId, channel, threadTs])
  ).rows.map((r) => r.run_id as string);
}

/** The run a query is about: the one it names, else the newest in this thread. `others` counts the rest in the thread. */
export async function queryTarget(ctx: AppContext, workspaceId: string, q: RunQuery, channel: string, threadTs: string): Promise<{ runId: string; others: number } | undefined> {
  if (q.runId) return { runId: q.runId, others: 0 };
  const [newest, ...rest] = await threadRuns(ctx, workspaceId, channel, threadTs);
  return newest ? { runId: newest, others: rest.length } : undefined;
}

export interface RecordedError {
  class?: unknown;
  message?: unknown;
  details?: { node?: unknown } | null;
}

export interface RunReport {
  runId: string;
  workflow: string;
  state: string;
  started_at?: string | Date | null;
  ended_at?: string | Date | null;
  error?: RecordedError | null;
  steps: StepSummary | null;
  running: string[];
  waiting: string[];
  failures: Array<{ node: string; attempt: number | null; error: RecordedError | null }>;
  actions: Array<{ node: string; tool: string; state: string; error: RecordedError | null }>;
  children: Array<{ id: string; node: string | null; state: string }>;
}

const redact = redactor([]);
/** Recorded text made safe for a channel: token-shaped strings redacted before it is cut, then escaped. */
export const safeText = (s: string, n: number) => escapeMrkdwn(clip(redact(s), n));
const code = (s: string) => `\`${safeText(s, 80)}\``;

function list<T>(items: T[], line: (x: T) => string): string[] {
  return [...items.slice(0, MAX_ITEMS).map(line), ...(items.length > MAX_ITEMS ? [`• and ${items.length - MAX_ITEMS} more`] : [])];
}

function errorText(e: RecordedError | null | undefined): string {
  const message = typeof e?.message === 'string' && e.message ? safeText(e.message, MAX_MESSAGE) : 'error message unavailable';
  return typeof e?.class === 'string' && e.class ? `${safeText(e.class, 60)}: ${message}` : message;
}

function duration(r: RunReport, now: number): string {
  const live = (LIVE_STATES as string[]).includes(r.state);
  const start = r.started_at ? new Date(r.started_at).getTime() : NaN;
  const end = r.ended_at ? new Date(r.ended_at).getTime() : live ? now : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 'unavailable';
  return `${Math.round((end - start) / 1000)}s${live ? ' so far' : ''}`;
}

const heading = (r: RunReport) => `*${safeText(r.workflow, 100)}* ${code(r.runId)}: ${r.state.replace('_', ' ')}`;

export function statusText(r: RunReport, link: string, now = Date.now()): string {
  const lines = [heading(r), `Duration: ${duration(r, now)}`];
  // Only steps with a recorded attempt are counted, so the total is not the workflow's step count.
  lines.push(r.steps ? `Steps attempted: ${r.steps.total}, succeeded: ${r.steps.succeeded}${r.steps.failed.length ? `, failed: ${r.steps.failed.slice(0, MAX_ITEMS).map(code).join(', ')}` : ''}` : 'Steps: none recorded yet');
  if (r.running.length) lines.push(`Running: ${r.running.slice(0, MAX_ITEMS).map(code).join(', ')}`);
  if (r.waiting.length) lines.push(`Waiting for approval: ${r.waiting.slice(0, MAX_ITEMS).map(code).join(', ')}`);
  if (FAILED_STATES.includes(r.state)) lines.push(`Ask \`@azhi why ${safeText(r.runId, 80)}\` for the reason.`);
  return [...lines, `<${link}|Open in mission control>`].join('\n');
}

export function whyText(r: RunReport, link: string): string {
  const lines = [heading(r)];
  if (!FAILED_STATES.includes(r.state)) {
    if (r.state === 'succeeded') lines.push('The run succeeded, so there is no failure to explain.');
    else if (r.state === 'cancelled') lines.push('The run was cancelled.');
    else lines.push('The run has not failed.');
  } else {
    const at = typeof r.error?.details?.node === 'string' ? ` at step ${code(r.error.details.node)}` : '';
    // A delivery failure has no run-level error: the failed steps below say what happened.
    if (r.error) lines.push(`Run error${at}: ${errorText(r.error)}`);
    else if (!r.failures.length) lines.push('Reason: unavailable (no error was recorded).');
    if (r.failures.length) {
      lines.push('*Failed steps*', ...list(r.failures, (f) => `• ${code(f.node)}${f.attempt === null ? '' : ` (attempt ${f.attempt})`}: ${errorText(f.error)}`));
    }
  }
  if (r.actions.length) {
    lines.push(
      '*External actions*',
      ...list(r.actions, (a) => `• ${code(a.tool)} in ${code(a.node)}: ${a.state === 'outcome_unknown' ? 'outcome unknown, it may or may not have happened' : 'failed'} (${errorText(a.error)})`),
    );
  }
  const failedChildren = r.children.filter((c) => FAILED_STATES.includes(c.state));
  if (failedChildren.length) {
    lines.push('*Failed subworkflow runs*', ...list(failedChildren, (c) => `• ${c.node ? `${code(c.node)}: ` : ''}ask \`@azhi why ${safeText(c.id, 80)}\``));
  }
  return [...lines, `<${link}|Open in mission control>`].join('\n');
}

/** Everything the two answers need about one run of this workspace. */
export async function runReport(ctx: AppContext, workspaceId: string, runId: string): Promise<RunReport | undefined> {
  const d = await getRunDetail(ctx, workspaceId, runId);
  if (!d) return undefined;
  const latest = new Map<string, { node_id: string; attempt: number; state: string; error: RecordedError | null }>();
  for (const a of d.attempts) if ((latest.get(a.node_id)?.attempt ?? 0) <= a.attempt) latest.set(a.node_id, a);
  const failures = new Map<string, RunReport['failures'][number]>();
  for (const a of latest.values()) if (a.state === 'failed') failures.set(a.node_id, { node: a.node_id, attempt: a.attempt, error: a.error });
  // Some steps (approvals, loops, subworkflows) can fail without an attempt row; their error is only on the event.
  const events = (await ctx.pool.query(`SELECT node_id, data FROM run_events WHERE run_id=$1 AND workspace_id=$2 AND kind='node.failed' ORDER BY seq`, [runId, workspaceId])).rows as Array<{ node_id: string; data: { error?: RecordedError } }>;
  for (const e of events) {
    const known = failures.get(e.node_id);
    if (!known) failures.set(e.node_id, { node: e.node_id, attempt: null, error: e.data.error ?? null });
    else known.error ??= e.data.error ?? null;
  }
  const live = (LIVE_STATES as string[]).includes(d.run.state);
  return {
    runId,
    workflow: d.run.workflow,
    state: d.run.state,
    started_at: d.run.started_at,
    ended_at: d.run.ended_at,
    error: d.run.error,
    steps: await stepSummary(ctx, runId),
    running: live ? [...latest.values()].filter((a) => a.state === 'running').map((a) => a.node_id) : [],
    waiting: live ? d.approvals.filter((a) => a.decision === null).map((a) => a.node_id as string) : [],
    failures: [...failures.values()],
    actions: d.actions.filter((a) => a.state === 'failed' || a.state === 'outcome_unknown').map((a) => ({ node: a.node_id, tool: a.tool, state: a.state, error: a.error })),
    children: d.children.map((c) => ({ id: c.id, node: c.parent_node_id, state: c.state })),
  };
}

/** Answers in the thread. Any linked, enabled user may ask: every role can read runs in mission control. */
export async function replyRunQuery(
  ctx: AppContext,
  workspaceId: string,
  a: { query: RunQuery; target: { runId: string; others: number }; slackUser: string; channel: string; threadTs: string; ts: string },
  log: (m: string) => void = () => {},
): Promise<void> {
  try {
    const token = await resolveSecret(ctx, workspaceId, 'slack-bot-token');
    if (!token) throw new Error("the secret 'slack-bot-token' is not set");
    const post = (text: string) => postMessage({ token: token.value, apiUrl: ctx.settings.slackApiUrl }, { channel: a.channel, threadTs: a.threadTs, text, dedupeKey: `run-query:${a.channel}:${a.ts}` });
    if (!(await linkedSlackUser(ctx, workspaceId, a.slackUser))) return void (await post('Your Slack user is not linked to Azhi Flow. An admin can link it on the Users page.'));
    const report = await runReport(ctx, workspaceId, a.target.runId);
    if (!report) return void (await post(`There is no run \`${safeText(a.target.runId, 80)}\` in this workspace.`));
    const link = runLink(ctx.settings.publicUrl, report.runId);
    const answer = a.query.verb === 'why' ? whyText(report, link) : statusText(report, link);
    const note = a.target.others ? `\n_This thread has ${a.target.others + 1} runs; this is the newest. Name a run id to ask about another._` : '';
    await post(answer + note);
  } catch (e) {
    log(`slack runs: could not answer a ${a.query.verb} question: ${(e as Error).message}`);
    await audit(ctx, workspaceId, null, 'slack.run_query_failed', { run: a.target.runId, error: clip((e as Error).message, 500) }).catch(() => undefined);
  }
}
