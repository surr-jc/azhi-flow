import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerMissionRoutes } from '../src/api/mission.js';
import { migrate } from '../src/db/migrate.js';
import { budgetAmount, budgetStatus, describeBudget, exceededBudgets } from '../src/server/budgets.js';
import { createContext } from '../src/server/context.js';

/** Spend limits in money or in GitHub Copilot AI credits (docs/mission-control-plan.md, operations). */
const WS = 'ws_units';
describe('budget units', () => {
  const dir = mkdtempSync(join(tmpdir(), 'azhi-units-'));
  const app = Fastify();
  const ctx = createContext({ databaseUrl: 'pglite://memory', dataDir: join(dir, 'data'), artifactDir: join(dir, 'artifacts') });
  const q = (sql: string, v: unknown[] = []) => ctx.pool.query(sql, v);
  let role = 'admin';
  const put = (payload: object) => app.inject({ method: 'PUT', url: '/v1/budgets', payload });

  beforeAll(async () => {
    await migrate(ctx.pool);
    await q(`INSERT INTO workspaces(id, name) VALUES ($1,'t')`, [WS]);
    await q(`INSERT INTO workflows(id, workspace_id, slug) VALUES ('wf_u',$1,'unit-check')`, [WS]);
    await q(`INSERT INTO workflow_versions(id, workspace_id, workflow_id, version, package_hash, manifest, definition, plan) VALUES ('v_u',$1,'wf_u',1,'sha256:u','{}','{}','{}')`, [WS]);
    await q(`INSERT INTO runs(id, workspace_id, workflow_version_id, state, snapshot, trigger) VALUES ('r_u',$1,'v_u','succeeded','{}','api')`, [WS]);
    const turn = (n: number, provider: string, cost: number | null, credits: number | null) =>
      q(`INSERT INTO usage_records(workspace_id, run_id, node_id, attempt, turn, executor, provider, model, cost, currency, cost_label, credits) VALUES ($1,'r_u','n',1,$2,'model',$3,'m',$4,'USD',$5,$6)`, [
        WS, n, provider, cost, cost === null ? 'unavailable' : 'estimated', credits,
      ]);
    await turn(1, 'github-copilot', 0.4, 40);
    await turn(2, 'github-copilot', 0.6, 60);
    await turn(3, 'github-copilot', null, null);
    await turn(4, 'anthropic', 2, null);
    app.addHook('onRequest', async (req) => void (req.principal = { kind: 'user', workspaceId: WS, userId: 'usr_t', role } as never));
    registerMissionRoutes(app, ctx);
    await app.ready();
  });
  afterAll(async () => void (await app.close()));

  it('keeps a money limit and a credit limit for the same scope side by side', async () => {
    expect((await put({ workflow: null, period: 'month', limit: 50 })).json()).toMatchObject({ unit: 'usd', limit: 50, spent: 3 });
    const credit = (await put({ workflow: null, period: 'month', unit: 'copilot_credits', limit: 80 })).json();
    // Credits are summed on their own; the unpriced Copilot turn is counted as unknown and the anthropic turn is not Copilot.
    expect(credit).toMatchObject({ unit: 'copilot_credits', limit: 80, spent: 100, unpriced_turns: 1, used_pct: 125, exceeded: true });
    expect((await app.inject({ method: 'GET', url: '/v1/budgets' })).json().map((b: any) => b.unit)).toEqual(['copilot_credits', 'usd']);
    // Changing one leaves the other alone.
    await put({ workflow: null, period: 'month', unit: 'copilot_credits', limit: 500 });
    const all = (await app.inject({ method: 'GET', url: '/v1/budgets' })).json();
    expect(all).toHaveLength(2);
    expect(all.find((b: any) => b.unit === 'copilot_credits')).toMatchObject({ limit: 500, exceeded: false });
  });

  it('holds back Copilot runs for a used-up credit limit but not runs on other providers', async () => {
    await put({ workflow: 'unit-check', period: 'day', unit: 'copilot_credits', limit: 10 });
    const budgets = await budgetStatus(ctx, WS);
    expect(exceededBudgets(budgets, false)).toEqual([]);
    const held = exceededBudgets(budgets, true);
    expect(held.map((b) => describeBudget(b))).toEqual(['unit-check daily Copilot credit limit']);
    expect(budgetAmount(held[0]!, held[0]!.spent)).toBe('100 AI credits');
    expect(budgetAmount({ unit: 'usd', currency: 'USD' }, 12.5)).toBe('USD 12.50');
  });

  it('records the unit in the audit trail and leaves changes to admins', async () => {
    const audited = (await q(`SELECT data FROM audit_events WHERE workspace_id=$1 AND kind='budget.changed' ORDER BY seq`, [WS])).rows.map((r) => r.data.unit);
    expect(audited).toContain('copilot_credits');
    role = 'operator';
    expect((await put({ workflow: null, period: 'month', unit: 'copilot_credits', limit: 1 })).statusCode).toBeGreaterThanOrEqual(400);
    role = 'admin';
  });
});
