import { checkRepoAccess, type GithubConfig, type RepoAccess, type WriteProbe } from '../gateway/tools/github.js';

/** What a GitHub tool needs from a fine-grained token, proved with a harmless write (see checkRepoAccess). */
export const WRITE_PROBES: Record<string, WriteProbe[]> = { 'github.push-branch': ['contents'], 'github.create-pull-request': ['pull_requests'] };
export const probesFor = (toolRef: string): WriteProbe[] => WRITE_PROBES[toolRef.replace(/@\d+$/, '')] ?? [];
import type { ModelDefaults } from '../agents/profile.js';
import { builderModels, type ModelProviderId } from '../builder/models.js';
import type { AgentNode, ToolNode } from '../definition/types.js';
import type { ToolSpec } from '../gateway/types.js';
import { loadCatalog } from '../server/catalog.js';
import type { AppContext } from '../server/context.js';
import { resolveSecret } from '../server/secrets.js';
import type { VersionRow } from '../server/workflows.js';
import { buildRunPlan } from './run-plan.js';

/**
 * Checks a workflow against the real systems it uses before it is started: that every tool it
 * calls is registered with its secret set, that each GitHub token can use the repositories the
 * run will touch (and has what the step needs to do there), that Slack accepts its token, and
 * everything the run plan already checks (workers, datasets, signature). Where a repository
 * comes from a run input, the input given for this run is checked too.
 */
export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skipped';
export interface PreflightCheck {
  id: string;
  kind: 'plan' | 'tool' | 'secret' | 'dataset' | 'github' | 'slack' | 'model';
  status: CheckStatus;
  /** What was checked, such as a tool, a secret or a repository. */
  target: string;
  node?: string;
  message: string;
  fix?: string;
  /** A sign-in the run can start without; set `target` as a secret to use the step. */
  optional?: boolean;
}
export interface PreflightReport {
  ok: boolean;
  checks: PreflightCheck[];
}

const REPO = /^[\w.-]+\/[\w.-]+$/;

/** A value from the workflow file as a string, when it is a literal or a plain input reference. */
function textOf(v: unknown, inputs: Record<string, unknown>): { value?: string; from?: string } {
  if (typeof v === 'string') return { value: v };
  if (v && typeof v === 'object' && typeof (v as { ref?: unknown }).ref === 'string') {
    const m = /^inputs\.([A-Za-z_]\w*)$/.exec((v as { ref: string }).ref);
    if (m) return { value: typeof inputs[m[1]!] === 'string' ? (inputs[m[1]!] as string) : undefined, from: `input ${m[1]}` };
  }
  return {};
}

const apiFor = (host?: string) => {
  const h = (host ?? 'https://github.com').replace(/\/+$/, '');
  return h === 'https://github.com' ? 'https://api.github.com' : `${h}/api/v3`;
};

const fromAccess = (a: RepoAccess, base: Pick<PreflightCheck, 'id' | 'target' | 'node'>): PreflightCheck => ({
  ...base,
  kind: 'github',
  status: a.ok ? (a.warning ? 'warn' : 'ok') : 'fail',
  message: a.ok && a.warning ? `${a.message} ${a.warning}` : a.message,
  ...(a.fix ? { fix: a.fix } : {}),
});

/** The model list a plan provider is checked against (the builder's lists are keyed by the OpenCode and ChatGPT names). */
const LIST_PROVIDER: Record<string, ModelProviderId> = { anthropic: 'anthropic', openai: 'openai', 'github-copilot': 'opencode', 'openai-chatgpt': 'chatgpt' };

