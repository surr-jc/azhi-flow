import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiClient } from '../src/worker/api-client.js';
import { startHarness, temporalAvailable, type Harness } from './helpers/harness.js';

/** Removing a worker that is offline for good (DELETE /v1/workers/:id). No real worker runs here. */
const up = await temporalAvailable();

describe.skipIf(!up)('removing a worker', () => {
  let h: Harness;
  const heartbeat = (id: string) => h.api.post('/v1/workers/heartbeat', { id, name: 'host', task_queue: `azhi-exec-${id}`, capabilities: {} });
  const ids = async () => (await h.api.get<Array<{ id: string }>>('/v1/workers')).map((w) => w.id).sort();

  beforeAll(async () => {
    h = await startHarness({ worker: false, roles: ['api'] });
    await heartbeat('wkr_old');
    await heartbeat('wkr_live');
    await h.api.post('/v1/workers/wkr_old/offline');
  });
  afterAll(async () => h?.stop());

  it('refuses a caller who is not an admin', async () => {
    const u = await h.api.post<{ token: string }>('/v1/users', { display_name: 'op', role: 'operator' });
    await expect(new ApiClient(h.server.url, u.token).del('/v1/workers/wkr_old')).rejects.toMatchObject({ status: 403 });
    expect(await ids()).toEqual(['wkr_live', 'wkr_old']);
  });

  it('refuses an online or unknown worker', async () => {
    await expect(h.api.del('/v1/workers/wkr_live')).rejects.toThrow(/is online/);
    await expect(h.api.del('/v1/workers/wkr_none')).rejects.toThrow(/not found/);
    expect(await ids()).toEqual(['wkr_live', 'wkr_old']);
  });

  it('leaves a worker of another workspace alone', async () => {
    await h.server.ctx.pool.query(`INSERT INTO workspaces(id, name) VALUES ('ws_other', 'other')`);
    await h.server.ctx.pool.query(`INSERT INTO workers(id, workspace_id, name, task_queue, trust_policy, last_heartbeat) VALUES ('wkr_other', 'ws_other', 'x', 'q', '{}', 'epoch')`);
    await expect(h.api.del('/v1/workers/wkr_other')).rejects.toThrow(/not found/);
    expect((await h.server.ctx.pool.query(`SELECT 1 FROM workers WHERE id='wkr_other'`)).rows).toHaveLength(1);
  });

  it('removes an offline worker, only that one, and audits it', async () => {
    expect(await h.api.del('/v1/workers/wkr_old')).toEqual({ removed: true });
    expect(await ids()).toEqual(['wkr_live']);
    const rows = (await h.server.ctx.pool.query(`SELECT * FROM audit_events WHERE kind='worker.removed'`)).rows;
    expect(rows).toHaveLength(1);
  });

  it('lists it again when it is started again', async () => {
    await heartbeat('wkr_old');
    expect(await ids()).toEqual(['wkr_live', 'wkr_old']);
  });
});
