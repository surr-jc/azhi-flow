import type { AgentNode, RetrieveNode } from '../definition/types.js';
import { poolPosition, round } from '../agents/copilot-pricing.js';
import { settings, type Settings } from '../config/settings.js';
import { pinDatasets } from '../knowledge/datasets.js';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type pg from 'pg';
import { tx } from '../db/pool.js';
import { AzhiError, ErrorClass } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { buildRunPlan, type RunPlanReport } from '../plan/run-plan.js';
import type { ExecutionPlan } from '../compiler/plan.js';
import { loopRounds } from '../plan/loop-rounds.js';
import { checkResume } from '../plan/resume-check.js';
import type { RunInput, RunSnapshot } from '../runtime/types.js';
import { loadCatalog, loadToolRevision } from './catalog.js';
import { resolveVersion } from './workflows.js';
import { runRepos } from './repo-slots.js';
import { runWorktrees } from './local-folders.js';
import type { ToolSpec } from '../gateway/types.js';
import { contentHash } from '../lib/hash.js';
import type { AppContext } from './context.js';
import type { VersionRow } from './workflows.js';

const ajv = new Ajv2020({ allErrors: true, strict: false });

export interface CreateRunOptions {
  version: VersionRow;
  inputs: Record<string, unknown>;
  trigger: RunSnapshot['trigger'];
  createdBy: string | null;
  referenceTime?: Date;
  occurrenceId?: string;
  test?: boolean;
  /** `azhi test-node`: run only this node, with upstream outputs from fixtures. */
  testNode?: { node: string; fixtures: Record<string, unknown> };
  interpreterBuild: string;
  /** The run plan already built for this request; built here when absent (schedules). */
  plan?: RunPlanReport;
  /** A subworkflow run: its parent, and no outbox entry (the parent's workflow starts it as a child). */
  parent?: NonNullable<RunSnapshot['parent']>;
  /** Provider and model chosen for this run, for steps whose profile says `name: default`; overrides the workflow's model_defaults. */
  modelDefaults?: NonNullable<RunSnapshot['model_defaults']>;
  /** Resumes an earlier run: its succeeded steps are carried over and not run again. */
  resume?: NonNullable<RunSnapshot['resume']>;
}

/**
 * Creates a run and its outbox entry in one transaction. The outbox dispatcher starts the
 * Temporal workflow, so a crash between the two never loses a run or starts one twice.
 * A schedule occurrence ID makes creation idempotent.
 */
function sameExceptRepos(a: ToolSpec, b: ToolSpec): boolean {
  const strip = ({ revision: _r, ...t }: ToolSpec) => ({ ...t, transport: { ...t.transport, config: { ...((t.transport as { config?: object }).config ?? {}), repos: null } } });
  return contentHash(strip(a)) === contentHash(strip(b));
}