export async function preflight(ctx: AppContext, workspaceId: string, version: VersionRow, opts: { inputs?: Record<string, unknown>; principal?: { userId: string; role: string }; modelDefaults?: ModelDefaults | null } = {}): Promise<PreflightReport> {
  const inputs = opts.inputs ?? {};
  const checks: PreflightCheck[] = [];
  const catalog = await loadCatalog(ctx, workspaceId);
  // The run's own provider/model choice, so the steps are checked as they will run.
  const plan = await buildRunPlan(ctx, workspaceId, version, opts.principal, opts.modelDefaults);
  const secretCache = new Map<string, Promise<string | undefined>>();
  // Why a secret that exists could not be resolved (the GitHub CLI missing or signed out), so it is reported
  // as that and not as a secret that was never set.
  const secretErrors = new Map<string, string>();
  const secret = (name: string) => {
    if (!secretCache.has(name)) secretCache.set(name, resolveSecret(ctx, workspaceId, name).then((s) => s?.value, (err) => { secretErrors.set(name, (err as Error).message); return undefined; }));
    return secretCache.get(name)!;
  };

  // What the run plan already knows: missing secrets, datasets and tools first, then its other blockers.
  const named = new Set<string>();
  for (const g of plan.missing_grants) {
    named.add(`${g.node}:${g.name}`);
    checks.push({
      id: `${g.kind}:${g.name}:${g.node}`,
      kind: g.kind === 'secret' ? 'secret' : g.kind === 'dataset' ? 'dataset' : 'tool',
      status: g.optional ? 'warn' : 'fail',
      target: g.name,
      node: g.node,
      ...(g.optional ? { optional: true } : {}),
      message: g.optional ? `Not signed in: ${g.name} is not set (${g.node} needs it only if this run reaches that step).` : g.kind === 'secret' ? `The secret ${g.name} is not set (used by ${g.node}).` : g.kind === 'dataset' ? `The dataset ${g.name} is not available to this workflow (read by ${g.node}).` : `The tool ${g.name} is not registered (called by ${g.node}).`,
      fix: g.optional ? 'Sign in below to use it, or start without: the run fails at that step only if it is reached.' : g.kind === 'secret' ? 'Set it under Secrets, or from the Marketplace page of this workflow.' : g.kind === 'dataset' ? 'Create and publish the dataset, or grant access to it.' : 'Register the tool, or install the workflow from the Marketplace.',
    });
  }
  for (const b of plan.blockers) {
    if (b.node && plan.missing_grants.some((g) => g.node === b.node && b.message.includes(g.name))) continue;
    checks.push({ id: `plan:${b.code}:${b.node ?? ''}`, kind: 'plan', status: 'fail', target: b.node ?? 'workflow', ...(b.node ? { node: b.node } : {}), message: b.message });
  }

  const pending: Array<Promise<PreflightCheck | undefined>> = [];
  const seen = new Set<string>();
  const once = (key: string, run: () => Promise<PreflightCheck | undefined>) => {
    if (seen.has(key)) return;
    seen.add(key);
    pending.push(run());
  };
  const github = (credential: string | undefined, cfg: GithubConfig, repo: string, need: 'read' | 'write', node: string, target: string, probes: WriteProbe[] = []) =>
    once(`gh:${credential}:${cfg.api_url ?? ''}:${repo.toLowerCase()}:${need}:${probes.join(',')}`, async () => {
      if (!credential) return undefined;
      const token = await secret(credential);
      if (!token && secretErrors.has(credential)) {
        return { id: `github:${credential}:${repo}:${need}`, kind: 'github', status: 'fail', target: `${repo} with ${credential}`, node, message: `The secret ${credential} could not be read: ${secretErrors.get(credential)}` };
      }
      if (!token) return undefined; // reported above as a missing secret
      return fromAccess(await checkRepoAccess(cfg, token, repo, need, undefined, probes), { id: `github:${credential}:${repo}:${need}${probes.length ? `:${probes.join('+')}` : ''}`, target: `${repo} with ${credential}`, node });
    });

  // A checkout and the GitHub tools of one workflow talk to the same GitHub, so the tools' API address
  // (an Enterprise server's) also serves the checkout's token check.
  const toolApi = version.plan.nodes
    .map((n) => (n.type === 'tool' ? ((catalog.get((n.def as ToolNode).tool)?.transport as { config?: GithubConfig } | undefined)?.config?.api_url) : undefined))
    .find(Boolean);

  for (const n of version.plan.nodes) {
    if (n.type === 'tool') {
      const def = n.def as ToolNode;
      const spec: ToolSpec | undefined = catalog.get(def.tool);
      if (!spec) continue;
      const cfg = ((spec.transport as { config?: GithubConfig }).config ?? {}) as GithubConfig;
      const need = spec.effect === 'read' ? 'read' : 'write';
      if (Array.isArray(cfg.repos)) {
        for (const repo of cfg.repos) github(spec.credential, cfg, repo, need, n.id, repo, need === 'write' ? probesFor(def.tool) : []);
        // A repository taken from this run's input must be one the tool allows.
        const arg = textOf((def.arguments as Record<string, unknown> | undefined)?.repo, inputs);
        if (arg.from && arg.value !== undefined) {
          const allowed = cfg.repos.some((r) => r.toLowerCase() === arg.value!.toLowerCase());
          checks.push(
            !REPO.test(arg.value)
              ? { id: `repo:${n.id}`, kind: 'github', status: 'fail', target: arg.value, node: n.id, message: `${arg.value} is not a repository name (owner/name).` }
              : allowed
                ? { id: `repo:${n.id}`, kind: 'github', status: 'ok', target: arg.value, node: n.id, message: `${arg.value} is one of the repositories ${def.tool} may use.` }
                : { id: `repo:${n.id}`, kind: 'github', status: 'fail', target: arg.value, node: n.id, message: `${arg.value} is not in the repositories ${def.tool} may use (${cfg.repos.join(', ')}).`, fix: `Add ${arg.value} to the allowed repositories under Workflow settings, Connections.` },
          );
        }
      }
    }
    if (n.type === 'agent') {
      const ws = (n.def as AgentNode).workspace;
      if (!ws?.credential) continue;
      const repo = textOf(ws.repo, inputs);
      if (repo.value === undefined) {
        if (repo.from) checks.push({ id: `ws:${n.id}`, kind: 'github', status: 'warn', target: n.id, node: n.id, message: `${repo.from} has no value yet, so the checkout of ${n.id} cannot be checked.` });
        else checks.push({ id: `ws:${n.id}`, kind: 'github', status: 'skipped', target: n.id, node: n.id, message: `The repository for ${n.id} comes from an expression and is checked when the run starts.` });
        continue;
      }
      if (!REPO.test(repo.value)) {
        checks.push({ id: `ws:${n.id}`, kind: 'github', status: 'fail', target: repo.value, node: n.id, message: `${repo.value} is not a repository name (owner/name).` });
        continue;
      }
      github(ws.credential, { api_url: toolApi ?? apiFor(ws.host) }, repo.value, ws.mode === 'write' ? 'write' : 'read', n.id, repo.value);
    }
    if (n.type === 'notify') {
      const spec = catalog.get('slack.post-message@1');
      if (!spec?.credential) continue;
      once(`slack:${spec.credential}`, async () => {
        const token = await secret(spec.credential!);
        if (!token) return undefined;
        try {
          const res = await fetch(`${ctx.settings.slackApiUrl ?? 'https://slack.com/api'}/auth.test`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=utf-8' }, body: '{}', signal: AbortSignal.timeout(10_000) });
          const body = (await res.json()) as { ok?: boolean; error?: string; team?: string };
          return body.ok
            ? { id: `slack:${spec.credential}`, kind: 'slack' as const, status: 'ok' as const, target: spec.credential!, node: n.id, message: `Slack accepts the token${body.team ? ` (workspace ${body.team})` : ''}.` }
            : { id: `slack:${spec.credential}`, kind: 'slack' as const, status: 'fail' as const, target: spec.credential!, node: n.id, message: `Slack refuses the token: ${body.error ?? 'unknown error'}.`, fix: 'Create a new bot token and save it as the secret.' };
        } catch (err) {
          return { id: `slack:${spec.credential}`, kind: 'slack' as const, status: 'warn' as const, target: spec.credential!, node: n.id, message: `Could not reach Slack to check the token: ${(err as Error).message}` };
        }
      });
    }
  }
  // Each distinct provider and model an agent step will use, against the provider's own model list: a model
  // the list does not offer would otherwise fail that step mid-run. A list that cannot be read is a warning.
  const missingSecret = new Set(plan.missing_grants.filter((g) => g.kind === 'secret').map((g) => g.node));
  for (const np of plan.nodes) {
    const m = np.model;
    const listProvider = m && LIST_PROVIDER[m.provider];
    if (!m || !m.name || !listProvider || missingSecret.has(np.id)) continue; // scripted, no model named, or already reported as a missing secret
    const { provider, name } = m;
    once(`model:${provider}:${name}`, async () => {
      const base = { id: `model:${provider}:${name}`, kind: 'model' as const, target: `${provider} ${name}`, node: np.id };
      let list: Awaited<ReturnType<typeof builderModels>>;
      try {
        list = await builderModels(ctx, workspaceId, listProvider, true);
      } catch (err) {
        return { ...base, status: 'warn' as const, message: `Could not check that ${provider} offers ${name}: ${(err as Error).message}` };
      }
      if (list.source !== 'live') return { ...base, status: 'warn' as const, message: `Could not verify that ${provider} offers ${name}${list.note ? ` (${list.note})` : ''}.` };
      if (list.models.some((x) => x.id === name)) return { ...base, status: 'ok' as const, message: `${provider} offers ${name}.` };
      // The plan's list is what Codex's picker shows; OpenAI still serves some models it leaves out.
      if (listProvider === 'chatgpt') return { ...base, status: 'warn' as const, message: `Your ChatGPT plan's model list does not show ${name} (used by ${np.id}); the step fails if OpenAI no longer serves it.` };
      const some = list.models.slice(0, 5).map((x) => x.id).join(', ');
      return { ...base, status: 'fail' as const, message: `${provider} does not offer ${name} (used by ${np.id}); it offers ${some}${list.models.length > 5 ? ', …' : ''}.`, fix: `Choose another model for this step: the profile's model, or --model with --force-model for this run.` };
    });
  }
  for (const c of await Promise.all(pending)) if (c) checks.push(c);

  // What is in place, so the list shows what was checked and not only what failed.
  for (const n of version.plan.nodes) {
    if (n.type !== 'tool') continue;
    const def = n.def as ToolNode;
    const spec = catalog.get(def.tool);
    if (spec && !checks.some((c) => c.node === n.id && (c.status === 'fail' || c.optional))) checks.push({ id: `tool:${n.id}`, kind: 'tool', status: 'ok', target: def.tool, node: n.id, message: `${def.tool} is registered${spec.credential ? ` and its secret ${spec.credential} is set` : ''}.` });
  }
  return { ok: !checks.some((c) => c.status === 'fail'), checks };
}
