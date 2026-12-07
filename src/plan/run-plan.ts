import { budgetAmount, budgetStatus, describeBudget, exceededBudgets } from '../server/budgets.js';
import type { PlanNode } from '../compiler/plan.js';
import type { TaintReport } from '../compiler/taint.js';
import type { AgentNode, RetrieveNode, ScriptNode, SubworkflowNode } from '../definition/types.js';
import { applyModelDefaults, parseProfile, usesDefaultModel, type AgentProfile, type ModelDefaults } from '../agents/profile.js';
import { PROVIDER_DEFAULTS } from '../agents/providers.js';
import { chatgptAuth } from '../agents/chatgpt-auth.js';
import { resolveSecret } from '../server/secrets.js';
import { profilePath } from '../compiler/compile.js';
import { EXECUTORS, isHarness } from '../executors/capabilities.js';
import { resolveDatasetRef } from '../knowledge/datasets.js';
import { packageFile } from '../server/packages.js';
import { loadCatalog } from '../server/catalog.js';
import type { AppContext } from '../server/context.js';
import { evaluateWorkerTrust } from '../server/trust.js';
import { resolveVersion, type VersionRow } from '../server/workflows.js';
import type { PackageSignature } from '../security/signing.js';
import { failureModeCoverage, type ModeCoverage } from './failure-modes.js';

/**
 * The run plan (spec section 3): before anything executes, every requirement of every node is
 * marked native, bridged, unsupported or unverified for this executor, worker and workspace;
 * policy coverage says which actions the gateway enforces, which the harness controls and which
 * are unobservable; taint paths and missing grants are listed. Unsupported blocks the run.
 */
export type Mark = 'native' | 'bridged' | 'unsupported' | 'unverified';
export type Enforcement = 'enforced' | 'harness' | 'unobservable';

export interface Requirement {
  name: string;
  mark: Mark;
  detail: string;
}

export interface Coverage {
  action: string;
  enforcement: Enforcement;
  detail: string;
}

export interface NodePlan {
  id: string;
  type: string;
  executor?: string;
  requirements: Requirement[];
  coverage: Coverage[];
  tainted?: string;
  /** An agent step's model: where the provider and model came from (its profile, the workflow's defaults, or this run's choice). */
  model?: { provider: string; name: string | null; source: 'profile' | 'server_default' | 'workflow_default' | 'run_choice' };
  /** An OpenCode step's harness files, measured: what the model reads besides the step's input. */
  harness_context?: HarnessContext;
}

/**
 * The size of an OpenCode step's harness: the agent and command bodies are in front of the model on every turn,
 * a skill's body once the agent loads it. Tokens are estimated at four characters each, never counted; `over` says the
 * estimate passed HARNESS_CONTEXT_WARN_TOKENS, a hint to trim rules, not a limit.
 */
export interface HarnessContext {
  always_chars: number;
  skill_chars: number;
  skills: number;
  est_tokens: number;
  over: boolean;
}

export const HARNESS_CONTEXT_WARN_TOKENS = 12_000;

export async function harnessContextSize(oc: NonNullable<AgentProfile['harness']>['opencode'], read: (path: string) => Promise<Buffer | undefined>): Promise<HarnessContext> {
  const size = async (p?: string) => (p ? ((await read(p))?.toString('utf8').length ?? 0) : 0);
  const always = (await size(oc?.agent)) + (await size(oc?.command));
  let skill = 0;
  for (const d of oc?.skills ?? []) skill += await size(`${d.replace(/\/$/, '')}/SKILL.md`);
  const est = Math.ceil((always + skill) / 4);
  return { always_chars: always, skill_chars: skill, skills: (oc?.skills ?? []).length, est_tokens: est, over: est > HARNESS_CONTEXT_WARN_TOKENS };
}

export interface Blocker {
  code: string;
  message: string;
  node?: string;
}

export interface RunPlanReport {
  workflow: string;
  version: number;
  package_hash: string;
  signer: { publisher?: string; verified: boolean; error?: string };
  ok: boolean;
  nodes: NodePlan[];
  taint: TaintReport;
  missing_grants: Array<{ kind: 'secret' | 'dataset' | 'tool'; name: string; node: string; optional?: boolean }>;
  worker_trust: Array<{ worker: string; name: string; policy: unknown; accepted: boolean; reason?: string }>;
  /** The seven ways an agent run fails while it looks green, and how far this workflow is covered (docs/failure-modes.md). */
  failure_modes: ModeCoverage[];
  blockers: Blocker[];
}