export async function createRun(ctx: AppContext, workspaceId: string, o: CreateRunOptions): Promise<{ runId: string; created: boolean }> {
  const schema = o.version.plan.inputsSchema;
  if (schema) {
    const validate = ajv.compile(schema);
    if (!validate(o.inputs)) throw new AzhiError(ErrorClass.invalidInput, `inputs do not match the workflow's input schema: ${ajv.errorsText(validate.errors)}`);
  }
  const catalog = await loadCatalog(ctx, workspaceId);
  const toolRevisions: Record<string, number> = {};
  for (const n of o.version.plan.nodes) if (n.tool) toolRevisions[n.tool.ref] = n.tool.revision ?? catalog.revisions.get(n.tool.ref) ?? 0;
  for (const n of o.version.plan.nodes) for (const t of n.agentTools ?? []) toolRevisions[t.ref] ??= t.revision ?? catalog.revisions.get(t.ref) ?? 0;
  toolRevisions['slack.post-message@1'] ??= 0;
  // A version pins the tool revisions it was compiled against, except for the repository list:
  // a later revision that changes only `transport.config.repos` (azhi example repos, Allowed
  // repositories) applies to new runs of versions saved before it.
  for (const [ref, pinned] of Object.entries(toolRevisions)) {
    const latest = catalog.get(ref);
    if (!latest?.revision || latest.revision <= pinned) continue;
    const old = await loadToolRevision(ctx, workspaceId, ref, pinned);
    if (old && sameExceptRepos(old, latest)) toolRevisions[ref] = latest.revision;
  }

  if (o.testNode) {
    const target = o.version.plan.nodes.find((n) => n.id === o.testNode!.node);
    if (!target) throw new AzhiError(ErrorClass.invalidInput, `workflow has no node '${o.testNode.node}'`);
    const missingDeps = target.dataDeps.filter((d) => !(d in o.testNode!.fixtures));
    if (missingDeps.length) throw new AzhiError(ErrorClass.invalidInput, `fixture needs outputs for ${missingDeps.map((d) => `nodes.${d}`).join(', ')}`);
  }
  const datasetRefs = o.version.plan.nodes.flatMap((n) => (n.type === 'retrieve' ? (n.def as RetrieveNode).datasets : n.type === 'agent' ? ((n.def as AgentNode).datasets ?? []) : []));
  const datasetRevisions = datasetRefs.length ? await pinDatasets(ctx, workspaceId, datasetRefs) : undefined;
  // Dataset access is checked as the run's creator; scheduled runs act as the version's publisher.
  const principal = (
    await ctx.pool.query(
      `SELECT u.id AS "userId", u.role FROM users u WHERE u.id = coalesce((SELECT id FROM users WHERE id=$1), (SELECT published_by FROM workflow_versions WHERE id=$2))`,
      [o.createdBy, o.version.id],
    )
  ).rows[0] as { userId: string; role: string } | undefined;

  // The plan as it stood when the run was created is kept with the run, so the run page shows
  // the coverage this run actually had, not whatever the workers look like later.
  const plan = o.plan ?? (await buildRunPlan(ctx, workspaceId, o.version, principal, o.modelDefaults));
  // A harness chosen for the run is resolved against the plan once, so the interpreter only reads the result.
  const runExecutors = o.modelDefaults?.executor
    ? Object.fromEntries(plan.nodes.flatMap((np) => {
        const n = o.version.plan.nodes.find((x) => x.id === np.id);
        return np.executor && n?.type === 'agent' && np.executor !== ((n.def as AgentNode).executor ?? 'model-agent') ? [[np.id, np.executor]] : [];
      }))
    : undefined;
  const modelDefaults = o.modelDefaults?.provider ? o.modelDefaults : o.version.definition.model_defaults?.provider ? o.version.definition.model_defaults : undefined;

  // Spend limits hold back every trigger, scheduled runs included; test runs are exempt like
  // other plan blockers, since `azhi test-node` is how authors debug.
  const overBudget = plan.blockers.find((b) => b.code === 'budget_exceeded');
  if (overBudget && !o.test) throw new AzhiError(ErrorClass.unsupportedCapability, `refused: ${overBudget.message}`, { blockers: [overBudget] });

  const runId = newId('run');
  const snapshot: RunSnapshot = {
    reference_time: (o.referenceTime ?? new Date()).toISOString(),
    interpreter_build: o.interpreterBuild,
    package_hash: o.version.package_hash,
    workflow_version_id: o.version.id,
    tool_revisions: toolRevisions,
    trigger: o.trigger,
    gateway_queue: ctx.settings.gatewayQueue,
    ...(o.testNode ? { test_node: o.testNode } : {}),
    ...(datasetRevisions ? { dataset_revisions: datasetRevisions } : {}),
    ...(principal ? { principal } : {}),
    ...(modelDefaults ? { model_defaults: modelDefaults } : {}),
    ...(o.modelDefaults?.provider ? { model_defaults_chosen: true } : {}),
    ...(runExecutors && Object.keys(runExecutors).length ? { run_executors: runExecutors } : {}),
    ...(o.resume ? { resume: o.resume } : {}),
    ...(o.occurrenceId ? { occurrence_id: o.occurrenceId } : {}),
    ...(o.parent ? { parent: o.parent } : {}),
  };
  return tx(ctx.db, async (c: pg.PoolClient) => {
    const r = await c.query(
      `INSERT INTO runs(id, workspace_id, workflow_version_id, state, inputs, snapshot, interpreter_build, trigger, occurrence_id, test, created_by, repos, parent_run_id, parent_node_id)
       VALUES ($1,$2,$3,'queued',$4,$5,$6,$7,$8,$9,$10,$11::text[],$12,$13) ON CONFLICT (occurrence_id) DO NOTHING`,
      [runId, workspaceId, o.version.id, JSON.stringify(o.inputs), JSON.stringify(snapshot), o.interpreterBuild, o.trigger, o.occurrenceId ?? null, o.test ?? false, o.createdBy, runRepos(o.version.plan, o.inputs), o.parent?.run_id ?? null, o.parent?.node_id ?? null],
    );
    if (r.rowCount === 0) {
      const existing = (await c.query(`SELECT id FROM runs WHERE occurrence_id=$1`, [o.occurrenceId])).rows[0].id as string;
      return { runId: existing, created: false };
    }
    await c.query(`INSERT INTO run_events(workspace_id, run_id, kind, data) VALUES ($1,$2,'run.queued',$3)`, [workspaceId, runId, JSON.stringify({ state: 'queued', trigger: o.trigger, ...(o.resume ? { resumed_from: o.resume.from_run, carried: o.resume.nodes.length } : {}) })]);
    await c.query(`INSERT INTO run_events(workspace_id, run_id, kind, data) VALUES ($1,$2,'run.planned',$3)`, [workspaceId, runId, JSON.stringify(plan)]);
    if (!o.parent) {
      await c.query(`INSERT INTO outbox(workspace_id, kind, payload) VALUES ($1,'run.start',$2)`, [workspaceId, JSON.stringify({ run_id: runId })]);
      await c.query(`NOTIFY azhi_outbox`);
    }
    return { runId, created: true };
  });
}

