import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { createContext } from '../src/server/context.js';
import { listRuns, runStats } from '../src/server/runs.js';

/** The Runs table reads cost, progress and errors from the list itself, and its tab counts from runStats. */
const WS = 'ws_list';
describe('run list and its counts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'azhi-list-'));
  const ctx = createContext({ databaseUrl: 'pglite://memory', dataDir: join(dir, 'data'), artifactDir: join(dir, 'artifacts') });
  const q = (sql: string, v: unknown[] = []) => ctx.pool.query(sql, v);
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const run = (id: string, state: string, start: number, end: number | null, extra: { error?: object; parent?: string } = {}) =>
    q(`INSERT INTO runs(id, workspace_id, workflow_version_id, state, snapshot, trigger, created_at, ended_at, error) VALUES ($1,$2,'wfv_l1',$3,$4,'api',$5,$6,$7)`, [
      id, WS, state, JSON.stringify(extra.parent ? { parent: { run_id: extra.parent, node_id: 'split', chain: [] } } : {}), ago(start), end === null ? null : ago(end), extra.error ? JSON.stringify(extra.error) : null,
    ]);
  const attempt = (runId: string, node: string, state: string, start: number) =>
    q(`INSERT INTO node_attempts(workspace_id, run_id, node_id, attempt, state, started_at) VALUES ($1,$2,$3,1,$4,$5)`, [WS, runId, node, state, ago(start)]);
  const usage = (runId: string, turn: number, cost: number | null) =>
    q(`INSERT INTO usage_records(workspace_id, run_id, node_id, attempt, turn, executor, cost, currency, cost_label) VALUES ($1,$2,'plan',1,$3,'model',$4,$5,$6)`, [
      WS, runId, turn, cost, cost === null ? null : 'USD', cost === null ? 'unavailable' : 'estimated',
    ]);

  beforeAll(async () => {
    await migrate(ctx.pool);
    await q(`INSERT INTO workspaces(id, name) VALUES ($1,'test')`, [WS]);
    await q(`INSERT INTO workflows(id, workspace_id, slug) VALUES ('wf_l',$1,'list')`, [WS]);
    const plan = { nodes: [{ id: 'intake' }, { id: 'plan' }, { id: 'ship' }] };
    await q(`INSERT INTO workflow_versions(id, workspace_id, workflow_id, version, package_hash, manifest, definition, plan) VALUES ('wfv_l1',$1,'wf_l',1,'sha256:l','{}','{}',$2)`, [WS, JSON.stringify(plan)]);
    // Three short successes set the typical duration (median 2m); one slow success, one running, one failed, one child.
    await run('run_ok1', 'succeeded', 50, 49);
    await run('run_ok2', 'succeeded', 48, 46);
    await run('run_ok3', 'succeeded', 45, 42);
    await run('run_slow', 'succeeded', 40, 20);
    await run('run_live', 'running', 10, null);
    await attempt('run_live', 'intake', 'succeeded', 9);
    await attempt('run_live', 'plan', 'running', 8);
    await usage('run_live', 1, 0.25);
    await usage('run_live', 2, 0.5);
    await run('run_bad', 'failed', 5, 4, { error: { class: 'tool_error', message: 'push refused' } });
    await attempt('run_bad', 'intake', 'succeeded', 5);
    await attempt('run_bad', 'ship', 'failed', 4);
    await usage('run_bad', 1, 0.1);
    await usage('run_bad', 2, null);
    await run('run_kid', 'succeeded', 39, 38, { parent: 'run_slow' });
  });

  it('carries progress, the current step, the error and cost on each row', async () => {
    const rows = await listRuns(ctx, WS, { limit: 20, top_level: true });
    expect(rows.map((r) => r.id)).toEqual(['run_bad', 'run_live', 'run_slow', 'run_ok3', 'run_ok2', 'run_ok1']);
    const live = rows.find((r) => r.id === 'run_live')!;
    expect(live.steps).toEqual({ done: 1, total: 3, current: 'plan', current_state: 'running' });
    expect(live.usage).toEqual({ turns: 2, cost: { amount: 0.75, currency: 'USD' } });
    const bad = rows.find((r) => r.id === 'run_bad')!;
    expect(bad.error).toEqual({ class: 'tool_error', message: 'push refused' });
    expect(bad.steps).toMatchObject({ current: 'ship', current_state: 'failed' });
    // One unpriced turn makes the whole cost unknown, never a partial sum.
    expect(bad.usage).toEqual({ turns: 2, cost: null });
    expect(rows.find((r) => r.id === 'run_ok1')!.usage).toEqual({ turns: 0, cost: null });
    expect(rows.find((r) => r.id === 'run_ok1')!.error).toBeNull();
    expect(rows.find((r) => r.id === 'run_slow')!.children).toBe(1);
    expect(live.children).toBe(0);
  });

  it('sorts by duration and cost with unknowns last, and pages by offset', async () => {
    const byDuration = await listRuns(ctx, WS, { limit: 2, top_level: true, sort: 'duration', order: 'desc' });
    expect(byDuration.map((r) => r.id)).toEqual(['run_slow', 'run_live']);
    expect(byDuration[0]!.duration_s).toBe(1200);
    const byCost = await listRuns(ctx, WS, { limit: 20, top_level: true, sort: 'cost', order: 'desc' });
    expect(byCost[0]!.id).toBe('run_live');
    const page2 = await listRuns(ctx, WS, { limit: 2, offset: 2, top_level: true });
    expect(page2.map((r) => r.id)).toEqual(['run_slow', 'run_ok3']);
  });

  it('relabels only api runs recorded as started from Slack', async () => {
    await run('run_slack', 'succeeded', 3, 2);
    await run('run_slack_test', 'succeeded', 3, 2);
    await q(`UPDATE runs SET trigger='test' WHERE id='run_slack_test'`);
    for (const id of ['run_slack', 'run_slack_test']) await q(`INSERT INTO slack_run_threads(run_id, workspace_id, channel, requested_by, slack_user_id) VALUES ($1,$2,'C1','u','U1')`, [id, WS]);
    await q(readFileSync('migrations/0018_slack_run_trigger.sql', 'utf8'));
    const t = Object.fromEntries((await q(`SELECT id, trigger FROM runs WHERE id IN ('run_slack','run_slack_test','run_live')`)).rows.map((r) => [r.id, r.trigger]));
    expect(t).toEqual({ run_slack: 'slack', run_slack_test: 'test', run_live: 'api' });
    await q(`DELETE FROM slack_run_threads`);
    await q(`DELETE FROM runs WHERE id IN ('run_slack','run_slack_test')`);
  });

  it('counts runs by state for the same filters, and gives a typical duration', async () => {
    const all = await runStats(ctx, WS, { top_level: true });
    expect(all).toEqual({ total: 6, by_state: { succeeded: 4, running: 1, failed: 1 }, typical_seconds: { list: expect.any(Number) } });
    // Median of 60s, 120s, 180s, 1200s and the child's 60s.
    expect(all.typical_seconds.list).toBe(120);
    expect((await runStats(ctx, WS, { top_level: true, q: 'run_b' })).by_state).toEqual({ failed: 1 });
    expect(await runStats(ctx, WS, { workflow: 'other' })).toEqual({ total: 0, by_state: {}, typical_seconds: {} });
  });
});