/**
 * What a script step's `limits.memory_mb` needs from a worker. Only a worker with `prlimit` (Linux) can enforce it;
 * on Windows and macOS the step runs with its time limit alone. That is a warning (`unverified`), not a refusal, so
 * a workflow written on one platform installs on another without being edited, and the plan says plainly that the
 * limit is not enforced. A server that must never run a step without its memory limit sets
 * AZHI_REQUIRE_MEMORY_LIMITS=1, which makes it a blocker again.
 */
export function memoryRequirement(memoryMb: number, enforceable: boolean, anyWorker: boolean, strict = process.env.AZHI_REQUIRE_MEMORY_LIMITS === '1'): Requirement {
  const name = `memory limit ${memoryMb} MB`;
  if (enforceable) return { name, mark: 'native', detail: 'prlimit' };
  if (!anyWorker) return { name, mark: 'unverified', detail: 'no capable worker online' };
  if (strict) return { name, mark: 'unsupported', detail: 'no worker can enforce memory limits (this server requires them: AZHI_REQUIRE_MEMORY_LIMITS=1)' };
  return { name, mark: 'unverified', detail: 'not enforced here: only a Linux worker with prlimit can; the step runs with its time limit only' };
}

export async function buildRunPlan(ctx: AppContext, workspaceId: string, version: VersionRow, principal?: { userId: string; role: string }, runChoice?: ModelDefaults | null): Promise<RunPlanReport> {
  const plan = version.plan;
  // The run's choice wins over the workflow's defaults; both apply only to steps that say `name: default`.
  const modelDefaults: { value?: ModelDefaults; from: 'workflow_default' | 'run_choice' } = runChoice?.provider ? { value: runChoice, from: 'run_choice' } : { value: version.definition.model_defaults, from: 'workflow_default' };
  const catalog = await loadCatalog(ctx, workspaceId);
  const secrets = new Set((await ctx.pool.query(`SELECT DISTINCT name FROM secrets WHERE workspace_id=$1`, [workspaceId])).rows.map((r) => r.name as string));
  const workers = (
    await ctx.pool.query(`SELECT id, name, capabilities FROM workers WHERE workspace_id=$1 AND task_queue LIKE 'azhi-exec-%' AND last_heartbeat > now() - interval '30 seconds'`, [workspaceId])
  ).rows as Array<{ id: string; name: string; capabilities: { runtimes?: Record<string, { version: string }>; limits?: { memory?: boolean }; features?: string[] } }>;
  const localFolders = new Set((await ctx.pool.query(`SELECT name FROM local_folders WHERE workspace_id=$1`, [workspaceId])).rows.map((r) => r.name as string));
  const trust = await evaluateWorkerTrust(ctx, workspaceId, (version.signature as PackageSignature | null) ?? null, version.package_hash);
  const accepting = new Set(trust.workers.filter((w) => w.accepted).map((w) => w.worker));

  const blockers: Blocker[] = [];
  const missing: RunPlanReport['missing_grants'] = [];
  const nodes: NodePlan[] = [];

  const toolRequirement = (n: PlanNode, ref: string): Requirement => {
    const spec = catalog.get(ref);
    if (!spec) return { name: `tool ${ref}`, mark: 'unsupported', detail: 'not registered' };
    const absent = Boolean(spec.credential && !secrets.has(spec.credential));
    if (absent) missing.push({ kind: 'secret', name: spec.credential!, node: n.id, ...(spec.credential_optional ? { optional: true } : {}) });
    return {
      name: `tool ${ref}`,
      mark: absent && !spec.credential_optional ? 'unsupported' : 'native',
      detail: `${spec.effect} via ${spec.transport.kind}${spec.credential ? `, credential '${spec.credential}' ${absent ? (spec.credential_optional ? 'not signed in (optional)' : 'MISSING') : 'set'}` : ''}`,
    };
  };

  const workerRequirements = (runtime: string, memoryMb?: number): Requirement[] => {
    const capable = workers.filter((w) => w.capabilities.runtimes?.[runtime]);
    const reqs: Requirement[] = [];
    if (!workers.length) reqs.push({ name: `${runtime} runtime on a worker`, mark: 'unverified', detail: 'no worker online; the run will wait (worker_offline)' });
    else if (!capable.length) reqs.push({ name: `${runtime} runtime on a worker`, mark: 'unsupported', detail: `none of ${workers.length} online workers has ${runtime}` });
    else reqs.push({ name: `${runtime} runtime on a worker`, mark: 'native', detail: capable.map((w) => `${w.name}: ${runtime} ${w.capabilities.runtimes![runtime]!.version}`).join(', ') });
    if (memoryMb) reqs.push(memoryRequirement(memoryMb, capable.some((w) => w.capabilities.limits?.memory), capable.length > 0));
    if (capable.length) {
      const trusted = capable.filter((w) => accepting.has(w.id));
      const refusals = trust.workers.filter((w) => !w.accepted && capable.some((c) => c.id === w.worker));
      reqs.push({
        name: 'worker trust policy accepts the package signer',
        mark: trusted.length ? 'native' : 'unsupported',
        detail: trusted.length ? `accepted by ${trusted.map((w) => w.name).join(', ')}` : refusals.map((r) => `${r.name}: ${r.reason}`).join('; '),
      });
      if (!trusted.length) blockers.push({ code: 'worker_trust_denied', message: `no capable worker will run this package (${refusals.map((r) => `${r.name}: ${r.reason}`).join('; ')})` });
    }
    return reqs;
  };

  /** An OpenCode step's workspace clone and harness setup: what runs on the worker outside the gateway. */
  const opencodeSetup = async (def: AgentNode, nodeId: string, np: NodePlan) => {
    const ws = def.workspace;
    if (ws) {
      const withGit = workers.filter((w) => w.capabilities.runtimes?.git && w.capabilities.runtimes?.opencode);
      np.requirements.push(
        !workers.length
          ? { name: 'git on a worker', mark: 'unverified', detail: 'no worker online' }
          : withGit.length
            ? { name: 'git on a worker', mark: 'native', detail: withGit.map((w) => `${w.name}: git ${w.capabilities.runtimes!.git!.version}`).join(', ') }
            : { name: 'git on a worker', mark: 'unsupported', detail: 'no online OpenCode worker has git' },
      );
      if (ws.local) {
        // A local folder (docs/local-workspaces.md): registered by an admin, opened only by a worker started to allow it.
        const registered = localFolders.has(ws.local);
        np.requirements.push({ name: `local folder ${ws.local}`, mark: registered ? 'native' : 'unsupported', detail: registered ? 'registered in this workspace' : 'not registered; an admin adds it on the Workers page' });
        const allowing = workers.filter((w) => w.capabilities.runtimes?.opencode && w.capabilities.features?.includes('workspace_local'));
        np.requirements.push(
          !workers.length
            ? { name: 'worker allows local folders', mark: 'unverified', detail: 'no worker online' }
            : allowing.length
              ? { name: 'worker allows local folders', mark: 'native', detail: allowing.map((w) => w.name).join(', ') }
              : { name: 'worker allows local folders', mark: 'unsupported', detail: 'no online OpenCode worker was started with local folders allowed (azhi up --local-folders)' },
        );
        np.coverage.push({
          action: 'works in a local folder',
          enforcement: 'unobservable',
          detail: `a git worktree of '${ws.local}' on the worker's machine, on the run's own branch (azhi/<run id>). It is not a temporary directory: it stays when the step and the run end, and the gateway cannot see what is read or written there. Hooks and host git config are off; nothing is merged or pushed`,
        });
      } else {
        if (ws.credential) {
          if (!secrets.has(ws.credential)) missing.push({ kind: 'secret', name: ws.credential, node: nodeId });
          np.requirements.push({ name: `workspace credential ${ws.credential}`, mark: secrets.has(ws.credential) ? 'native' : 'unsupported', detail: secrets.has(ws.credential) ? `sent only to ${ws.host ?? 'https://github.com'} during the fetch` : 'secret is not set' });
        }
        np.coverage.push({
          action: 'workspace clone',
          enforcement: 'harness',
          detail: `fresh temporary directory on the worker, isolated HOME and git config, credential ${ws.credential ? 'held in the fetch environment only, never written to the checkout' : 'none'}; deleted when the step ends`,
        });
      }
      const fromRef = ws.from !== undefined && typeof ws.from === 'object' && ws.from !== null && 'ref' in ws.from ? String(ws.from.ref) : undefined;
      if (fromRef) {
        const producer = fromRef.split('.')[1] ?? fromRef;
        const continuing = workers.filter((w) => w.capabilities.runtimes?.opencode && w.capabilities.features?.includes('workspace_continuation'));
        np.requirements.push(
          !workers.length
            ? { name: 'worker supports workspace continuation', mark: 'unverified', detail: 'no worker online' }
            : continuing.length
              ? { name: 'worker supports workspace continuation', mark: 'native', detail: continuing.map((w) => w.name).join(', ') }
              : { name: 'worker supports workspace continuation', mark: 'unsupported', detail: 'no online OpenCode worker has a build with workspace continuation; upgrade the worker' },
        );
        np.coverage.push({
          action: `workspace continues from ${producer}`,
          enforcement: 'harness',
          detail: `starts from the change step ${producer} made: the worker fetches that change's own base commit (not the step's ref, which may have moved on), checks every path, applies the files and commits them locally. The files are untrusted data from an agent; nothing is pushed`,
        });
      }
      if (ws.merge_ref !== undefined) {
        const merging = workers.filter((w) => w.capabilities.runtimes?.opencode && w.capabilities.features?.includes('workspace_merge'));
        np.requirements.push(
          !workers.length
            ? { name: 'worker supports workspace merge', mark: 'unverified', detail: 'no worker online' }
            : merging.length
              ? { name: 'worker supports workspace merge', mark: 'native', detail: merging.map((w) => w.name).join(', ') }
              : { name: 'worker supports workspace merge', mark: 'unsupported', detail: 'no online OpenCode worker has a build with workspace merge; upgrade the worker' },
        );
        np.coverage.push({
          action: 'merges a ref into the checkout',
          enforcement: 'harness',
          detail: 'git merge --no-commit on the worker, with git hooks off and no host git config; conflicts stay in the tree as markers and the merge is never committed or pushed',
        });
      }
      if (ws.mode === 'write') {
        np.coverage.push({
          action: 'edits in the checkout',
          enforcement: 'harness',
          detail: ws.local
            ? 'OpenCode may edit files inside the worktree only (no shell, external directories denied); the repository\'s git directory is outside it. The worker commits the change to the run\'s branch and returns it as this step\'s output. Nothing is pushed'
            : 'OpenCode may edit files inside the checkout only (no shell, external directories denied); git metadata is kept outside it. Nothing is pushed from the worker: the change comes back as this step\'s output for a later, gated write tool',
        });
      }
      if (ws.test) {
        np.coverage.push({
          action: `test command: ${ws.test.command}`,
          enforcement: 'unobservable',
          detail: `runs on the worker in the checkout, after the agent's edits, with no secrets in its environment (up to ${ws.test.attempts ?? 1} attempt(s)); this executes repository code the agent may have written, so use a worker you would trust as a CI runner for this repository`,
        });
      }
      if (ws.smoke) {
        np.coverage.push({
          action: `smoke command: ${ws.smoke.command}`,
          enforcement: 'unobservable',
          detail: 'runs the changed program once on the worker after the tests pass, with no secrets in its environment; its exit code and output are evidence in the step\'s workspace.smoke, and one failure goes back to the agent. It proves only what the command exercises',
        });
      }
    }
    let harness: AgentProfile['harness'];
    try {
      harness = parseProfile((await packageFile(ctx, workspaceId, version.package_hash, profilePath(def.profile))).toString('utf8'), def.profile).harness;
    } catch {
      return;
    }
    const oc = harness?.opencode;
    if (oc?.tools?.length) np.coverage.push({ action: `OpenCode tools ${oc.tools.join(', ')}`, enforcement: 'harness', detail: 'read-only, limited to the step directory by OpenCode permission rules (external directories denied)' });
    for (const name of Object.keys(oc?.mcp ?? {})) {
      np.coverage.push({ action: `MCP server ${name}`, enforcement: 'unobservable', detail: 'a local process from the package, outside the gateway; its calls are not ledgered (trusted-author packages only)' });
    }
    if (oc) np.harness_context = await harnessContextSize(oc, (p) => packageFile(ctx, workspaceId, version.package_hash, p).catch(() => undefined));
  };

  /** A child workflow a step starts (a subworkflow step, or the body of a parallel step): published, and not this workflow. */
  const childRequirement = async (workflow: string, nodeId: string, np: NodePlan) => {
    const target = await resolveVersion(ctx, workspaceId, workflow);
    if (!target || target.draft) {
      np.requirements.push({ name: `subworkflow ${workflow}`, mark: 'unsupported', detail: 'no published version in this workspace' });
      blockers.push({ code: 'subworkflow_missing', message: `subworkflow '${workflow}' has no published version`, node: nodeId });
    } else if (target.slug === version.slug) {
      np.requirements.push({ name: `subworkflow ${workflow}`, mark: 'unsupported', detail: 'a workflow cannot call itself' });
      blockers.push({ code: 'subworkflow_recursion', message: `workflow '${version.slug}' calls itself`, node: nodeId });
    } else {
      np.requirements.push({ name: `subworkflow ${target.slug}`, mark: 'native', detail: `published version ${target.version}, resolved when the node starts` });
    }
    np.coverage.push({ action: 'child run', enforcement: 'enforced', detail: "its own run with its own plan, ledger and trust checks, acting as the parent's principal; its output is treated as untrusted" });
  };

  for (const n of plan.nodes) {
    const np: NodePlan = { id: n.id, type: n.type, requirements: [], coverage: [] };
    if (plan.taint.tainted[n.id]) np.tainted = plan.taint.tainted[n.id];
    switch (n.type) {
      case 'tool':
        np.requirements.push(toolRequirement(n, n.tool!.ref));
        np.coverage.push({ action: `${n.tool!.ref} (${n.tool!.effect})`, enforcement: 'enforced', detail: n.tool!.effect === 'read' ? 'gateway authorises, validates and projects' : 'gateway authorises and ledgers the write' });
        break;
      case 'notify':
        np.requirements.push(toolRequirement(n, 'slack.post-message@1'));
        np.coverage.push({ action: 'slack.post-message@1 (write-dedupable)', enforcement: 'enforced', detail: 'gateway ledgers the post; dedupe by action ID in message metadata' });
        break;
      case 'script': {
        const def = n.def as ScriptNode;
        np.requirements.push(...workerRequirements(def.runtime, def.limits?.memory_mb));
        np.coverage.push(
          { action: 'tool calls from the script', enforcement: 'enforced', detail: 'only through the gateway with a run-scoped token' },
          { action: 'network and filesystem access from the script process', enforcement: 'unobservable', detail: 'a subprocess is not a sandbox; trusted-author packages only' },
        );
        break;
      }
      case 'parallel':
      case 'loop':
        if ('rounds' in n.def) {
          // The join needs no worker: each round's steps are in the plan with their own requirements.
          np.coverage.push({ action: 'rounds', enforcement: 'enforced', detail: `at most ${(n.def as { max_iterations: number }).max_iterations} rounds, each step listed in this plan and able to run once per round; the first exit rule that holds ends the loop` });
          break;
        }
        if ((n.def as { node?: { type?: string } }).node?.type === 'subworkflow') {
          // One child run per item: the same requirement as a subworkflow step, and no worker of its own.
          await childRequirement((n.def as unknown as { node: SubworkflowNode }).node.workflow, n.id, np);
          np.coverage.push({ action: 'items', enforcement: 'enforced', detail: 'each item starts its own child run, at most max_concurrency at a time' });
          break;
        }
        if (n.tool) np.requirements.push(toolRequirement(n, n.tool.ref));
        else np.requirements.push(...workerRequirements((n.def as unknown as { node: ScriptNode }).node.runtime));
        np.coverage.push(
          n.type === 'loop'
            ? { action: 'iterations', enforcement: 'enforced', detail: 'one tool call or script attempt per iteration, at most max_iterations, stopped by the exit condition' }
            : { action: 'items', enforcement: 'enforced', detail: 'each item runs as its own tool call or script attempt' },
        );
        break;
      case 'agent': {
        const def = n.def as AgentNode;
        const executor = await runExecutor(ctx, workspaceId, version.package_hash, def, modelDefaults.from === 'run_choice' ? modelDefaults.value : undefined);
        np.executor = executor;
        const decl = EXECUTORS[executor];
        if (!decl) {
          np.requirements.push({ name: `executor ${executor}`, mark: 'unsupported', detail: 'unknown executor' });
          break;
        }
        const c = decl.capabilities;
        const mark = (field: keyof typeof c, ok: boolean, bridged = false): Mark => (!ok ? 'unsupported' : c.unverified?.includes(field as never) ? 'unverified' : bridged ? 'bridged' : 'native');
        np.requirements.push(
          { name: 'structured output', mark: mark('structuredOutput', c.structuredOutput !== 'none'), detail: `${c.structuredOutput}; up to 2 repair attempts` },
          { name: 'usage reporting', mark: mark('usage', c.usage !== 'unavailable'), detail: c.usage },
          { name: 'cancellation', mark: mark('cancellation', c.cancellation !== 'none'), detail: c.cancellation },
        );
        if (executor === 'model-agent' || isHarness(executor)) np.requirements.push(...(await modelRequirements(ctx, workspaceId, version.package_hash, def, n.id, secrets, missing, executor, modelDefaults.value, modelDefaults.from, np)));
        if (isHarness(executor)) np.requirements.push(...workerRequirements(executor));
        if (def.tools?.length) np.requirements.push({ name: 'gateway tools', mark: mark('gatewayTools', c.gatewayTools !== 'none', c.gatewayTools === 'bridged'), detail: c.gatewayTools });
        for (const t of def.tools ?? []) np.requirements.push(toolRequirement(n, t));
        if (def.requires?.enforced_restrictions && c.ambientTools === 'uncontrolled') {
          np.requirements.push({ name: 'enforced restrictions', mark: 'unsupported', detail: `${executor} ambient tools are uncontrolled` });
        }
        np.coverage.push({ action: 'gateway tool calls', enforcement: 'enforced', detail: c.gatewayTools === 'bridged' ? 'bridged to the gateway over MCP' : 'platform-owned tool loop' });
        np.coverage.push({
          action: 'ambient (built-in) tools',
          enforcement: c.ambientTools === 'uncontrolled' ? 'unobservable' : c.ambientTools === 'disableable' && executor === 'model-agent' ? 'enforced' : 'harness',
          detail: executor === 'model-agent' ? 'none exist' : `${c.ambientTools}: ${decl.notes.join('; ')}`,
        });
        const cap = { item: def.context_budget?.max_item_bytes ?? ctx.settings.contextBudget.maxItemBytes, input: def.context_budget?.max_input_bytes ?? ctx.settings.contextBudget.maxInputBytes };
        if (cap.item !== undefined || cap.input !== undefined) {
          const withhold = def.context_budget?.on_exceed === 'withhold';
          np.coverage.push({
            action: 'input cap',
            enforcement: 'enforced',
            detail: `${[cap.item !== undefined ? `${cap.item} bytes per field` : '', cap.input !== undefined ? `${cap.input} bytes in all` : ''].filter(Boolean).join(', ')}; ${withhold ? 'a field over the cap is withheld from the agent, recorded on the run, and shown to approvers' : 'the step fails (budget_exceeded) when the input is over the cap'}`,
          });
        }
        for (const d of def.datasets ?? []) np.requirements.push(await datasetRequirement(ctx, workspaceId, d, n.id, missing, principal));
        if (executor === 'opencode') await opencodeSetup(def, n.id, np);
        break;
      }
      case 'subworkflow': {
        await childRequirement((n.def as SubworkflowNode).workflow, n.id, np);
        break;
      }
      case 'retrieve':
        for (const d of (n.def as RetrieveNode).datasets) np.requirements.push(await datasetRequirement(ctx, workspaceId, d, n.id, missing, principal));
        np.coverage.push({ action: 'dataset reads', enforcement: 'enforced', detail: 'dataset ACL checked before ranking' });
        break;
      case 'report':
        np.coverage.push({ action: 'rendering', enforcement: 'enforced', detail: 'logic-less template in the server; figures pass through unchanged' });
        break;
      case 'condition':
        np.coverage.push({ action: 'routing', enforcement: 'enforced', detail: 'CEL evaluated by the interpreter' });
        break
      case 'approval':
        np.coverage.push({ action: 'decision', enforcement: 'enforced', detail: 'recorded with identity, role check and timestamp' });
        break;
      default:
        break;
    }
    for (const r of np.requirements) if (r.mark === 'unsupported') blockers.push({ code: 'unsupported', message: `${r.name}: ${r.detail}`, node: n.id });
    nodes.push(np);
  }
  if (!trust.signer) blockers.push({ code: 'worker_trust_denied', message: `package signature: ${trust.signatureError}` });

  // Spend limits (operations): a workflow with model turns may not start once a limit it falls
  // under is used up. Workflows without agent nodes spend nothing and are not held back. A Copilot
  // credit limit holds back only workflows with a Copilot agent step.
  if (plan.nodes.some((n) => n.type === 'agent')) {
    const copilot = nodes.some((n) => n.model?.provider === 'github-copilot');
    for (const b of exceededBudgets(await budgetStatus(ctx, workspaceId, version.workflow_id), copilot)) {
      blockers.push({ code: 'budget_exceeded', message: `${describeBudget(b)} of ${budgetAmount(b, b.limit)} is used up (${budgetAmount(b, b.spent)} spent); it resets ${b.resets_at}` });
    }
  }

  const unique = new Map(blockers.map((b) => [`${b.code}:${b.node ?? ''}:${b.message}`, b]));
  const needsWorkers = plan.nodes.some(
    (n) => n.type === 'script' || ((n.type === 'parallel' || n.type === 'loop') && !n.tool && (n.def as { node?: { type?: string } }).node?.type !== 'subworkflow') || (n.type === 'agent' && isHarness((n.def as AgentNode).executor ?? 'model-agent')),
  );
  const finalBlockers = [...unique.values()].filter((b) => b.code !== 'worker_trust_denied' || needsWorkers);
  return {
    workflow: version.slug,
    version: version.version,
    package_hash: version.package_hash,
    signer: { publisher: trust.signer, verified: Boolean(trust.signer), ...(trust.signatureError ? { error: trust.signatureError } : {}) },
    ok: finalBlockers.length === 0,
    nodes,
    taint: plan.taint,
    missing_grants: missing,
    worker_trust: trust.workers,
    failure_modes: failureModeCoverage(plan),
    blockers: finalBlockers,
  };
}