/**
 * Starts a new run of the same version, with the same inputs and reference time, that does not repeat the
 * steps which already succeeded in a finished run: they are carried over with their outputs, so a write
 * that happened (a pushed branch, a message) is not repeated. A step is carried only if every step it
 * depends on is carried too; `fromNode` also reruns that step and everything after it.
 */
export async function resumeRun(ctx: AppContext, workspaceId: string, runId: string, actor: string, interpreterBuild: string, opts: { fromNode?: string; version?: string; dryRun?: boolean } = {}) {
  const old = (await ctx.pool.query(`SELECT state, inputs, snapshot, test, workflow_version_id FROM runs WHERE id=$1 AND workspace_id=$2`, [runId, workspaceId])).rows[0];
  if (!old) throw new AzhiError(ErrorClass.invalidInput, `run ${runId} not found`);
  if (!['failed', 'delivery_failed', 'cancelled', 'expired'].includes(old.state)) throw new AzhiError(ErrorClass.invalidInput, `run ${runId} is ${old.state}: only a failed, cancelled or expired run can be resumed`);
  if (old.test) throw new AzhiError(ErrorClass.invalidInput, 'a test run cannot be resumed');
  const oldVersion = await resolveVersion(ctx, workspaceId, old.workflow_version_id);
  if (!oldVersion) throw new AzhiError(ErrorClass.invalidInput, `workflow version ${old.workflow_version_id} no longer exists`);

  // Without `version` the run continues on the version it ran; `latest` is the newest version saved, a number or `slug@n` another one.
  let version = oldVersion;
  if (opts.version) {
    const ref = opts.version === 'latest'
      ? `${oldVersion.slug}@${(await ctx.pool.query(`SELECT MAX(version) AS v FROM workflow_versions WHERE workflow_id=$1`, [oldVersion.workflow_id])).rows[0].v}`
      : /^\d+$/.test(opts.version) ? `${oldVersion.slug}@${opts.version}` : opts.version;
    const target = await resolveVersion(ctx, workspaceId, ref);
    if (!target) throw new AzhiError(ErrorClass.invalidInput, `workflow version ${opts.version} not found`);
    if (target.workflow_id !== oldVersion.workflow_id) throw new AzhiError(ErrorClass.invalidInput, `${ref} is a different workflow; a run can only resume on a version of ${oldVersion.slug}`);
    version = target;
  }
  const nodes = version.plan.nodes;
  if (opts.fromNode && !nodes.some((n) => n.id === opts.fromNode)) throw new AzhiError(ErrorClass.invalidInput, `the workflow has no step ${opts.fromNode}`);

  const ended = new Map<string, Set<string>>();
  for (const r of (await ctx.pool.query(`SELECT DISTINCT node_id, state FROM node_attempts WHERE run_id=$1 AND workspace_id=$2`, [runId, workspaceId])).rows) {
    if (!ended.has(r.state)) ended.set(r.state, new Set());
    ended.get(r.state)!.add(r.node_id as string);
  }
  const schema = version.plan.inputsSchema;
  const validate = schema ? ajv.compile(schema) : undefined;
  const check = checkResume({
    oldPlan: oldVersion.plan,
    oldManifest: oldVersion.manifest,
    newPlan: version.plan,
    newManifest: version.manifest,
    succeeded: ended.get('succeeded') ?? new Set(),
    skipped: ended.get('skipped') ?? new Set(),
    failed: ended.get('failed') ?? new Set(),
    ...(opts.fromNode ? { fromNode: opts.fromNode } : {}),
    ...(validate && !validate(old.inputs) ? { inputsProblem: ajv.errorsText(validate.errors) } : {}),
  });
  const info = { id: version.id, workflow: version.slug, version: version.version, from_version: oldVersion.version };
  if (opts.dryRun) return { runId: undefined, carried: check.carried, rerun: check.rerun, check, version: info };
  if (!check.possible) throw new AzhiError(ErrorClass.invalidInput, `run ${runId} cannot resume on ${version.slug}@${version.version}: ${check.reason}`, { check });

  const snapshot = old.snapshot as RunSnapshot;
  const resume = { from_run: runId, nodes: check.carried };
  const r = await createRun(ctx, workspaceId, {
    version,
    inputs: old.inputs as Record<string, unknown>,
    trigger: 'api',
    createdBy: actor,
    referenceTime: new Date(snapshot.reference_time),
    interpreterBuild,
    resume,
    ...(snapshot.model_defaults_chosen && snapshot.model_defaults ? { modelDefaults: snapshot.model_defaults } : {}),
  });
  return { runId: r.runId, carried: check.carried, rerun: check.rerun, check, version: info };
}

