import { round } from '../agents/copilot-pricing.js';
import { categoryOf, tagsOf } from '../definition/category.js';
import { AzhiError, ErrorClass } from '../lib/errors.js';
import { pendingApprovals } from './alerts.js';
import { audit } from './catalog.js';
import type { AppContext } from './context.js';
import { opencodeMajorSetting } from './repo-slots.js';

/**
 * Workspace summaries behind mission control's read endpoints (src/api/mission.ts) and the
 * assistant's tools (src/assistant/tools.ts), so both read the same numbers. Nothing here
 * returns a secret.
 */
const OPEN_STATES = ['queued', 'running', 'waiting', 'cancelling'];
const FAILED_STATES = ['failed', 'delivery_failed', 'expired'];

const RANK: Record<string, number> = { viewer: 0, operator: 1, author: 2, admin: 3, owner: 4 };
export const canDecide = (role: string, required: string) => (RANK[role] ?? -1) >= (RANK[required] ?? 1);

export async function nextSchedules(ctx: AppContext, workspaceId: string, limit?: number) {
  return (
    await ctx.pool.query(
      `SELECT s.id, w.slug AS workflow, s.cron, s.timezone, s.inputs, s.enabled, s.next_occurrence_at, s.created_at,
         (SELECT row_to_json(x) FROM (SELECT r.id, r.state, r.created_at FROM runs r WHERE r.occurrence_id LIKE s.id || '@%' ORDER BY r.created_at DESC LIMIT 1) x) AS last_run
       FROM schedules s JOIN workflows w ON w.id = s.workflow_id WHERE s.workspace_id=$1
       ORDER BY s.enabled DESC, s.next_occurrence_at NULLS LAST ${limit ? `LIMIT ${Number(limit)}` : ''}`,
      [workspaceId],
    )
  ).rows;
}

async function spend(ctx: AppContext, workspaceId: string, since: string) {
  const r = (
    await ctx.pool.query(
      `SELECT count(*)::int AS turns, count(*) FILTER (WHERE cost_label = 'unavailable')::int AS unpriced,
         COALESCE(SUM(cost), 0)::float8 AS cost, MAX(currency) AS currency,
         SUM(input_tokens)::float8 AS input_tokens, SUM(output_tokens)::float8 AS output_tokens, SUM(credits)::float8 AS credits
       FROM usage_records WHERE workspace_id=$1 AND at >= now() - $2::interval`,
      [workspaceId, since],
    )
  ).rows[0];
  // Unknown is not zero (spec section 11): with unpriced turns the total is a lower bound.
  return { turns: r.turns, unpriced_turns: r.unpriced, amount: r.turns ? r.cost : 0, currency: r.currency ?? 'USD', complete: r.unpriced === 0, input_tokens: r.input_tokens, output_tokens: r.output_tokens, credits: r.credits };
}

