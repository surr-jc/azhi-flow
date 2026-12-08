import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ASSET_KINDS, addMcpServer, archiveAsset, attachAsset, createAsset, effectiveMcpServers, getAsset, harnessGuides, listAssets, openCodeGuide, publishAsset, renderClaudeCode, renderOpenCode, updateAsset, validateAsset, workflowAssets } from '../server/assets.js';
import { BUILTIN_SOURCES, defaultDeps, importItem, marketConfig, resolve, saveMarketConfig, search, sourcesFor, type MarketDeps } from '../server/marketplace.js';
import { previewSkills, saveSkills } from '../server/skills.js';
import { AzhiError, ErrorClass } from '../lib/errors.js';
import { requireRole } from './auth.js';
import type { AppContext } from '../server/context.js';

const definition = z.record(z.string(), z.unknown());
const scopeFields = { scope: z.enum(['global', 'project']).optional(), workflow: z.string().min(1).max(120).optional() };
const body = z.object({ kind: z.enum(ASSET_KINDS), slug: z.string().min(1).max(64), name: z.string().min(1).max(120), description: z.string().max(2000).optional(), definition, ...scopeFields });
const update = body.omit({ kind: true, slug: true, scope: true, workflow: true });
function user(req: FastifyRequest) { if (req.principal.kind !== 'user') throw new AzhiError(ErrorClass.authorization, 'this endpoint needs a user token'); return req.principal; }
export function registerAssetRoutes(app: FastifyInstance, ctx: AppContext, deps: MarketDeps = defaultDeps()) {
  app.get('/v1/assets', async (req) => { const p = user(req); const kind = z.object({ kind: z.enum(ASSET_KINDS).optional() }).parse(req.query).kind; return listAssets(ctx, p.workspaceId, kind); });
  // MCP servers like `opencode mcp add`: global (every workflow) or project (one workflow), published and ready to use.
  app.post('/v1/mcp-servers', async (req) => {
    const p = user(req); requireRole(p, 'author');
    const b = body.omit({ kind: true }).extend({ draft: z.boolean().optional() }).parse(req.body);
    return addMcpServer(ctx, p.workspaceId, b, p.userId);
  });
  app.get('/v1/mcp-servers', async (req) => { const p = user(req); return effectiveMcpServers(ctx, p.workspaceId, z.object({ workflow: z.string().optional() }).parse(req.query).workflow); });
  // Skills from the person's own machine. `dry_run` shows what would be stored, and nothing is written.
  app.post('/v1/skills/upload', async (req) => {
    const p = user(req); requireRole(p, 'author');
    const b = z.object({ files: z.array(z.object({ path: z.string().min(1).max(400), data: z.string().max(3_000_000) })).min(1).max(500), dry_run: z.boolean().optional(), replace: z.boolean().optional() }).parse(req.body);
    if (b.dry_run) return { skills: (await previewSkills(ctx, p.workspaceId, b.files)).map(({ definition: _d, ...s }) => s) };
    return { saved: await saveSkills(ctx, p.workspaceId, b.files, Boolean(b.replace), p.userId) };
  });
  app.get('/v1/assets/:id', async (req) => { const p = user(req); const a = await getAsset(ctx, p.workspaceId, (req.params as { id: string }).id); if (!a) throw new AzhiError(ErrorClass.invalidInput, 'portable asset not found'); return a; });
  app.post('/v1/assets', async (req) => { const p = user(req); requireRole(p, 'author'); return createAsset(ctx, p.workspaceId, body.parse(req.body), p.userId); });
  app.put('/v1/assets/:id', async (req) => { const p = user(req); requireRole(p, 'author'); const b = update.parse(req.body); return updateAsset(ctx, p.workspaceId, (req.params as { id: string }).id, b, p.userId); });
  app.post('/v1/assets/:id/publish', async (req) => { const p = user(req); requireRole(p, 'author'); return publishAsset(ctx, p.workspaceId, (req.params as { id: string }).id, p.userId); });
  app.post('/v1/assets/:id/archive', async (req) => { const p = user(req); requireRole(p, 'author'); await archiveAsset(ctx, p.workspaceId, (req.params as { id: string }).id, p.userId); return { ok: true }; });
  app.get('/v1/assets/:id/opencode-guide', async (req) => { const p = user(req); const a = await getAsset(ctx, p.workspaceId, (req.params as { id: string }).id); if (!a) throw new AzhiError(ErrorClass.invalidInput, 'portable asset not found'); const v = a.versions.find((x: any) => x.version === a.current_version); return openCodeGuide({ kind: a.kind, slug: a.slug, definition: v.definition }); });
  app.post('/v1/workflows/:slug/assets', async (req) => { const p = user(req); requireRole(p, 'author'); const b = z.object({ asset_id: z.string(), version: z.number().int().positive().optional() }).parse(req.body); await attachAsset(ctx, p.workspaceId, (req.params as { slug: string }).slug, b.asset_id, b.version, p.userId); return { ok: true }; });
  app.get('/v1/workflows/:slug/assets', async (req) => workflowAssets(ctx, user(req).workspaceId, (req.params as { slug: string }).slug));
  app.get('/v1/workflows/:slug/opencode-export', async (req) => { const p = user(req); const assets = await workflowAssets(ctx, p.workspaceId, (req.params as { slug: string }).slug); return { provider: 'opencode', files: renderOpenCode(assets) }; });

  app.get('/v1/workflows/:slug/claude-export', async (req) => { const p = user(req); const assets = await workflowAssets(ctx, p.workspaceId, (req.params as { slug: string }).slug); return { provider: 'claude-code', files: renderClaudeCode(assets) }; });
  // The files and steps for a definition that is not saved yet (the Add MCP server wizard shows this as you type).
  app.post('/v1/assets/preview-guides', async (req) => {
    const p = user(req); requireRole(p, 'author');
    const b = body.pick({ kind: true, slug: true, definition: true }).parse(req.body);
    const errors = validateAsset(b.kind, b.slug, b.definition);
    if (errors.length) return { ok: false, errors, guides: [] };
    return { ok: true, errors: [], guides: harnessGuides(b) };
  });
  app.get('/v1/assets/:id/harness-guides', async (req) => { const p = user(req); const a = await getAsset(ctx, p.workspaceId, (req.params as { id: string }).id); if (!a) throw new AzhiError(ErrorClass.invalidInput, 'portable asset not found'); const v = a.versions.find((x: any) => x.version === a.current_version); return harnessGuides({ kind: a.kind, slug: a.slug, definition: v.definition }); });

  // Live marketplaces: the official MCP Registry and GitHub plugin marketplaces.
  const kindQuery = z.object({ kind: z.enum(ASSET_KINDS), q: z.string().max(200).default(''), source: z.string().max(200).optional(), cursor: z.string().max(400).optional(), limit: z.coerce.number().int().min(1).max(60).optional() });
  app.get('/v1/marketplace/config', async (req) => { const p = user(req); const cfg = await marketConfig(ctx, p.workspaceId); return { ...cfg, builtin_sources: BUILTIN_SOURCES.map((s) => s.id), sources_all: sourcesFor(cfg), github_token_set: Boolean(deps.githubToken) }; });
  app.put('/v1/marketplace/config', async (req) => {
    const p = user(req); requireRole(p, 'admin');
    const b = z.object({ enabled: z.boolean(), sources: z.array(z.object({ repo: z.string().max(200), ref: z.string().max(100).default('main') })).max(20) }).parse(req.body);
    return saveMarketConfig(ctx, p.workspaceId, p.userId, b);
  });
  app.get('/v1/marketplace/search', async (req) => {
    const p = user(req); const q = kindQuery.parse(req.query);
    const cfg = await marketConfig(ctx, p.workspaceId);
    if (!cfg.enabled) return { items: [], warnings: [{ source: 'marketplace', message: 'The marketplace is turned off for this workspace.' }], sources: [], disabled: true };
    return search(deps, sourcesFor(cfg), { kind: q.kind, q: q.q, ...(q.source ? { source: q.source } : {}), ...(q.cursor ? { cursor: q.cursor } : {}), ...(q.limit ? { limit: q.limit } : {}) });
  });
  app.get('/v1/marketplace/item', async (req) => {
    const p = user(req); const id = z.object({ id: z.string().min(3).max(600) }).parse(req.query).id;
    const cfg = await marketConfig(ctx, p.workspaceId);
    if (!cfg.enabled) throw new AzhiError(ErrorClass.invalidInput, 'the marketplace is turned off for this workspace');
    const r = await resolve(deps, sourcesFor(cfg), id);
    return { ...r, guides: harnessGuides({ kind: r.item.kind, slug: r.item.slug, definition: r.definition }) };
  });
  app.post('/v1/marketplace/import', async (req) => {
    const p = user(req); requireRole(p, 'author');
    const b = z.object({ id: z.string().min(3).max(600), slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(), name: z.string().min(1).max(120).optional() }).parse(req.body);
    return importItem(ctx, deps, p.workspaceId, p.userId, b.id, { ...(b.slug ? { slug: b.slug } : {}), ...(b.name ? { name: b.name } : {}) });
  });
}