export async function requestCancel(ctx: AppContext, workspaceId: string, runId: string, actor: string) {
  const r = await ctx.pool.query(`SELECT state FROM runs WHERE id=$1 AND workspace_id=$2`, [runId, workspaceId]);
  if (!r.rows[0]) throw new AzhiError(ErrorClass.invalidInput, `run ${runId} not found`);
  await ctx.pool.query(`INSERT INTO outbox(workspace_id, kind, payload) VALUES ($1,'run.cancel',$2)`, [workspaceId, JSON.stringify({ run_id: runId, by: actor })]);
  await ctx.pool.query(`INSERT INTO run_events(workspace_id, run_id, kind, data) VALUES ($1,$2,'run.cancel_requested',$3)`, [workspaceId, runId, JSON.stringify({ by: actor })]);
  await ctx.pool.query(`NOTIFY azhi_outbox`);
}

export async function getRunDetail(ctx: AppContext, workspaceId: string, runId: string) {
  const run = (
    await ctx.pool.query(
      `SELECT r.*, w.slug AS workflow, v.version AS workflow_version FROM runs r
       JOIN workflow_versions v ON v.id = r.workflow_version_id JOIN workflows w ON w.id = v.workflow_id
       WHERE r.id=$1 AND r.workspace_id=$2`,
      [runId, workspaceId],
    )
  ).rows[0];
  if (!run) return undefined;
  const [attempts, actions, transitions, requests, decisions, usage, manifests, planned, children] = await Promise.all([
    ctx.pool.query(`SELECT node_id, attempt, state, worker_id, started_at, ended_at, error, output FROM node_attempts WHERE run_id=$1 ORDER BY started_at, node_id, attempt`, [runId]),
    ctx.pool.query(`SELECT id, node_id, tool, effect, state, fence, receipt, error, target, created_at, updated_at FROM actions WHERE run_id=$1 ORDER BY created_at`, [runId]),
    ctx.pool.query(
      `SELECT t.action_id, t.state, t.fence, t.note, t.at FROM action_transitions t JOIN actions a ON a.id = t.action_id WHERE a.run_id=$1 ORDER BY t.seq`,
      [runId],
    ),
    ctx.pool.query(`SELECT node_id, data, at FROM run_events WHERE run_id=$1 AND kind='approval.requested' ORDER BY seq`, [runId]),
    ctx.pool.query(`SELECT node_id, decision, decided_by, data, decided_at FROM approvals WHERE run_id=$1`, [runId]),
    ctx.pool.query(
      `SELECT node_id, attempt, turn, executor, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, cost::float8 AS cost, currency, cost_label, pricing_revision, credits::float8 AS credits, seq, at
       FROM usage_records WHERE run_id=$1 ORDER BY seq`,
      [runId],
    ),
    ctx.pool.query(`SELECT node_id, attempt, turn, tainted, items, total_tokens, token_source FROM context_manifests WHERE run_id=$1 ORDER BY node_id, attempt, turn`, [runId]),
    ctx.pool.query(`SELECT data FROM run_events WHERE run_id=$1 AND kind='run.planned' ORDER BY seq LIMIT 1`, [runId]),
    // Read from the snapshot, not the parent_run_id column, so runs made before the column was filled still list their children.
    ctx.pool.query(
      `SELECT r.id, r.state, r.trigger, r.created_at, r.ended_at, r.snapshot->'parent'->>'node_id' AS parent_node_id, w.slug AS workflow, v.version FROM runs r
       JOIN workflow_versions v ON v.id = r.workflow_version_id JOIN workflows w ON w.id = v.workflow_id
       WHERE r.workspace_id=$1 AND r.snapshot->'parent'->>'run_id' = $2 ORDER BY r.created_at`,
      [workspaceId, runId],
    ),
  ]);
  const version = (await ctx.pool.query(`SELECT plan FROM workflow_versions WHERE id=$1`, [run.workflow_version_id])).rows[0] as { plan: ExecutionPlan } | undefined;
  return {
    run,
    children: children.rows,
    worktrees: await runWorktrees(ctx, runId),
    loops: version ? loopRounds(version.plan, attempts.rows, usage.rows) : [],
    plan: (planned.rows[0]?.data as RunPlanReport | undefined) ?? null,
    approvals: requests.rows.map((r) => {
      const d = decisions.rows.find((x) => x.node_id === r.node_id);
      return { node_id: r.node_id, requested_at: r.at, request: r.data, ...(d ? { decision: d.decision, decided_by: d.decided_by, decided_at: d.decided_at, data: d.data } : { decision: null }) };
    }),
    usage: summariseUsage(usage.rows, await creditsBefore(ctx, workspaceId, usage.rows), ctx.settings),
    context_manifests: manifests.rows,
    attempts: attempts.rows,
    actions: actions.rows.map((a) => ({ ...a, transitions: transitions.rows.filter((t) => t.action_id === a.id) })),
  };
}