async function datasetRequirement(ctx: AppContext, workspaceId: string, ref: string, node: string, missing: RunPlanReport['missing_grants'], principal?: { userId: string; role: string }): Promise<Requirement> {
  const name = ref.split('@')[0]!;
  const r = await resolveDatasetRef(ctx, workspaceId, ref);
  if (!r) {
    const exists = (await ctx.pool.query(`SELECT 1 FROM datasets WHERE workspace_id=$1 AND name=$2`, [workspaceId, name])).rowCount;
    if (!exists) missing.push({ kind: 'dataset', name: ref, node });
    return { name: `dataset ${ref}`, mark: 'unsupported', detail: exists ? `'${ref}' does not resolve to a published revision` : 'dataset does not exist' };
  }
  if (principal && !datasetAllows(r.dataset.acl, principal)) {
    missing.push({ kind: 'dataset', name: ref, node });
    return { name: `dataset ${ref}`, mark: 'unsupported', detail: `${principal.userId} (${principal.role}) has no access` };
  }
  return { name: `dataset ${ref}`, mark: 'native', detail: `revision ${r.revision}${r.dataset.trusted ? '' : ', marked untrusted'}` };
}

const RANK: Record<string, number> = { viewer: 0, operator: 1, author: 2, admin: 3, owner: 4 };
export function datasetAllows(acl: { roles?: string[]; users?: string[] }, p: { userId: string; role: string }): boolean {
  if (acl.users?.includes(p.userId)) return true;
  return (acl.roles ?? []).some((r) => RANK[p.role]! >= RANK[r]!);
}

