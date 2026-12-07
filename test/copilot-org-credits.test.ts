import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copilotOrgCredits } from '../src/api/copilot.js';
import { migrate } from '../src/db/migrate.js';
import { createContext } from '../src/server/context.js';
import { setSecret } from '../src/server/secrets.js';

/**
 * The organization's Copilot AI credits, live from GitHub with the Copilot sign-in: pool from seats, billed use for
 * the organization and for Azhi Flow's own account, and a reason (never a token) for every figure GitHub withholds.
 */
describe('copilot organization credits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'azhi-orgcred-'));
  const seen: string[] = [];
  let server: Server;
  let ctx: ReturnType<typeof createContext>;
  const json = (res: any, code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://x');
      seen.push(`${url.pathname}${url.search} ${req.headers.authorization === 'token gho_test' ? 'auth' : 'noauth'}`);
      const p = url.pathname.replace(/^\/api\/v3/, '');
      if (p === '/user') return json(res, 200, { login: 'azhi-bot' });
      if (p === '/copilot_internal/user') return json(res, 200, { organization_login_list: ['acme'], copilot_plan: 'business', quota_reset_date: '2027-01-01', quota_snapshots: { chat: { unlimited: true }, premium_interactions: { entitlement: 300, remaining: 120, unlimited: false } } });
      if (p === '/orgs/acme/copilot/billing') return json(res, 200, { plan_type: 'business', seat_breakdown: { total: 10 } });
      if (p === '/organizations/acme/settings/billing/ai_credit/usage') {
        if (url.searchParams.get('user') === 'azhi-bot') return json(res, 200, { usageItems: [{ grossQuantity: 300 }] });
        return json(res, 200, { usageItems: [{ grossQuantity: 1200.5, netQuantity: 0 }, { grossQuantity: 99.5 }] });
      }
      return json(res, 403, { message: 'Must have admin rights to Repository.' });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    ctx = createContext({ databaseUrl: 'pglite://memory', dataDir: join(dir, 'data'), artifactDir: join(dir, 'artifacts'), copilotGithubUrl: `http://127.0.0.1:${port}` });
    await migrate(ctx.pool);
    for (const ws of ['ws_a', 'ws_b', 'ws_none']) await ctx.pool.query(`INSERT INTO workspaces(id, name) VALUES ($1,'t')`, [ws]);
    await setSecret(ctx, 'ws_a', 'github-copilot-token', 'gho_test', 'usr_t');
    await setSecret(ctx, 'ws_b', 'github-copilot-token', 'gho_test', 'usr_t');
    await ctx.pool.query(`UPDATE workspaces SET settings = jsonb_set(settings, '{copilot_billing}', '{"org":"other"}'::jsonb) WHERE id='ws_b'`);
  });
  afterAll(async () => void (await new Promise((r) => server.close(r))));

  it('reads the pool from seats, and billed credits for the organization and for Azhi Flow, with the sign-in', async () => {
    const c = await copilotOrgCredits(ctx, 'ws_a');
    expect(c).toMatchObject({ org: 'acme', org_source: 'sign_in', login: 'azhi-bot', plan: 'business', seats: 10, per_seat: 1900, pool: 19000, org_used: 1300, azhi_used: 300, problems: [] });
    const now = new Date();
    expect(seen).toContain(`/api/v3/organizations/acme/settings/billing/ai_credit/usage?year=${now.getUTCFullYear()}&month=${now.getUTCMonth() + 1}&user=azhi-bot auth`);
    // Kept for a minute: a second read does not ask GitHub again.
    const before = seen.length;
    await copilotOrgCredits(ctx, 'ws_a');
    expect(seen.length).toBe(before);
  });

  it('leaves figures unknown with a reason when the sign-in is not an admin of the organization set', async () => {
    const c = await copilotOrgCredits(ctx, 'ws_b');
    expect(c).toMatchObject({ org: 'other', org_source: 'setting', login: 'azhi-bot', pool: null, org_used: null, azhi_used: null });
    expect(c.problems.join(' ')).toMatch(/refused the Copilot seats for other \(403\).*admin/);
    expect(JSON.stringify(c)).not.toContain('gho_test');
    // The sign-in's own allowance needs no admin, so it is still there (the figure the run page shows).
    expect(c.account).toEqual({ plan: 'business', reset_date: '2027-01-01', quotas: [{ name: 'premium_interactions', entitlement: 300, used: 180, remaining: 120 }] });
  });

  it('says what is missing without a Copilot sign-in', async () => {
    expect(await copilotOrgCredits(ctx, 'ws_none')).toMatchObject({ org: null, pool: null, org_used: null, account: null, problems: [expect.stringMatching(/No GitHub Copilot sign-in/)] });
  });
});