export interface RunFilter { workflow?: string; before?: string; since?: string; q?: string; top_level?: boolean }

/** The WHERE clause shared by the run list and its counts; parameters start at $1 = workspace. */
function runWhere(f: RunFilter, params: unknown[]) {
  const esc = f.q?.replace(/[\\%_]/g, (c) => `\\${c}`);
  const at = (v: unknown) => `$${params.push(v)}`;
  const wf = at(f.workflow ?? null), before = at(f.before ?? null), since = at(f.since ?? null), like = at(esc ? `%${esc}%` : null), prefix = at(esc ? `${esc}%` : null), top = at(f.top_level === true);
  return `r.workspace_id=$1 AND (${wf}::text IS NULL OR w.slug = ${wf})
    AND (${before}::timestamptz IS NULL OR r.created_at < ${before}) AND (${since}::timestamptz IS NULL OR r.created_at >= ${since})
    AND (${like}::text IS NULL OR r.inputs::text ILIKE ${like} OR r.id LIKE ${prefix})
    AND (${top}::boolean IS NOT TRUE OR r.snapshot->'parent' IS NULL)`;
}

const SORT = { created: 'r.created_at', duration: 'duration_s', cost: 'u.cost' } as const;

/**
 * Runs newest first unless `sort` says otherwise; `q` is text found in the run's inputs, or the start of its id.
 * Each row carries what the list shows without opening the run: its model cost (null when any turn has no
 * price), how far it got, the step it is on or failed at, and its error class and message.
 */