/** Where a step's model came from, for the plan: nothing for a model the profile names itself. */
function modelOrigin(explicit: boolean, chosen: 'workflow_default' | 'run_choice' | undefined, defaultName?: string): string {
  if (!chosen) return explicit ? '' : ' (server default)';
  const who = chosen === 'run_choice' ? 'chosen for this run' : 'workflow default';
  return defaultName ? ` (${who})` : ` (${who} provider, its server default model)`;
}

/**
 * The harness an agent step runs on: the one chosen for the run when it can drive the step's provider
 * (and a step with a checkout stays on OpenCode), otherwise the step's own.
 */
async function runExecutor(ctx: AppContext, workspaceId: string, packageHash: string, def: AgentNode, choice?: ModelDefaults): Promise<string> {
  const own = def.executor ?? 'model-agent';
  if (!choice?.executor || !choice.provider) return own;
  const path = profilePath(def.profile);
  try {
    const profile = applyModelDefaults(parseProfile((await packageFile(ctx, workspaceId, packageHash, path)).toString('utf8'), path), choice);
    const provider = profile.model.provider;
    const can = provider !== 'scripted' && EXECUTORS[choice.executor]?.providers.includes(provider) && (!def.workspace || choice.executor === 'opencode');
    return can ? choice.executor : own;
  } catch {
    return own;
  }
}