export async function workspaceOverview(ctx: AppContext, p: { workspaceId: string; role: string }) {
  const ws = p.workspaceId;
  const [open, recent, workers, approvals, today, week, schedules, byDay, byWorkflow] = await Promise.all([
    ctx.pool.query(`SELECT state, count(*)::int AS n FROM runs WHERE workspace_id=$1 AND state = ANY($2) GROUP BY state`, [ws, OPEN_STATES]),
    ctx.pool.query(`SELECT state, count(*)::int AS n FROM runs WHERE workspace_id=$1 AND ended_at >= now() - interval '24 hours' GROUP BY state`, [ws]),
    ctx.pool.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE last_heartbeat > now() - interval '30 seconds')::int AS online FROM workers WHERE workspace_id=$1`, [ws]),
    pendingApprovals(ctx, ws),
    spend(ctx, ws, '24 hours'),
    spend(ctx, ws, '7 days'),
    nextSchedules(ctx, ws, 5),
    // Runs started per UTC day over 28 days, so the app can compare the last 14 with the 14 before.
    ctx.pool.query(
      `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*)::int AS started, count(*) FILTER (WHERE ended_at IS NOT NULL)::int AS ended,
         count(*) FILTER (WHERE state='succeeded')::int AS succeeded, count(*) FILTER (WHERE state = ANY($2))::int AS failed
       FROM runs WHERE workspace_id=$1 AND created_at >= now() - interval '28 days' GROUP BY 1 ORDER BY 1`,
      [ws, FAILED_STATES],
    ),
    ctx.pool.query(
      `SELECT w.slug AS workflow, count(*)::int AS runs, count(*) FILTER (WHERE r.state='succeeded')::int AS succeeded
       FROM runs r JOIN workflow_versions v ON v.id = r.workflow_version_id JOIN workflows w ON w.id = v.workflow_id
       WHERE r.workspace_id=$1 AND r.created_at >= now() - interval '14 days' GROUP BY 1 ORDER BY runs DESC, workflow`,
      [ws],
    ),
  ]);
  const counts = (rows: Array<{ state: string; n: number }>) => Object.fromEntries(rows.map((r) => [r.state, r.n]));
  return {
    open: counts(open.rows),
    last_24h: counts(recent.rows),
    workers: workers.rows[0],
    approvals: { pending: approvals.length, mine: approvals.filter((a) => canDecide(p.role, a.role)).length },
    spend: { today, week },
    schedules: schedules.filter((s) => s.enabled),
    runs_by_day: byDay.rows,
    runs_by_workflow: byWorkflow.rows,
  };
}

/** Each workflow with the tags of its latest version and the category they pick (null when no tag names one). */
export async function workflowSummaries(ctx: AppContext, workspaceId: string) {
  const rows = (
    await ctx.pool.query(
      `SELECT w.slug, w.created_at,
         (SELECT row_to_json(x) FROM (SELECT v.id, v.version, v.draft, v.signature IS NOT NULL AS signed, v.created_at, v.definition->>'name' AS name, v.definition->>'description' AS description, v.definition->'tags' AS tags
            FROM workflow_versions v WHERE v.workflow_id = w.id ORDER BY v.version DESC LIMIT 1) x) AS latest,
         (SELECT row_to_json(x) FROM (SELECT v.id, v.version, v.signature IS NOT NULL AS signed, v.created_at
            FROM workflow_versions v WHERE v.workflow_id = w.id AND NOT v.draft ORDER BY v.version DESC LIMIT 1) x) AS published,
         (SELECT row_to_json(x) FROM (SELECT s.id, s.cron, s.timezone, s.enabled, s.next_occurrence_at FROM schedules s WHERE s.workflow_id = w.id LIMIT 1) x) AS schedule,
         (SELECT row_to_json(x) FROM (SELECT r.id, r.state, r.created_at FROM runs r JOIN workflow_versions v ON v.id = r.workflow_version_id
            WHERE v.workflow_id = w.id ORDER BY r.created_at DESC LIMIT 1) x) AS last_run
       FROM workflows w WHERE w.workspace_id=$1 ORDER BY w.slug`,
      [workspaceId],
    )
  ).rows;
  return rows.map((r) => {
    const tags = tagsOf(r.latest?.tags);
    return { ...r, latest: r.latest && { ...r.latest, tags }, category: categoryOf(tags) };
  });
}

export async function workflowVersions(ctx: AppContext, workspaceId: string, slug: string) {
  return (
    await ctx.pool.query(
      `SELECT v.id, v.version, v.draft, v.package_hash, v.signature IS NOT NULL AS signed, v.created_at, v.published_by
       FROM workflow_versions v JOIN workflows w ON w.id = v.workflow_id WHERE w.workspace_id=$1 AND w.slug=$2 ORDER BY v.version DESC`,
      [workspaceId, slug],
    )
  ).rows;
}

const SCOPE = `FROM usage_records u JOIN runs r ON r.id = u.run_id JOIN workflow_versions v ON v.id = r.workflow_version_id JOIN workflows w ON w.id = v.workflow_id`;
const per = (n: number | null, d: number) => (d > 0 && n !== null ? n / d : null);

/**
 * Measured model usage for the Usage page. Unknown stays null: no runs means no cost per run, no priced
 * tokens means no cost per token, and a total with unpriced turns is a lower bound (`complete: false`).
 * `by_day` and `by_workflow` keep their shape because the overview reads them too.
 */
export async function usageSummary(ctx: AppContext, workspaceId: string, days: number) {
  const window = `u.at >= now() - make_interval(days => $2)`;
  const previous = `u.at >= now() - make_interval(days => $2 * 2) AND u.at < now() - make_interval(days => $2)`;
  const totals = (when: string) =>
    ctx.pool.query(
      `SELECT count(*)::int AS turns, count(*) FILTER (WHERE u.cost_label='unavailable')::int AS unpriced, count(DISTINCT u.run_id)::int AS runs,
         COALESCE(SUM(u.cost),0)::float8 AS cost, SUM(u.input_tokens)::float8 AS input_tokens, SUM(u.output_tokens)::float8 AS output_tokens, SUM(u.credits)::float8 AS credits,
         SUM(u.cost) FILTER (WHERE u.cost_label<>'unavailable')::float8 AS priced_cost,
         SUM(u.input_tokens + u.output_tokens) FILTER (WHERE u.cost_label<>'unavailable')::float8 AS priced_tokens
       FROM usage_records u WHERE u.workspace_id=$1 AND ${when}`,
      [workspaceId, days],
    );
  const [byDay, byWorkflow, prevByWorkflow, series, unpriced, now, prev, month, monthByWorkflow, creditBudget] = await Promise.all([
    ctx.pool.query(
      `SELECT to_char(u.at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*)::int AS turns, count(*) FILTER (WHERE u.cost_label='unavailable')::int AS unpriced,
         COALESCE(SUM(u.cost),0)::float8 AS cost, SUM(u.input_tokens)::float8 AS input_tokens, SUM(u.output_tokens)::float8 AS output_tokens, SUM(u.credits)::float8 AS credits
       FROM usage_records u WHERE u.workspace_id=$1 AND ${window} GROUP BY 1 ORDER BY 1`,
      [workspaceId, days],
    ),
    ctx.pool.query(
      `SELECT w.slug AS workflow, count(DISTINCT u.run_id)::int AS runs, count(*)::int AS turns, count(*) FILTER (WHERE u.cost_label='unavailable')::int AS unpriced,
         COALESCE(SUM(u.cost),0)::float8 AS cost, SUM(u.input_tokens)::float8 AS input_tokens, SUM(u.output_tokens)::float8 AS output_tokens, SUM(u.credits)::float8 AS credits
       ${SCOPE} WHERE u.workspace_id=$1 AND ${window} GROUP BY 1 ORDER BY cost DESC`,
      [workspaceId, days],
    ),
    ctx.pool.query(
      `SELECT w.slug AS workflow, count(DISTINCT u.run_id)::int AS runs, COALESCE(SUM(u.cost),0)::float8 AS cost ${SCOPE} WHERE u.workspace_id=$1 AND ${previous} GROUP BY 1`,
      [workspaceId, days],
    ),
    ctx.pool.query(
      `SELECT w.slug AS workflow, to_char(u.at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, COALESCE(SUM(u.cost),0)::float8 AS cost, count(DISTINCT u.run_id)::int AS runs
       ${SCOPE} WHERE u.workspace_id=$1 AND ${window} GROUP BY 1, 2 ORDER BY 1, 2`,
      [workspaceId, days],
    ),
    ctx.pool.query(
      `SELECT u.provider, u.model, count(*)::int AS turns, array_agg(DISTINCT w.slug) AS workflows ${SCOPE}
       WHERE u.workspace_id=$1 AND ${window} AND u.cost_label='unavailable' GROUP BY 1, 2 ORDER BY turns DESC, 1, 2`,
      [workspaceId, days],
    ),
    totals(window),
    totals(previous),
    ctx.pool.query(
      `SELECT SUM(u.credits)::float8 AS credits, count(DISTINCT u.run_id) FILTER (WHERE u.credits IS NOT NULL)::int AS runs
       FROM usage_records u WHERE u.workspace_id=$1 AND u.at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AND $2::int > 0`,
      [workspaceId, days],
    ),
    ctx.pool.query(
      `SELECT w.slug AS workflow, SUM(u.credits)::float8 AS credits ${SCOPE}
       WHERE u.workspace_id=$1 AND u.credits IS NOT NULL AND u.at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AND $2::int > 0
       GROUP BY 1 ORDER BY credits DESC`,
      [workspaceId, days],
    ),
    ctx.pool.query(`SELECT 1 FROM budgets WHERE workspace_id=$1 AND unit='copilot_credits' AND $2::int > 0 LIMIT 1`, [workspaceId, days]),
  ]);
  const prevRuns = new Map(prevByWorkflow.rows.map((r) => [r.workflow as string, r]));
  const summarise = (t: Record<string, any>) => ({
    cost: t.cost as number,
    complete: t.unpriced === 0,
    turns: t.turns as number,
    unpriced: t.unpriced as number,
    runs: t.runs as number,
    input_tokens: t.input_tokens as number | null,
    output_tokens: t.output_tokens as number | null,
    credits: t.credits === null ? null : round(t.credits, 3),
    cost_per_run: per(t.turns ? t.cost : null, t.runs),
    cost_per_mtok: t.priced_tokens ? (t.priced_cost / t.priced_tokens) * 1e6 : null,
  });
  const nowTotals = summarise(now.rows[0]);
  const prevTotals = summarise(prev.rows[0]);
  const at = new Date();
  const monthCredits: number | null = month.rows[0].credits === null ? null : round(month.rows[0].credits, 3);
  const showCopilot = monthCredits !== null || nowTotals.credits !== null || creditBudget.rowCount! > 0;
  return {
    days,
    by_day: byDay.rows,
    by_workflow: byWorkflow.rows.map((w) => {
      const before = prevRuns.get(w.workflow);
      return {
        ...w,
        cost_per_run: per(w.turns ? w.cost : null, w.runs),
        turns_per_run: per(w.turns, w.runs),
        priced_pct: w.turns ? round(((w.turns - w.unpriced) / w.turns) * 100, 1) : null,
        prev_cost_per_run: before ? per(before.cost, before.runs) : null,
      };
    }),
    totals: { ...nowTotals, previous: { cost_per_run: prevTotals.cost_per_run, cost_per_mtok: prevTotals.cost_per_mtok } },
    cost_per_run_series: series.rows,
    unpriced_models: unpriced.rows.map((r) => ({ provider: r.provider, model: r.model, turns: r.turns, workflows: [...(r.workflows as string[])].sort() })),
    copilot: showCopilot
      ? {
          credits_month: monthCredits,
          runs_month: month.rows[0].runs as number,
          by_workflow: monthByWorkflow.rows.map((r) => ({ workflow: r.workflow as string, credits: round(r.credits, 3) })),
          days_elapsed: at.getUTCDate(),
          days_in_month: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 0)).getUTCDate(),
          pool: ctx.settings.copilotCreditPool ?? null,
        }
      : null,
  };
}

export async function auditLog(ctx: AppContext, workspaceId: string, q: { limit: number; before?: number }) {
  return (
    await ctx.pool.query(
      `SELECT seq::int AS seq, actor, kind, data, at FROM audit_events WHERE workspace_id=$1 AND ($2::bigint IS NULL OR seq < $2) ORDER BY seq DESC LIMIT $3`,
      [workspaceId, q.before ?? null, q.limit],
    )
  ).rows;
}

/** The OpenCode SDK major for every OpenCode step in the workspace, and the versions online workers have. */
export async function harnessSettings(ctx: AppContext, workspaceId: string) {
  const online = (
    await ctx.pool.query(`SELECT name, capabilities FROM workers WHERE workspace_id=$1 AND task_queue LIKE 'azhi-exec-%' AND last_heartbeat > now() - interval '30 seconds' ORDER BY name`, [workspaceId])
  ).rows as Array<{ name: string; capabilities: { opencodeMajors?: Record<string, { version: string }>; runtimes?: { opencode?: { version: string; major?: number } } } }>;
  const versions = (c: (typeof online)[number]['capabilities']) => ({
    1: c.opencodeMajors?.['1']?.version ?? (c.runtimes?.opencode && (c.runtimes.opencode.major ?? 1) === 1 ? c.runtimes.opencode.version : null),
    2: c.opencodeMajors?.['2']?.version ?? (c.runtimes?.opencode?.major === 2 ? c.runtimes.opencode.version : null),
  });
  return { opencode_major: await opencodeMajorSetting(ctx, workspaceId), workers: online.map((w) => ({ name: w.name, opencode: versions(w.capabilities) })) };
}

/** Turning a schedule on or off; the cron and inputs stay as published. The caller checks the role. */
export async function setScheduleEnabled(ctx: AppContext, workspaceId: string, id: string, enabled: boolean, actor: string) {
  const r = await ctx.pool.query(`UPDATE schedules SET enabled=$3 WHERE id=$1 AND workspace_id=$2 RETURNING id, enabled`, [id, workspaceId, enabled]);
  if (!r.rowCount) throw new AzhiError(ErrorClass.invalidInput, `schedule ${id} not found`);
  await audit(ctx, workspaceId, actor, 'schedule.changed', { id, enabled });
  return r.rows[0] as { id: string; enabled: boolean };
}