export async function listRuns(
  ctx: AppContext,
  workspaceId: string,
  q: RunFilter & { limit: number; state?: string[]; offset?: number; sort?: keyof typeof SORT; order?: 'asc' | 'desc' },
) {
  const params: unknown[] = [workspaceId];
  const where = runWhere(q, params);
  const state = `$${params.push(q.state?.length ? q.state : null)}`;
  const dir = q.order === 'asc' ? 'ASC' : 'DESC';
  const rows = (
    await ctx.pool.query(
      `SELECT r.id, r.state, r.flags, r.trigger, r.test, r.inputs, r.created_at, r.ended_at, r.snapshot->'parent'->>'run_id' AS parent_run_id, w.slug AS workflow, v.version,
         r.error->>'class' AS error_class, r.error->>'message' AS error_message,
         EXTRACT(EPOCH FROM (COALESCE(r.ended_at, now()) - r.created_at))::float8 AS duration_s,
         jsonb_array_length(COALESCE(v.plan->'nodes', '[]'::jsonb)) AS steps_total,
         (SELECT count(DISTINCT node_id)::int FROM node_attempts d WHERE d.run_id = r.id AND d.state = 'succeeded') AS steps_done,
         s.node_id AS step, s.state AS step_state,
         (SELECT count(*)::int FROM runs c WHERE c.workspace_id = r.workspace_id AND c.snapshot->'parent'->>'run_id' = r.id) AS children,
         u.turns, u.unpriced, u.cost, u.currency
       FROM runs r
       JOIN workflow_versions v ON v.id = r.workflow_version_id JOIN workflows w ON w.id = v.workflow_id
       LEFT JOIN LATERAL (SELECT node_id, state FROM node_attempts a WHERE a.run_id = r.id ORDER BY started_at DESC, attempt DESC LIMIT 1) s ON true
       LEFT JOIN LATERAL (
         SELECT count(*)::int AS turns, count(*) FILTER (WHERE cost_label = 'unavailable')::int AS unpriced, sum(cost)::float8 AS cost, min(currency) AS currency FROM usage_records x WHERE x.run_id = r.id
       ) u ON true
       WHERE ${where} AND (${state}::text[] IS NULL OR r.state = ANY(${state}))
       ORDER BY ${SORT[q.sort ?? 'created']} ${dir} NULLS LAST, r.created_at DESC LIMIT $${params.push(q.limit)} OFFSET $${params.push(q.offset ?? 0)}`,
      params,
    )
  ).rows;
  return rows.map(({ error_class, error_message, steps_total, steps_done, step, step_state, turns, unpriced, cost, currency, duration_s, ...r }) => ({
    ...r,
    duration_s: Math.round(duration_s),
    error: error_class ? { class: error_class, message: error_message ?? '' } : null,
    steps: { done: steps_done ?? 0, total: steps_total, current: step ?? null, current_state: step_state ?? null },
    // Same rule as a run's own usage summary: a cost only when every model turn was priced.
    usage: { turns, cost: turns && !unpriced ? { amount: cost, currency } : null },
  }));
}

/**
 * Counts by state for the run list's filters, and each workflow's typical (median) duration over its
 * succeeded runs in the last 30 days, when it has at least three. Typical is null where unknown.
 */
export async function runStats(ctx: AppContext, workspaceId: string, f: RunFilter) {
  const params: unknown[] = [workspaceId];
  const where = runWhere(f, params);
  const [states, typical] = await Promise.all([
    ctx.pool.query(
      `SELECT r.state, count(*)::int AS n FROM runs r JOIN workflow_versions v ON v.id = r.workflow_version_id JOIN workflows w ON w.id = v.workflow_id WHERE ${where} GROUP BY r.state`,
      params,
    ),
    ctx.pool.query(
      `SELECT w.slug AS workflow, percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (r.ended_at - r.created_at)))::float8 AS seconds, count(*)::int AS n
       FROM runs r JOIN workflow_versions v ON v.id = r.workflow_version_id JOIN workflows w ON w.id = v.workflow_id
       WHERE r.workspace_id=$1 AND r.state = 'succeeded' AND r.ended_at IS NOT NULL AND r.created_at >= now() - interval '30 days' AND ($2::text IS NULL OR w.slug = $2)
       GROUP BY w.slug`,
      [workspaceId, f.workflow ?? null],
    ),
  ]);
  const by_state: Record<string, number> = Object.fromEntries(states.rows.map((r) => [r.state, r.n]));
  return {
    total: Object.values(by_state).reduce((a, b) => a + b, 0),
    by_state,
    typical_seconds: Object.fromEntries(typical.rows.filter((r) => r.n >= 3).map((r) => [r.workflow, Math.round(r.seconds)])) as Record<string, number>,
  };
}

export async function runEvents(ctx: AppContext, workspaceId: string, runId: string, after = 0, limit = 500) {
  return (
    await ctx.pool.query(`SELECT seq, at, kind, node_id, data FROM run_events WHERE run_id=$1 AND workspace_id=$2 AND seq > $3 ORDER BY seq LIMIT $4`, [
      runId,
      workspaceId,
      after,
      limit,
    ])
  ).rows as Array<{ seq: number; at: Date; kind: string; node_id: string | null; data: Record<string, unknown> }>;
}