/** The model binding, credential and budget enforceability of a model-agent node. */
async function modelRequirements(
  ctx: AppContext,
  workspaceId: string,
  packageHash: string,
  def: AgentNode,
  node: string,
  secrets: Set<string>,
  missing: RunPlanReport['missing_grants'],
  executor: string,
  defaults?: ModelDefaults,
  defaultsFrom: 'workflow_default' | 'run_choice' = 'workflow_default',
  np?: NodePlan,
): Promise<Requirement[]> {
  const path = profilePath(def.profile);
  let profile;
  try {
    profile = parseProfile((await packageFile(ctx, workspaceId, packageHash, path)).toString('utf8'), path);
  } catch (e) {
    return [{ name: `profile ${def.profile}`, mark: 'unsupported', detail: (e as Error).message }];
  }
  const chosen = (usesDefaultModel(profile) || defaults?.force) && profile.model.provider !== 'scripted' && defaults?.provider ? defaultsFrom : undefined;
  profile = applyModelDefaults(profile, defaults);
  const reqs: Requirement[] = [];
  if (np && profile.model.provider !== 'scripted') {
    const explicit = Boolean(profile.model.name && profile.model.name !== 'default');
    np.model = { provider: profile.model.provider, name: explicit ? profile.model.name! : PROVIDER_DEFAULTS[profile.model.provider].model(ctx.settings) ?? null, source: chosen ?? (explicit ? 'profile' : 'server_default') };
  }
  if (profile.model.provider === 'scripted') {
    reqs.push({ name: 'model binding', mark: 'native', detail: 'scripted provider (fixtures and tests only)' });
  } else {
    const provider = profile.model.provider;
    const d = PROVIDER_DEFAULTS[provider];
    const explicit = profile.model.name && profile.model.name !== 'default';
    const model = explicit ? profile.model.name : d.model(ctx.settings);
    reqs.push(
      isHarness(executor) && !EXECUTORS[executor]!.providers.includes(provider)
        ? { name: 'model binding', mark: 'unsupported', detail: `the ${executor} adapter supports ${EXECUTORS[executor]!.providers.join(' or ')} profiles only, not ${provider}` }
        : !isHarness(executor) && provider === 'github-copilot'
          ? { name: 'model binding', mark: 'unsupported', detail: 'GitHub Copilot models run through OpenCode only (executor: opencode)' }
        : !isHarness(executor) && provider === 'openai-chatgpt'
          ? { name: 'model binding', mark: 'unsupported', detail: 'ChatGPT plan models run through OpenCode only (executor: opencode)' }
        : model
          ? { name: 'model binding', mark: 'native', detail: `${provider} ${model}${modelOrigin(Boolean(explicit), chosen, defaults?.name)}` }
          : { name: 'model binding', mark: 'unsupported', detail: `the profile uses the default ${provider} model and ${d.modelEnv} is not set` },
    );
    const credential = profile.model.credential ?? d.credential;
    if (!secrets.has(credential)) missing.push({ kind: 'secret', name: credential, node });
    // A ChatGPT step needs a ChatGPT sign-in; a secret that is merely set (e.g. a Copilot token) would fail the step at run time.
    const wrongKind = provider === 'openai-chatgpt' && secrets.has(credential) && !chatgptAuth((await resolveSecret(ctx, workspaceId, credential))?.value ?? '');
    reqs.push({
      name: `credential ${credential}`,
      mark: secrets.has(credential) && !wrongKind ? 'native' : 'unsupported',
      detail: wrongKind ? `is not a ChatGPT sign-in (the ${provider} model needs one): run \`azhi chatgpt login --secret ${credential}\`, or change the profile's credential to a ChatGPT sign-in secret` : secrets.has(credential) ? 'set' : `MISSING (azhi secret set ${credential})`,
    });
  }
  if (def.budget?.max_cost_usd !== undefined) {
    reqs.push(
      profile.model.provider === 'github-copilot'
        ? { name: `budget max_cost_usd ${def.budget.max_cost_usd}`, mark: 'unverified', detail: 'Copilot cost is counted in AI credits from the tokens reported when the step ends, so this cap is not enforced while it runs' }
        : profile.model.provider === 'openai-chatgpt'
        ? { name: `budget max_cost_usd ${def.budget.max_cost_usd}`, mark: 'unverified', detail: 'ChatGPT plan steps have no per-token charge (they use the plan\'s usage limits), so this cap does not apply to them' }
        : profile.pricing
        ? { name: `budget max_cost_usd ${def.budget.max_cost_usd}`, mark: 'native', detail: `estimated from pricing ${profile.pricing.revision}` }
        : { name: `budget max_cost_usd ${def.budget.max_cost_usd}`, mark: 'unverified', detail: 'the profile declares no pricing, so cost is unavailable and this cap cannot be enforced' },
    );
  }
  return reqs;
}
