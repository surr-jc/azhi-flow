import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { createContext } from '../src/server/context.js';
import { usageSummary } from '../src/server/overview.js';

/** The Usage page's numbers: per-run cost, coverage and Copilot credits. Unknown stays null, never zero. */
const WS = 'ws_usage';
const EMPTY = 'ws_usage_empty';
describe('usage summary', () => {
  const dir = mkdtempSync(join(tmpdir(), 'azhi-usage-'));
  const ctx = createContext({ databaseUrl: 'pglite://memory', dataDir: join(dir, 'data'), artifactDir: join(dir, 'artifacts'), copilotCreditPool: 1500 });
  const q = (sql: string, v: unknown[] = []) => ctx.pool.query(sql, v);
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const run = (id: string, wfv: string) => q(`INSERT INTO runs(id, workspace_id, workflow_version_id, state, snapshot, trigger) VALUES ($1,$2,$3,'succeeded','{}','api')`, [id, WS, wfv]);
  const turn = (runId: string, n: number, o: { cost: number | null; at: number; provider?: string; model?: string; credits?: number | null; tin?: number; tout?: number }) =>
    q(
      `INSERT INTO usage_records(workspace_id, run_id, node_id, attempt, turn, executor, provider, model, input_tokens, output_tokens, cost, currency, cost_label, credits, at)
       VALUES ($1,$2,'n',1,$3,'model',$4,$5,$6,$7,$8,'USD',$9,$10,$11)`,
      [WS, runId, n, o.provider ?? 'anthropic', o.model ?? 'claude', o.tin ?? 1000, o.tout ?? 100, o.cost, o.cost === null ? 'unavailable' : 'estimated', o.credits ?? null, ago(o.at)],
    );

  beforeAll(async () => {
    await migrate(ctx.pool);
    for (const id of [WS, EMPTY]) await q(`INSERT INTO workspaces(id, name) VALUES ($1,'t')`, [id]);
    for (const [wf, slug] of [['wf_a', 'alpha'], ['wf_b', 'beta']]) {
      await q(`INSERT INTO workflows(id, workspace_id, slug) VALUES ($1,$2,$3)`, [wf, WS, slug]);
      await q(`INSERT INTO workflow_versions(id, workspace_id, workflow_id, version, package_hash, manifest, definition, plan) VALUES ($1,$2,$3,1,'sha256:x','{}','{}','{}')`, [`v_${wf}`, WS, wf]);
    }
    // alpha: two runs now (cost 3 + 1), one run in the previous window (cost 1).
    await run('r_a1', 'v_wf_a'); await run('r_a2', 'v_wf_a'); await run('r_a0', 'v_wf_a');
    await turn('r_a1', 1, { cost: 2, at: 1 });
    await turn('r_a1', 2, { cost: 1, at: 1 });
    await turn('r_a2', 1, { cost: 1, at: 2 });
    await turn('r_a0', 1, { cost: 1, at: 9 });
    // beta: one Copilot run (credits, priced) and one unpriced turn.
    await run('r_b1', 'v_wf_b');
    await turn('r_b1', 1, { cost: 0.5, at: 1, provider: 'github-copilot', model: 'gpt-x', credits: 50 });
    await turn('r_b1', 2, { cost: null, at: 1, provider: 'github-copilot', model: 'gpt-new' });
  });

  it('keeps the shape the overview reads and adds totals and per-run figures', async () => {
    const s = await usageSummary(ctx, WS, 7);
    expect(s.by_day.length).toBeGreaterThan(0);
    expect(s.by_workflow.map((w) => w.workflow)).toEqual(['alpha', 'beta']);
    const alpha = s.by_workflow.find((w) => w.workflow === 'alpha')!;
    expect(alpha).toMatchObject({ runs: 2, turns: 3, cost: 4, cost_per_run: 2, turns_per_run: 1.5, priced_pct: 100, prev_cost_per_run: 1 });
    const beta = s.by_workflow.find((w) => w.workflow === 'beta')!;
    // The unpriced turn leaves the total a lower bound but the coverage honest.
    expect(beta).toMatchObject({ runs: 1, turns: 2, unpriced: 1, priced_pct: 50, prev_cost_per_run: null });
    expect(s.totals).toMatchObject({ runs: 3, turns: 5, unpriced: 1, complete: false, cost: 4.5, credits: 50, previous: { cost_per_run: 1 } });
    expect(s.totals.cost_per_run).toBeCloseTo(1.5);
    // Priced tokens only: 4 priced turns of 1100 tokens each for 4.5 USD.
    expect(s.totals.cost_per_mtok).toBeCloseTo((4.5 / 4400) * 1e6);
  });

  it('lists unpriced models with the workflows that use them, and per-day cost per workflow', async () => {
    const s = await usageSummary(ctx, WS, 7);
    expect(s.unpriced_models).toEqual([{ provider: 'github-copilot', model: 'gpt-new', turns: 1, workflows: ['beta'] }]);
    expect(s.cost_per_run_series.filter((r) => r.workflow === 'alpha').map((r) => ({ cost: r.cost, runs: r.runs }))).toEqual([{ cost: 1, runs: 1 }, { cost: 3, runs: 1 }]);
  });

  it('reports Copilot credits for the month with the pool as a reference, only when there are some', async () => {
    const s = await usageSummary(ctx, WS, 7);
    expect(s.copilot).toMatchObject({ by_workflow: [{ workflow: 'beta', credits: 50 }], pool: 1500 });
    expect(s.copilot!.days_in_month).toBeGreaterThanOrEqual(28);
    // A workspace with no usage and no credit limit shows no Copilot section, and every ratio is unknown.
    const none = await usageSummary(ctx, EMPTY, 7);
    expect(none.copilot).toBeNull();
    expect(none.totals).toMatchObject({ runs: 0, cost_per_run: null, cost_per_mtok: null, credits: null, complete: true });
    expect(none.by_workflow).toEqual([]);
  });

  it('shows the Copilot section for a workspace that has set a credit limit but used nothing yet', async () => {
    await q(`INSERT INTO budgets(id, workspace_id, workflow_id, period, unit, limit_amount) VALUES ('bud_c',$1,NULL,'month','copilot_credits',1000)`, [EMPTY]);
    const s = await usageSummary(ctx, EMPTY, 7);
    expect(s.copilot).toMatchObject({ credits_month: null, by_workflow: [] });
  });
});