/** Usage completeness (spec section 11): the share of turns whose token usage is known. */
export function summariseUsage(rows: Array<Record<string, any>>, before = 0, s: Pick<Settings, 'copilotCreditPool' | 'copilotCreditUsd'> = settings()) {
  const known = rows.filter((r) => r.input_tokens !== null && r.output_tokens !== null);
  const sum = (k: string) => (known.length ? known.reduce((n, r) => n + (r[k] ?? 0), 0) : null);
  const costs = rows.filter((r) => r.cost_label !== 'unavailable');
  return {
    turns: rows.length,
    completeness_pct: rows.length ? Math.round((known.length / rows.length) * 100) : null,
    input_tokens: sum('input_tokens'),
    output_tokens: sum('output_tokens'),
    /** GitHub Copilot AI Credits across the run's priced Copilot turns; null without any. */
    credits: rows.some((r) => r.credits !== null && r.credits !== undefined) ? round(rows.reduce((n, r) => n + (r.credits ?? 0), 0), 3) : null,
    cost: costs.length === rows.length && rows.length ? { amount: costs.reduce((n, r) => n + r.cost, 0), currency: costs[0]!.currency, label: 'estimated', pricing_revision: costs[0]!.pricing_revision } : { amount: null, label: 'unavailable' },
    copilot: copilotUsage(rows, before, s),
    records: rows,
  };
}

/** What the interpreter workflow starts with for a stored run. */
export async function loadRunInput(ctx: AppContext, workspaceId: string, runId: string) {
  const run = (
    await ctx.pool.query(`SELECT r.id, r.inputs, r.snapshot, r.test, v.plan FROM runs r JOIN workflow_versions v ON v.id = r.workflow_version_id WHERE r.id=$1 AND r.workspace_id=$2`, [runId, workspaceId])
  ).rows[0] as { id: string; inputs: Record<string, unknown>; snapshot: RunSnapshot; test: boolean; plan: RunInput['plan'] };
  const input: RunInput = { runId: run.id, workspaceId, plan: run.plan, inputs: run.inputs, snapshot: run.snapshot, mockWrites: run.test };
  return input;
}


/**
 * AI Credits this workspace's Copilot steps used this month (UTC, as GitHub's pool resets) before
 * the run's first Copilot step: where the run started in the monthly pool.
 */
async function creditsBefore(ctx: AppContext, workspaceId: string, rows: Array<Record<string, any>>) {
  const first = rows.find((r) => r.credits !== null && r.credits !== undefined);
  if (!first) return 0;
  const r = await ctx.pool.query(
    `SELECT COALESCE(SUM(credits), 0)::float8 AS used FROM usage_records
     WHERE workspace_id=$1 AND credits IS NOT NULL AND seq < $2 AND at >= date_trunc('month', $3::timestamptz, 'UTC')`,
    [workspaceId, first.seq, first.at],
  );
  return r.rows[0].used as number;
}

/**
 * GitHub Copilot turns in AI Credits, per model, with where the run sits in the monthly pool when
 * its size is set. Null without Copilot turns.
 */
function copilotUsage(rows: Array<Record<string, any>>, before: number, s: Pick<Settings, 'copilotCreditPool' | 'copilotCreditUsd'>) {
  const copilot = rows.filter((r) => r.provider === 'github-copilot');
  if (!copilot.length) return null;
  const models = new Map<string, { model: string; credits: number; cost: number }>();
  const unpriced = new Set<string>();
  for (const r of copilot) {
    if (r.credits === null || r.credits === undefined) {
      unpriced.add(r.model ?? 'unknown');
      continue;
    }
    const m = models.get(r.model) ?? { model: r.model, credits: 0, cost: 0 };
    m.credits += r.credits;
    m.cost += r.cost ?? 0;
    models.set(r.model, m);
  }
  const list = [...models.values()].map((m) => ({ model: m.model, credits: round(m.credits, 3), cost: round(m.cost, 6) }));
  const credits = round(list.reduce((n, m) => n + m.credits, 0), 3);
  const pool = poolPosition(s.copilotCreditPool, before, credits);
  return {
    credits,
    cost: round(list.reduce((n, m) => n + m.cost, 0), 6),
    currency: 'USD',
    credit_usd: s.copilotCreditUsd,
    models: list,
    unpriced_models: [...unpriced],
    pool: pool && { ...pool, past_pool_cost: round(pool.past_pool * s.copilotCreditUsd, 6) },
  };
}
