import { Command } from 'commander';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from '../compiler/compile.js';
import { loadAdminConfig } from '../config/admin.js';
import { settings } from '../config/settings.js';
import { createDb } from '../db/pool.js';
import { migrate } from '../db/migrate.js';
import { loadDefinitionText } from '../definition/load.js';
import { packageFromDirectory, type PackageSource } from '../definition/package.js';
import { workflowSchema } from '../definition/schema.js';
import { allowSlowConnects } from '../lib/connect.js';
import { staticCatalog, type ToolCatalog } from '../gateway/types.js';
import { ALL_ROLES, startServer, type ServerRole } from '../server/server.js';
import { ApiClient } from '../worker/api-client.js';
import { startWorker } from '../worker/worker.js';
import { apiClient, resolveCliConfig, saveCliConfig } from './client-config.js';
import { opencodeAuthFile, opencodeCandidates } from '../lib/opencode-auth.js';
import { printContext, printInspect } from './inspect.js';
import { publisherKey, signForUpload } from './signing-client.js';
import { signPackage } from '../security/signing.js';
import { parseTrustPolicy } from '../security/signing.js';
import type { RunPlanReport } from '../plan/run-plan.js';
import type { ResumeCheck } from '../plan/resume-check.js';
import { bold, dim, green, printDiagnostics, printPlan, red, table, yellow } from './output.js';

allowSlowConnects();

const program = new Command('azhi').description('Azhi Flow: governed, durable agent workflows').version('0.1.0', '-V');
// `--version` belongs to `resume` and `tool` when it follows them; Commander would take it for the root's anywhere in the arguments.
if (process.argv[2] === '--version') process.argv[2] = '-V';
program.option('--url <url>', 'server URL (default: $AZHI_URL, saved login, or the local server)').option('--token <token>', 'API token');

const client = () => apiClient(program.opts());

export function loadPackage(path: string): PackageSource {
  const dir = existsSync(path) && statSync(path).isDirectory() ? path : dirname(path);
  return packageFromDirectory(dir);
}

export function localCatalog(configPath?: string): ToolCatalog | undefined {
  const path = configPath ?? (existsSync('azhi.config.yaml') ? 'azhi.config.yaml' : undefined);
  if (!path) return undefined;
  return staticCatalog(loadAdminConfig(path).tools ?? []);
}

function packageUpload(pkg: PackageSource) {
  const files: Record<string, string> = {};
  for (const f of pkg.manifest.files) files[f.path] = pkg.read(f.path)!.toString('base64');
  return { workflow: pkg.manifest.workflow, files };
}

function parseInputs(pairs: string[] = [], file?: string): Record<string, unknown> {
  const inputs: Record<string, unknown> = file ? JSON.parse(readFileSync(file, 'utf8')) : {};
  for (const p of pairs) {
    const i = p.indexOf('=');
    if (i < 1) throw new Error(`--input expects key=value, got '${p}'`);
    const raw = p.slice(i + 1);
    try {
      inputs[p.slice(0, i)] = JSON.parse(raw);
    } catch {
      inputs[p.slice(0, i)] = raw;
    }
  }
  return inputs;
}

const collect = (v: string, prev: string[] = []) => [...prev, v];

async function upload(path: string) {
  const pkg = loadPackage(path);
  const api = client();
  const def = loadDefinitionText(pkg.readText(pkg.manifest.workflow)!).definition;
  // Every upload is signed with this user's publisher key, so workers can apply trust policies.
  const signature = def ? await signForUpload(api, pkg, def.id) : undefined;
  const r = await api.post<{ ok: boolean; diagnostics: any[]; version?: { id: string; workflow: string; version: number; package_hash: string } }>('/v1/packages', {
    ...packageUpload(pkg),
    signature,
  });
  printDiagnostics(r.diagnostics);
  if (!r.ok) {
    console.error(red('package rejected by the server compiler'));
    process.exit(1);
  }
  return r.version!;
}

const TEMPLATES = join(dirname(fileURLToPath(import.meta.url)), '../../examples');
const templateNames = () => (existsSync(TEMPLATES) ? readdirSync(TEMPLATES) : []);

program
  .command('init')
  .description('Create a workflow package from a template (default: the weekly quality report)')
  .argument('[dir]', 'directory to create', 'quality-report')
  .option('-t, --template <name>', `template: ${templateNames().join(' | ') || 'quality-report'}`, 'quality-report')
  .action((dir: string, opts: { template: string }) => {
    const from = join(TEMPLATES, opts.template);
    if (!existsSync(from)) throw new Error(`no template '${opts.template}' (have: ${templateNames().join(', ') || 'none'})`);
    if (existsSync(dir) && readdirSync(dir).length) throw new Error(`${dir} exists and is not empty`);
    cpSync(from, dir, { recursive: true });
    console.log(`${green('created')} ${resolve(dir)} from the ${opts.template} template`);
    console.log(`next: azhi apply ${join(dir, 'azhi.config.yaml')} && azhi plan ${dir}`);
  });

program
  .command('validate')
  .description('Validate a workflow package locally and print diagnostics')
  .argument('[path]', 'package directory or workflow.yaml', '.')
  .option('-c, --config <file>', 'admin config with the tool catalog (default: ./azhi.config.yaml)')
  .option('--json', 'print the execution plan as JSON')
  .action((path: string, opts: { config?: string; json?: boolean }) => {
    const pkg = loadPackage(path);
    const loaded = loadDefinitionText(pkg.readText(pkg.manifest.workflow)!);
    if (!loaded.definition) {
      printDiagnostics(loaded.diagnostics);
      process.exitCode = 1;
      return;
    }
    const result = compile(loaded.definition, { pkg, catalog: localCatalog(opts.config) });
    printDiagnostics(result.diagnostics);
    if (!result.ok) {
      console.log(red(`\n${loaded.definition.id}: invalid`));
      process.exitCode = 1;
      return;
    }
    if (opts.json) console.log(JSON.stringify(result.plan, null, 2));
    else console.log(`${green('valid')} ${bold(loaded.definition.id)}: ${result.plan!.nodes.length} nodes, package ${pkg.hash.slice(0, 19)}`);
  });

program
  .command('schema')
  .description('Print the workflow JSON Schema (schema_version 2.x)')
  .action(() => console.log(JSON.stringify(workflowSchema, null, 2)));

program
  .command('run')
  .description('Upload a package and run it')
  .argument('[path]', 'package directory, or workflow@version with --published', '.')
  .option('-i, --input <key=value>', 'input value (JSON or string); repeatable', collect)
  .option('--inputs <file>', 'JSON file with inputs')
  .option('--published', 'run a published version (workflow, workflow@3) instead of uploading')
  .option('--provider <provider>', 'provider for steps whose profile says `name: default` (anthropic, openai, github-copilot or openai-chatgpt); steps that name a model keep it')
  .option('--model <id>', 'model for those steps (needs --provider); without it the provider\'s server default model')
  .option('--force-model', 'also replace the model of steps whose profile names its own (needs --provider)')
  .option('--executor <id>', 'run every agent step that can on this harness, e.g. opencode (needs --provider)')
  .option('--no-preflight', 'start without first checking secrets, tools and GitHub access')
  .option('-w, --wait', 'wait for the run to finish and print the result')
  .action(async (path: string, opts: { input?: string[]; inputs?: string; published?: boolean; wait?: boolean; provider?: string; model?: string; forceModel?: boolean; executor?: string; preflight?: boolean }) => {
    if ((opts.model || opts.forceModel || opts.executor) && !opts.provider) throw new Error('--model, --force-model and --executor need --provider');
    const version = opts.published ? path : (await upload(path)).id;
    const api = client();
    const { run_id } = await api.post<{ run_id: string }>('/v1/runs', { version, inputs: parseInputs(opts.input, opts.inputs), ...(opts.preflight === false ? {} : { preflight: true }), ...(opts.provider ? { model_defaults: { provider: opts.provider, ...(opts.model ? { name: opts.model } : {}), ...(opts.forceModel ? { force: true } : {}), ...(opts.executor ? { executor: opts.executor } : {}) } } : {}) });
    console.log(`run ${bold(run_id)} queued`);
    if (!opts.wait) return;
    let cursor = 0;
    for (;;) {
      const events = await api.get<Array<{ seq: number; kind: string; node_id: string | null; data: any; at: string }>>(`/v1/runs/${run_id}/events?after=${cursor}`);
      for (const e of events) {
        cursor = e.seq;
        if (e.kind.startsWith('node.') && e.kind !== 'node.running') {
          const mark = e.kind === 'node.succeeded' ? green('✓') : e.kind === 'node.failed' ? red('✗') : dim('·');
          console.log(`  ${mark} ${e.node_id} ${dim(e.kind.slice(5))}${e.data?.error ? ` ${red(e.data.error.message)}` : ''}`);
        }
        if (e.kind === 'run.waiting') console.log(`  ${yellow('…')} waiting: ${JSON.stringify(e.data?.flags?.waiting_reason ?? {})}`);
      }
      const d = await api.get<any>(`/v1/runs/${run_id}`);
      if (['succeeded', 'delivery_failed', 'failed', 'cancelled', 'expired'].includes(d.run.state)) {
        printInspect(d);
        process.exitCode = d.run.state === 'succeeded' ? 0 : 1;
        return;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  });

program
  .command('gateway-mcp', { hidden: true })
  .description('Serve the tool gateway over stdio MCP for a harness (configured by the adapter)')
  .action(async () => {
    const { runGatewayBridge } = await import('../agents/gateway-mcp.js');
    await runGatewayBridge();
  });

program
  .command('test-node')
  .description('Run one node on fixture inputs with writes mocked (a test run, excluded from analytics)')
  .argument('<node>', 'node ID')
  .argument('[path]', 'package directory', '.')
  .option('-f, --fixture <file>', 'JSON: { "inputs": {...}, "nodes": { "<upstream id>": <output> } }')
  .action(async (node: string, path: string, opts: { fixture?: string }) => {
    const fixture = opts.fixture ? (JSON.parse(readFileSync(opts.fixture, 'utf8')) as { inputs?: Record<string, unknown>; nodes?: Record<string, unknown> }) : {};
    const version = (await upload(path)).id;
    const api = client();
    const { run_id } = await api.post<{ run_id: string }>('/v1/runs', { version, inputs: fixture.inputs ?? {}, test: true, node, fixtures: fixture.nodes ?? {} });
    for (;;) {
      const d = await api.get<any>(`/v1/runs/${run_id}`);
      if (['succeeded', 'delivery_failed', 'failed', 'cancelled', 'expired'].includes(d.run.state)) {
        const a = d.attempts.filter((x: any) => x.node_id === node).at(-1);
        console.log(`${bold(node)} ${a?.state === 'succeeded' ? green('succeeded') : red(a?.state ?? d.run.state)} ${dim(`test run ${run_id}`)}`);
        if (a?.error) console.log(red(`[${a.error.class}] ${a.error.message}`));
        else if (d.run.error) console.log(red(`[${d.run.error.class}] ${d.run.error.message}`));
        if (a?.output !== undefined && a?.output !== null) console.log(JSON.stringify(a.output, null, 2));
        if (d.usage?.turns) console.log(dim(`${d.usage.turns} model turns; azhi inspect ${run_id} --context ${node}`));
        process.exitCode = a?.state === 'succeeded' ? 0 : 1;
        return;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  });

program
  .command('plan')
  .description('Show the run plan: capability marks, policy coverage, taint paths, missing grants and blockers')
  .argument('[path]', 'package directory, or workflow@version with --published', '.')
  .option('--published', 'plan a published version instead of uploading')
  .option('--provider <provider>', 'show the plan for a run that chooses this provider for `name: default` steps')
  .option('--model <id>', 'and this model (needs --provider)')
  .option('--json', 'print raw JSON')
  .action(async (path: string, opts: { published?: boolean; json?: boolean; provider?: string; model?: string }) => {
    if (opts.model && !opts.provider) throw new Error('--model needs --provider');
    const version = opts.published ? path : (await upload(path)).id;
    const qs = opts.provider ? `?provider=${encodeURIComponent(opts.provider)}${opts.model ? `&model=${encodeURIComponent(opts.model)}` : ''}` : '';
    const plan = await client().get<RunPlanReport>(`/v1/versions/${encodeURIComponent(version)}/plan${qs}`);
    if (opts.json) console.log(JSON.stringify(plan, null, 2));
    else printPlan(plan);
    process.exitCode = plan.ok ? 0 : 1;
  });

program
  .command('inspect')
  .description('Show a run: state, flags, nodes, attempts and the action ledger')
  .argument('<run-id>')
  .option('--json', 'print raw JSON')
  .option('--context <node>', 'show the context manifest of an agent node')
  .action(async (runId: string, opts: { json?: boolean; context?: string }) => {
    const d = await client().get<any>(`/v1/runs/${runId}`);
    if (opts.json) console.log(JSON.stringify(d, null, 2));
    else if (opts.context) printContext(d, opts.context);
    else printInspect(d);
  });

program
  .command('open')
  .description('Print a link to mission control (or one run) that signs this browser tab in')
  .argument('[run-id]')
  .action((runId: string | undefined) => {
    const cfg = resolveCliConfig(program.opts());
    // The token rides in the URL fragment, which browsers never send to the server or in Referer.
    console.log(`${cfg.url.replace(/\/$/, '')}/ui${runId ? `/runs/${encodeURIComponent(runId)}` : ''}#token=${encodeURIComponent(cfg.token)}`);
  });

program
  .command('runs')
  .description('List recent runs')
  .option('-n, --limit <n>', 'how many', '20')
  .action(async (opts: { limit: string }) => {
    const rows = await client().get<any[]>(`/v1/runs?limit=${opts.limit}`);
    table([['RUN', 'WORKFLOW', 'STATE', 'TRIGGER', 'CREATED'], ...rows.map((r) => [r.id, `${r.workflow}@${r.version}`, r.state, r.trigger, new Date(r.created_at).toISOString()])]);
  });

program
  .command('resume')
  .description('Continue a failed, cancelled or expired run as a new run: steps that succeeded are not repeated')
  .argument('<run-id>')
  .option('--from <node>', 'also rerun this step and everything after it')
  .option('--version <n|latest>', 'continue on this version of the workflow (after fixing a step); refused if it differs too much from the run')
  .option('--check', 'show what would be kept and rerun, without starting a run')
  .action(async (runId: string, opts: { from?: string; version?: string; check?: boolean }) => {
    const body = { ...(opts.from ? { from_node: opts.from } : {}), ...(opts.version ? { version: opts.version } : {}) };
    if (opts.check) {
      const c = await client().post<ResumeCheckReply>(`/v1/runs/${runId}/resume`, { ...body, dry_run: true });
      console.log(`${c.version.workflow}@${c.version.from_version} -> @${c.version.version}`);
      table([['STEP', 'CHANGE', 'WAS', 'THEN'], ...c.steps.map((s) => [s.id, s.change, s.was, s.action + (s.reason ? ` (${s.reason})` : '')])]);
      for (const w of c.warnings) console.log(`warning: ${w}`);
      console.log(c.possible ? `can resume: ${c.carried.length} step(s) kept, ${c.rerun.length} to run${c.deviation === null ? '' : `, deviation ${Math.round(c.deviation * 100)}%`}` : `cannot resume: ${c.reason}`);
      if (!c.possible) process.exitCode = 1;
      return;
    }
    const r = await client().post<{ run_id: string; carried: string[]; rerun: string[]; version: { workflow: string; version: number; from_version: number }; warnings?: string[] }>(`/v1/runs/${runId}/resume`, body);
    console.log(`run ${bold(r.run_id)} queued on ${r.version.workflow}@${r.version.version}: ${r.carried.length} step(s) carried over from ${runId}, ${r.rerun.length} to run`);
    for (const w of r.warnings ?? []) console.log(`warning: ${w}`);
  });

program
  .command('cancel')
  .description('Cancel a run')
  .argument('<run-id>')
  .action(async (runId: string) => {
    await client().post(`/v1/runs/${runId}/cancel`);
    console.log(`cancel requested for ${runId}`);
  });

program
  .command('approve')
  .description('Decide an approval node of a waiting run')
  .argument('<run-id>')
  .argument('<node>', 'approval node ID')
  .option('--reject', 'reject instead of approve; nodes downstream are skipped')
  .option('--data <json>', 'decision data matching the node decision_schema')
  .action(async (runId: string, node: string, opts: { reject?: boolean; data?: string }) => {
    const decision = opts.reject ? 'rejected' : 'approved';
    await client().post(`/v1/runs/${runId}/approvals`, { node, decision, data: opts.data ? JSON.parse(opts.data) : {} });
    console.log(`${decision === 'approved' ? green('approved') : yellow('rejected')} ${node} on ${runId}`);
  });

program
  .command('publish')
  .description('Upload a package and publish it as the version schedules run')
  .argument('[path]', 'package directory', '.')
  .action(async (path: string) => {
    const v = await upload(path);
    const p = await client().post<{ workflow: string; version: number }>(`/v1/versions/${v.id}/publish`, {});
    console.log(`${green('published')} ${p.workflow}@${p.version} (${v.package_hash.slice(0, 19)})`);
  });

program
  .command('delete')
  .description('Delete a workflow revision (slug@3) or a whole workflow (slug); needs an admin token')
  .argument('<ref>', 'slug@version to delete one revision, or slug to delete the workflow and every revision')
  .option('--purge-runs', 'also delete the runs on it (without this, a workflow with runs is refused)')
  .action(async (ref: string, opts: { purgeRuns?: boolean }) => {
    const api = client();
    const qs = opts.purgeRuns ? '?purge_runs=true' : '';
    const [slug, ver] = ref.split('@');
    if (ver) {
      const v = await api.get<{ id: string }>(`/v1/versions/${encodeURIComponent(ref)}`);
      const r = await api.del<{ runs_deleted: number; workflow_deleted: boolean }>(`/v1/versions/${v.id}${qs}`);
      console.log(`${green('deleted')} ${ref}${r.runs_deleted ? ` and ${r.runs_deleted} run(s)` : ''}${r.workflow_deleted ? ' (that was the last revision, so the workflow is gone)' : ''}`);
    } else {
      const r = await api.del<{ versions_deleted: number; runs_deleted: number }>(`/v1/workflows/${encodeURIComponent(slug!)}${qs}`);
      console.log(`${green('deleted')} ${slug}: ${r.versions_deleted} revision(s)${r.runs_deleted ? `, ${r.runs_deleted} run(s)` : ''}`);
    }
  });

program
  .command('apply')
  .description('Apply an admin config: register tools and schedules, check secrets')
  .argument('<file>', 'azhi.config.yaml')
  .action(async (file: string) => {
    const cfg = loadAdminConfig(file);
    const api = client();
    for (const t of cfg.tools ?? []) {
      const r = await api.post<{ revision: number; changed: boolean }>('/v1/tools', t);
      console.log(`tool ${t.id}@${t.version}: ${r.changed ? `registered revision ${r.revision}` : `unchanged (revision ${r.revision})`}`);
    }
    for (const s of cfg.schedules ?? []) {
      await api.post('/v1/schedules', { workflow: s.workflow, cron: s.cron, timezone: s.timezone, inputs: s.inputs ?? {}, enabled: s.enabled ?? true });
      console.log(`schedule for ${s.workflow}: ${s.cron} ${s.timezone}`);
    }
    if (cfg.secrets?.length) {
      const set = new Set((await api.get<Array<{ name: string }>>('/v1/secrets')).map((s) => s.name));
      for (const name of cfg.secrets) console.log(`secret ${name}: ${set.has(name) ? green('set') : yellow('missing (azhi secret set ' + name + ')')}`);
    }
  });

const example = program.command('example').description('Set up the example workflows that ship with the server');

type ResumeCheckReply = ResumeCheck & { version: { workflow: string; version: number; from_version: number } };

interface ExampleNeeds {
  id: string;
  name: string;
  needs_repos: boolean;
  requirements: {
    settings: Array<{ name: string; title: string; description?: string; placeholder?: string; required: boolean; needed_for?: string; value: string | null; default: string | null; ready: boolean }>;
    secrets: Array<{ name: string; set: boolean }>;
    repos: { needed: boolean; ready: boolean };
    ready: boolean;
  };
}

/** What an example needs before it can be installed, as a checklist; `given` are the --set values of this command. */
function printNeeds(e: ExampleNeeds, given: Record<string, string> = {}, haveRepos = false): string[] {
  const r = e.requirements;
  const lacking: string[] = [];
  console.log(bold(`Before you install ${e.id}, have ready:`));
  for (const s of r.settings) {
    const have = given[s.name] ?? s.value ?? s.default;
    const state = have ? green(`${given[s.name] ? 'given' : s.value ? 'set' : 'default'}: ${have}`) : s.required ? red('needed') : dim('optional');
    console.log(`  ${s.required ? 'required' : 'optional'}  ${bold(s.name)} (${s.title}) ${state}${!s.required && s.needed_for ? dim(` - only for ${s.needed_for}`) : ''}`);
    if (!have && s.description) console.log(dim(`            ${s.description}`));
    if (s.required && !have) lacking.push(`--set ${s.name}=${s.placeholder ?? '...'}`);
  }
  if (r.repos.needed) {
    const ok = r.repos.ready || haveRepos;
    console.log(`  required  ${bold('repositories')} its GitHub tools may use ${ok ? green('given') : red('needed')}`);
    if (!ok) lacking.push('--repo OWNER/NAME');
  }
  for (const s of r.secrets) console.log(`  secret    ${bold(s.name)} ${s.set ? green('set') : yellow(`not set yet (azhi secret set ${s.name}); needed to run, not to install`)}`);
  return lacking;
}

example
  .command('needs')
  .description('Show what an example needs before it can be installed: settings (required or optional), repositories and secrets')
  .argument('<id>', 'example id, for example ai-sdlc-v2')
  .action(async (id: string) => {
    const e = (await client().get<ExampleNeeds[]>('/v1/examples')).find((x) => x.id === id);
    if (!e) throw new Error(`no example named '${id}'`);
    const lacking = printNeeds(e);
    if (lacking.length) console.log(`\ninstall with: ${bold(`azhi example install ${id} ${lacking.join(' ')}`)}`);
    process.exitCode = lacking.length ? 1 : 0;
  });
example
  .command('list')
  .description('List the examples, the tools they register and the secrets they need')
  .action(async () => {
    const rows = await client().get<Array<{ id: string; name: string; needs_repos: boolean; secrets: Array<{ name: string; set: boolean }>; settings?: Array<{ name: string }> }>>('/v1/examples');
    table([['EXAMPLE', 'NAME', 'NEEDS', 'SECRETS'], ...rows.map((e) => [e.id, e.name, [e.needs_repos ? '--repo' : '', ...(e.settings ?? []).map((x) => `--set ${x.name}=`)].filter(Boolean).join(' '), e.secrets.map((x) => `${x.name}${x.set ? '' : ' (missing)'}`).join(', ')])]);
  });
example
  .command('install')
  .description('Register the example\'s tools, save it as a signed draft and list the secrets it needs')
  .argument('<id>', 'example id, for example pr-review')
  .option('--repo <owner/name>', 'repository its GitHub tools may use; repeatable', collect)
  .option('--api-url <url>', 'GitHub Enterprise API, for example https://ghe.example.com/api/v3 (default https://api.github.com)')
  .option('--git-url <url>', 'git host the checkouts clone from (default: the one that goes with --api-url, else https://github.com)')
  .option('--set <name=value>', 'an example setting, for example jira_url=https://acme.atlassian.net; repeatable', collect)
  .action(async (id: string, opts: { repo?: string[]; apiUrl?: string; gitUrl?: string; set?: string[] }) => {
    const api = client();
    const settings: Record<string, string> = {};
    for (const kv of opts.set ?? []) {
      const at = kv.indexOf('=');
      if (at < 1) throw new Error(`--set takes name=value, got '${kv}'`);
      settings[kv.slice(0, at).trim()] = kv.slice(at + 1).trim();
    }
    // Say what is needed first, and stop before anything is registered when a required value is missing.
    const needs = (await api.get<ExampleNeeds[]>('/v1/examples')).find((x) => x.id === id);
    if (!needs) throw new Error(`no example named '${id}'`);
    const lacking = printNeeds(needs, settings, Boolean(opts.repo?.length));
    if (lacking.length) {
      console.error(red(`\nnot installed: ${lacking.length === 1 ? 'a required value is' : 'required values are'} missing`));
      console.error(`run again with: ${bold(`azhi example install ${id} ${[...(opts.repo ?? []).map((r) => `--repo ${r}`), ...(opts.set ?? []).map((s) => `--set ${s}`), ...lacking].join(' ')}`)}`);
      process.exitCode = 1;
      return;
    }
    console.log('');
    const r = await api.post<{ ok: boolean; diagnostics: any[]; version?: { id: string; workflow: string; version: number }; tools: Array<{ ref: string; revision: number; changed: boolean }>; secrets?: Array<{ name: string; set: boolean }>; settings?: Array<{ name: string; value: string | null }> }>(
      `/v1/examples/${encodeURIComponent(id)}/install`,
      { ...(opts.repo?.length ? { repos: opts.repo } : {}), ...(opts.apiUrl ? { api_url: opts.apiUrl } : {}), ...(opts.gitUrl ? { git_url: opts.gitUrl } : {}), ...(opts.set?.length ? { settings } : {}) },
    );
    for (const t of r.tools) console.log(`  ${t.changed ? green('+') : dim('=')} tool ${t.ref} (revision ${t.revision})`);
    if (!r.ok || !r.version) {
      printDiagnostics(r.diagnostics);
      process.exitCode = 1;
      return;
    }
    // Workers run signed packages only: sign the draft with this machine's publisher key.
    const source = await api.get<{ package_hash: string }>(`/v1/versions/${r.version.id}/source`);
    const key = await publisherKey(api);
    await api.post(`/v1/versions/${r.version.id}/signature`, { signature: signPackage(key.private_key, key.certificate, source.package_hash, r.version.workflow) });
    console.log(`${green('installed')} ${r.version.workflow} v${r.version.version} (signed draft ${r.version.id})`);
    for (const x of r.settings ?? []) console.log(`  setting ${x.name}: ${x.value ? green(x.value) : yellow(`not set (--set ${x.name}=...)`)}`);
    for (const x of r.secrets ?? []) console.log(`  secret ${x.name}: ${x.set ? green('set') : yellow(`missing (azhi secret set ${x.name})`)}`);
    console.log(`run it: ${bold(`azhi run ${r.version.id} --published -i ...`)}`);
  });

const github = program.command('github').description('GitHub access for the GitHub tools and repository checkouts');
github
  .command('login')
  .description('Use the GitHub CLI login (gh auth login, on the machine the server runs on) for the GitHub secrets, instead of storing a token')
  .option('--secret <name...>', 'secrets that should use it', ['github-read-token', 'github-write-token'])
  .option('--hostname <host>', 'GitHub host (an Enterprise server), default github.com', 'github.com')
  .action(async (opts: { secret: string[]; hostname: string }) => {
    const r = await client().post<{ host: string; login: string | null; scopes: string[]; secrets: string[]; warning?: string }>('/v1/github/cli-login', { secrets: opts.secret, host: opts.hostname });
    console.log(`${green('using the GitHub CLI login')} of ${bold(r.login ?? 'unknown')} on ${r.host} for: ${r.secrets.join(', ')}`);
    console.log(dim(`scopes: ${r.scopes.join(', ') || 'none listed'}. No token is stored: it is asked of gh each time a step needs it.`));
    console.log(dim('It acts as you, so the repository list of each tool decides which repositories a workflow may use.'));
    if (r.warning) console.log(yellow(r.warning));
  });

const chatgpt = program.command('chatgpt').description('OpenAI models on your ChatGPT plan, for OpenCode steps');
chatgpt
  .command('login')
  .description('Sign in with your ChatGPT plan and store the sign-in as a workspace secret (never shown)')
  .option('--secret <name>', 'secret to store it in', 'openai-chatgpt-auth')
  .action(async (opts: { secret: string }) => {
    const api = client();
    const l = await api.post<{ id: string; user_code: string; verification_uri: string; interval: number; expires_in: number }>('/v1/chatgpt/login', { secret: opts.secret });
    console.log(`Open ${bold(l.verification_uri)} and enter the code ${bold(l.user_code)}`);
    console.log(dim(`waiting for OpenAI (the code expires in ${Math.round(l.expires_in / 60)} minutes)...`));
    let interval = l.interval;
    for (;;) {
      await new Promise((r) => setTimeout(r, interval * 1000));
      const r = await api.post<{ status: string; interval?: number; version?: number; message?: string; account?: string }>(`/v1/chatgpt/login/${l.id}`, {});
      if (r.status === 'done') {
        console.log(`${green('signed in')} with your ChatGPT plan; saved as secret ${opts.secret} (version ${r.version})`);
        if (r.account === 'missing') console.log(yellow('OpenAI did not name a ChatGPT account in the sign-in; if steps are refused, sign in again.'));
        console.log(dim('Azhi renews this sign-in itself. Do not paste it into your own OpenCode or Codex: each renewal cancels the other\'s.'));
        return;
      }
      if (r.status !== 'pending') {
        console.error(red(`not signed in: ${r.message ?? r.status}`));
        process.exitCode = 1;
        return;
      }
      interval = r.interval ?? interval;
    }
  });
chatgpt
  .command('check')
  .description('Renew the saved ChatGPT sign-in once and say whether it works')
  .option('--secret <name>', 'secret holding it', 'openai-chatgpt-auth')
  .action(async (opts: { secret: string }) => {
    const r = await client().post<{ ok: boolean; message: string }>('/v1/chatgpt/check', { secret: opts.secret });
    console.log(r.ok ? green(r.message) : red(r.message));
    if (!r.ok) process.exitCode = 1;
  });

const copilot = program.command('copilot').description('GitHub Copilot models for OpenCode steps');
copilot
  .command('login')
  .description('Sign in to GitHub Copilot and store the sign-in as a workspace secret (never shown)')
  .option('--secret <name>', 'secret to store it in', 'github-copilot-token')
  .option('--enterprise-url <host>', 'your company\'s GitHub Enterprise address, for example octo.ghe.com (default github.com)')
  .action(async (opts: { secret: string; enterpriseUrl?: string }) => {
    const api = client();
    const l = await api.post<{ id: string; user_code: string; verification_uri: string; interval: number; expires_in: number }>('/v1/copilot/login', { secret: opts.secret, ...(opts.enterpriseUrl ? { enterprise_url: opts.enterpriseUrl } : {}) });
    console.log(`Open ${bold(l.verification_uri)} and enter the code ${bold(l.user_code)}`);
    console.log(dim(`waiting for GitHub (the code expires in ${Math.round(l.expires_in / 60)} minutes)...`));
    let interval = l.interval;
    for (;;) {
      await new Promise((r) => setTimeout(r, interval * 1000));
      const r = await api.post<{ status: string; interval?: number; version?: number; message?: string }>(`/v1/copilot/login/${l.id}`, {});
      if (r.status === 'done') {
        console.log(`${green('signed in')} to GitHub Copilot; saved as secret ${opts.secret} (version ${r.version})`);
        return;
      }
      if (r.status !== 'pending') {
        console.error(red(`not signed in: ${r.message ?? r.status}`));
        process.exitCode = 1;
        return;
      }
      interval = r.interval ?? interval;
    }
  });

/** OpenCode's github-copilot sign-ins, noting on stderr why there are none. */
function fileCandidates(file: string) {
  const r = opencodeCandidates(file);
  if (r.problem) console.error(dim(r.problem));
  return r.candidates;
}

copilot
  .command('sync')
  .description('Keep the Copilot sign-in in step with OpenCode: re-imports from its auth.json whenever the sign-in there changes (once, or with --watch for as long as it runs)')
  .option('--file <path>', 'OpenCode auth.json (default: ~/.local/share/opencode/auth.json)')
  .option('--secret <name>', 'secret to store it in', 'github-copilot-token')
  .option('--watch', 'keep running and import again each time OpenCode signs in')
  .option('--interval <seconds>', 'how often to look at the file with --watch', '5')
  .action(async (opts: { file?: string; secret: string; watch?: boolean; interval: string }) => {
    const file = opts.file ?? opencodeAuthFile();
    // Only a fingerprint of the sign-in is kept in memory, to tell when OpenCode has written a new one.
    let last = '';
    const syncOnce = async (): Promise<boolean> => {
      const candidates = fileCandidates(file);
      if (!candidates.length) return false;
      const fingerprint = createHash('sha256').update(candidates.map((c) => c.auth).join('\n')).digest('hex');
      if (fingerprint === last) return true;
      const r = await client().post<{ version?: number; from: string | null; tried: Array<{ name: string; ok: boolean; message: string }> }>('/v1/copilot/import', { secret: opts.secret, candidates });
      if (!r.from) {
        for (const t of r.tried) console.error(`  ${red('failed')} ${t.name}: ${t.message}`);
        console.error(red('OpenCode\'s sign-in is not accepted by GitHub Copilot, so the saved one is unchanged. Sign in again with: opencode auth login'));
        return false;
      }
      last = fingerprint;
      console.log(`${green('synced')} ${r.from}; saved as secret ${opts.secret} (version ${r.version})`);
      return true;
    };
    const ok = await syncOnce().catch((e) => (console.error(red((e as Error).message)), false));
    if (!opts.watch) {
      if (!ok) process.exitCode = 1;
      return;
    }
    const every = Math.max(1, Number(opts.interval) || 5) * 1000;
    console.log(dim(`watching ${file} every ${every / 1000}s; Ctrl+C to stop`));
    // A failed round (server down, token rejected) is reported and tried again at the next change or tick.
    setInterval(() => void syncOnce().catch((e) => console.error(red((e as Error).message))), every);
    await new Promise(() => {});
  });

copilot
  .command('import')
  .description('Reuse a GitHub Copilot sign-in this machine already has (OpenCode\'s auth.json, GITHUB_TOKEN, the gh tool): tries each and keeps the one Copilot accepts; nothing is printed')
  .option('--file <path>', 'OpenCode auth.json (default: ~/.local/share/opencode/auth.json)')
  .option('--secret <name>', 'secret to store it in', 'github-copilot-token')
  .option('--enterprise-url <host>', 'GitHub Enterprise address, when the sign-in does not name it')
  .action(async (opts: { file?: string; secret: string; enterpriseUrl?: string }) => {
    const file = opts.file ?? opencodeAuthFile();
    const candidates = fileCandidates(file);
    for (const v of ['GITHUB_TOKEN', 'GH_TOKEN', 'COPILOT_GITHUB_TOKEN']) if (process.env[v]?.trim()) candidates.push({ name: `environment variable ${v}`, auth: process.env[v]!.trim() });
    try {
      const t = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }).trim();
      if (t) candidates.push({ name: 'the gh tool (gh auth token)', auth: t });
    } catch {
      // gh not installed or not signed in
    }
    if (!candidates.length) {
      console.error(red('No sign-in found: no github-copilot entry in the OpenCode file, no GITHUB_TOKEN, and gh is not signed in. Use: azhi copilot login'));
      process.exitCode = 1;
      return;
    }
    const r = await client().post<{ secret: string; version?: number; from: string | null; enterprise?: string; tried: Array<{ name: string; ok: boolean; message: string }>; check?: { message: string } }>('/v1/copilot/import', {
      secret: opts.secret,
      candidates,
      ...(opts.enterpriseUrl ? { enterprise_url: opts.enterpriseUrl } : {}),
    });
    for (const t of r.tried) console.log(`  ${t.ok ? green('works ') : red('failed')} ${t.name}${t.ok ? '' : `: ${t.message}`}`);
    if (!r.from) {
      console.error(red('None of them is accepted by GitHub Copilot, so nothing was saved. Send the lines above, or sign in with: azhi copilot login'));
      process.exitCode = 1;
      return;
    }
    console.log(`${green('imported')} ${r.from}${r.enterprise ? ` for ${r.enterprise}` : ''}; saved as secret ${r.secret} (version ${r.version})`);
    console.log(green(r.check!.message));
  });

copilot
  .command('inspect')
  .description('Show the shape of the GitHub Copilot sign-in in OpenCode\'s auth.json (field names, lengths, token kind); never the tokens')
  .option('--file <path>', 'OpenCode auth.json (default: ~/.local/share/opencode/auth.json)')
  .action((opts: { file?: string }) => {
    const file = opts.file ?? join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'opencode', 'auth.json');
    if (!existsSync(file)) {
      console.error(red(`${file} not found`));
      process.exitCode = 1;
      return;
    }
    const kind = (v: unknown) => {
      if (typeof v !== 'string') return typeof v;
      const m = /^(gh[a-z]_|tid=|github_pat_)/.exec(v);
      return `${m ? m[1] : 'unrecognised prefix'}... (${v.length} characters)`;
    };
    const j = JSON.parse(readFileSync(file, 'utf8'));
    for (const k of Object.keys(j)) {
      const e = j[k];
      if (!e || typeof e !== 'object') continue;
      console.log(bold(k));
      for (const f of Object.keys(e)) {
        const v = e[f];
        const shown = f === 'refresh' || f === 'access' || f === 'key' ? (f === 'access' && v === e.refresh ? 'same as refresh' : kind(v)) : f === 'expires' && typeof v === 'number' ? (v ? `${v} (${new Date(v).toISOString()})` : '0 (no expiry)') : f === 'enterpriseUrl' || f === 'type' ? String(v) : typeof v;
        console.log(`  ${f}: ${shown}`);
      }
    }
  });

copilot
  .command('check')
  .description('Ask GitHub whether the saved Copilot sign-in works')
  .option('--secret <name>', 'secret holding it', 'github-copilot-token')
  .action(async (opts: { secret: string }) => {
    const r = await client().post<{ ok: boolean; message: string; steps?: Array<{ name: string; status: number | string; detail: string }> }>('/v1/copilot/check', { secret: opts.secret });
    for (const st of r.steps ?? []) console.log(`  ${dim(String(st.status).padEnd(5))} ${st.name}: ${st.detail}`);
    console.log(r.ok ? green(r.message) : red(r.message));
    if (!r.ok) process.exitCode = 1;
  });

copilot
  .command('quota')
  .description('Show your own Copilot allowance (AI credits used and left), as VS Code shows it')
  .option('--secret <name>', 'secret holding the sign-in', 'github-copilot-token')
  .option('--shape', 'also print the field names GitHub sends (no token, no text values)')
  .action(async (opts: { secret: string; shape?: boolean }) => {
    const r = await client().get<{ ok: boolean; message: string; plan?: string; reset_date?: string; quotas: Array<{ name: string; entitlement: number | null; remaining: number | null; used: number | null; percent_remaining: number | null; unlimited: boolean; overage_permitted: boolean | null; overage_count: number | null }>; shape?: unknown }>(`/v1/copilot/quota?secret=${encodeURIComponent(opts.secret)}`);
    if (!r.ok) {
      console.error(red(r.message));
      process.exitCode = 1;
      return;
    }
    if (r.plan) console.log(`plan ${r.plan}${r.reset_date ? `, resets ${r.reset_date}` : ''}`);
    for (const q of r.quotas) {
      if (q.unlimited) console.log(`  ${q.name.padEnd(22)} unlimited`);
      else console.log(`  ${q.name.padEnd(22)} ${q.used ?? '?'} used of ${q.entitlement ?? '?'}, ${q.remaining ?? '?'} left${q.percent_remaining !== null ? ` (${Math.round(q.percent_remaining)}%)` : ''}${q.overage_count ? `, ${q.overage_count} over` : ''}${q.overage_permitted === false ? ', no overage allowed' : ''}`);
    }
    if (!r.quotas.length) console.log(dim(r.message));
    if (opts.shape) console.log(JSON.stringify(r.shape, null, 2));
  });

example
  .command('repos')
  .description('Show, add or remove the repositories an installed example\'s GitHub tools may use')
  .argument('<id>', 'example id, for example pr-review')
  .option('--add <owner/name>', 'repository to allow; repeatable', collect)
  .option('--remove <owner/name>', 'repository to stop allowing; repeatable', collect)
  .action(async (id: string, opts: { add?: string[]; remove?: string[] }) => {
    const api = client();
    if (!opts.add?.length && !opts.remove?.length) {
      const e = (await api.get<Array<{ id: string; repos: string[] }>>('/v1/examples')).find((x) => x.id === id);
      if (!e) throw new Error(`no example named '${id}'`);
      console.log(e.repos.length ? e.repos.join('\n') : dim('not installed yet'));
      return;
    }
    const r = await api.post<{ tools: Array<{ ref: string; revision: number }>; repos: string[] }>(`/v1/examples/${encodeURIComponent(id)}/repos`, { add: opts.add ?? [], remove: opts.remove ?? [] });
    for (const t of r.tools) console.log(`  tool ${t.ref} (revision ${t.revision})`);
    console.log(`${green('allowed')} ${r.repos.join(', ')}`);
  });

const tool = program.command('tool').description('Registered tools');
tool
  .command('repos')
  .description('Add or remove repositories a GitHub tool may use (a new revision of the tool)')
  .argument('<tool>', 'tool@version, for example github.get-pull-request@1')
  .option('--add <owner/name>', 'repository to allow; repeatable', collect)
  .option('--remove <owner/name>', 'repository to stop allowing; repeatable', collect)
  .action(async (ref: string, opts: { add?: string[]; remove?: string[] }) => {
    const r = await client().post<{ revision: number; repos: string[] }>(`/v1/tools/${encodeURIComponent(ref)}/repos`, { add: opts.add ?? [], remove: opts.remove ?? [] });
    console.log(`${green('allowed')} ${r.repos.join(', ')} ${dim(`(${ref} revision ${r.revision})`)}`);
  });

const mcp = program.command('mcp').description('MCP servers: `server` for the library (harness agents), the rest for gateway connections (admin)');
/** Best effort: the URL is always printed too, so a headless machine can open it elsewhere. */
function openBrowser(url: string) {
  const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { const child = spawn(cmd!, args as string[], { stdio: 'ignore', detached: true }); child.on('error', () => {}); child.unref(); } catch { /* printed above */ }
}
interface McpStatus { id: string; name: string; status: string; last_error?: string }
mcp
  .command('add')
  .description('Add a remote MCP endpoint. With --auth oauth only the URL is needed: Azhi finds the OAuth endpoints, registers itself and opens sign-in')
  .requiredOption('--name <name>', 'connection name')
  .requiredOption('--url <url>', 'Streamable HTTP MCP URL')
  .option('--auth <none|oauth>', 'authentication mode', 'none')
  .option('--no-wait', 'with --auth oauth, print the sign-in URL and return instead of waiting for sign-in')
  .option('--authorization-url <url>', 'advanced, bring your own OAuth client: authorization endpoint')
  .option('--token-url <url>', 'advanced, bring your own OAuth client: token endpoint')
  .option('--client-id <id>', 'advanced, bring your own OAuth client: client ID')
  .option('--client-secret <secret>', 'advanced, bring your own OAuth client: client secret')
  .option('--scopes <scopes>', 'advanced, bring your own OAuth client: scopes')
  .action(async (opts) => {
    const given = { authorization_url: opts.authorizationUrl, token_url: opts.tokenUrl, client_id: opts.clientId, client_secret: opts.clientSecret, scopes: opts.scopes };
    const oauth = opts.auth === 'oauth' ? Object.fromEntries(Object.entries(given).filter(([, v]) => v !== undefined)) : undefined;
    const api = client();
    const r = await api.post<McpStatus & { authorization_url?: string }>('/v1/mcp/connections', { name: opts.name, url: opts.url, auth_kind: opts.auth, ...(oauth ? { oauth } : {}) });
    console.log(`${green('added')} ${opts.name} (${r.id}), ${r.status}`);
    if (!r.authorization_url) return;
    console.log(`sign in at:
${r.authorization_url}`);
    openBrowser(r.authorization_url);
    if (opts.wait === false) return console.log(dim(`when you have approved it, run: azhi mcp discover ${r.id}`));
    console.log(dim('waiting for you to approve it in the browser (up to 5 minutes)...'));
    const deadline = Date.now() + 5 * 60_000;
    let now: McpStatus = r;
    while (now.status === 'authorizing' && Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 2000));
      now = await api.get<McpStatus>(`/v1/mcp/connections/${encodeURIComponent(r.id)}`);
    }
    if (now.status !== 'ready') {
      console.log(`${red('not connected')}: ${now.last_error ?? 'timed out waiting for sign-in'}`);
      console.log(dim(`try again with: azhi mcp login ${r.id}`));
      process.exitCode = 1;
      return;
    }
    const tools = await api.get<unknown[]>(`/v1/mcp/connections/${encodeURIComponent(r.id)}/tools`).catch(() => undefined);
    console.log(`${green('connected')}${tools ? `, ${tools.length} tool${tools.length === 1 ? '' : 's'} available` : ''}`);
    console.log(dim(`list them with: azhi mcp discover ${r.id}`));
  });
mcp.command('list').action(async () => {
  const rows = await client().get<Array<{ id: string; name: string; url: string; auth_kind: string; status: string }>>('/v1/mcp/connections');
  table([['ID', 'Name', 'Auth', 'Status', 'URL'], ...rows.map((r) => [r.id, r.name, r.auth_kind, r.status, r.url])]);
});
mcp.command('login').argument('<connection>').description('Print the browser URL that signs a shared OAuth MCP connection in again').action(async (id: string) => {
  const r = await client().post<{ authorization_url: string }>(`/v1/mcp/connections/${encodeURIComponent(id)}/oauth/start`, {});
  console.log(r.authorization_url);
});
mcp.command('discover').argument('<connection>').description('List the tools a ready remote MCP connection exposes').action(async (id: string) => {
  const rows = await client().get<Array<{ name: string; description: string }>>(`/v1/mcp/connections/${encodeURIComponent(id)}/tools`);
  table([['Tool', 'Description'], ...rows.map((r) => [r.name, r.description])]);
});
mcp
  .command('register-tool')
  .argument('<connection>')
  .argument('<remote-tool>')
  .option('--id <id>', 'Azhi tool id (default: the remote tool name)')
  .option('--version <number>', 'tool version', '1')
  .option('--description <text>', 'tool description (default: the server description)')
  .option('--effect <effect>', 'read, write-idempotent, write-dedupable, or write-unsafe', 'read')
  .option('--input-schema <json>', 'JSON Schema for tool arguments (default: the server schema)')
  .option('--output-schema <json>', 'JSON Schema for tool output', '{"type":"object"}')
  .action(async (connection: string, remoteTool: string, opts) => {
    const api = client();
    const base = `/v1/mcp/connections/${encodeURIComponent(connection)}`;
    let description: string | undefined = opts.description;
    if (!description) {
      const found = (await api.get<Array<{ name: string; description: string }>>(`${base}/tools`)).find((t) => t.name === remoteTool);
      if (!found) throw new Error(`the server does not list a tool named '${remoteTool}'; see: azhi mcp discover ${connection}`);
      description = found.description || remoteTool;
    }
    const id = opts.id ?? remoteTool.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '');
    const r = await api.post<{ ref: string; revision: number }>(`${base}/tools`, { id, version: Number(opts.version), name: remoteTool, description, effect: opts.effect, ...(opts.inputSchema ? { input_schema: JSON.parse(opts.inputSchema) } : {}), output_schema: JSON.parse(opts.outputSchema) });
    console.log(`${green('registered')} ${r.ref} revision ${r.revision}`);
  });

// MCP servers for harness agents (OpenCode, Claude Code), like `opencode mcp add`: global = every workflow, project = one workflow.
const mcpServer = mcp.command('server').description('Add MCP servers to the library: global (all workflows) or project (one workflow)');
const pairs = (items: string[] | undefined, what: string) => Object.fromEntries((items ?? []).map((kv) => {
  const i = kv.indexOf('=');
  if (i < 1) throw new Error(`${what} must look like NAME=value (use {env:NAME} for secrets): ${kv}`);
  return [kv.slice(0, i), kv.slice(i + 1)];
}));
const libraryServer = async (name: string) => {
  const rows = await client().get<Array<{ id: string; slug: string }>>('/v1/assets?kind=mcp');
  const a = rows.find((r) => r.slug === name);
  if (!a) throw new Error(`no MCP server '${name}' in the library; see: azhi mcp server list`);
  return a;
};
mcpServer
  .command('add')
  .description('Add an MCP server: --remote <https url>, or --local followed by -- and the start command')
  .argument('<name>', 'short name, lower-case letters, digits and dashes')
  .argument('[command...]', 'with --local: the command that starts it, after --')
  .option('--remote <url>', 'a hosted Streamable HTTP server')
  .option('--local', 'a package run on a worker, for example: --local -- npx -y @acme/mcp')
  .option('--header <NAME=value>', 'remote header; repeatable. Use {env:NAME} for secrets', collect)
  .option('--env <NAME=value>', 'local environment variable; repeatable. Use {env:NAME} for secrets', collect)
  .option('--scope <global|project>', 'global: every workflow; project: one workflow (needs --workflow)', 'global')
  .option('--workflow <slug>', 'the workflow a project server belongs to')
  .option('--description <text>', 'what it is for')
  .option('--draft', 'save as a draft to review and publish later')
  .action(async (name: string, command: string[], opts) => {
    if (Boolean(opts.remote) === Boolean(opts.local)) throw new Error('choose exactly one of --remote <url> or --local -- <command>');
    if (opts.local && !command.length) throw new Error('--local needs the start command after --, for example: azhi mcp server add files --local -- npx -y @modelcontextprotocol/server-filesystem /workspace');
    if (!['global', 'project'].includes(opts.scope)) throw new Error('--scope must be global or project');
    const headers = pairs(opts.header, '--header');
    const environment = pairs(opts.env, '--env');
    const needs = [...new Set(Object.values({ ...headers, ...environment }).flatMap((v) => [...v.matchAll(/\{env:([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!)))].map((n) => ({ name: n, secret: true, required: true }));
    const definition = opts.remote
      ? { transport: 'remote', url: opts.remote, ...(Object.keys(headers).length ? { headers } : {}), enabled: true, ...(needs.length ? { needs } : {}) }
      : { transport: 'local', command, ...(Object.keys(environment).length ? { environment } : {}), enabled: true, ...(needs.length ? { needs } : {}) };
    const r = await client().post<{ slug: string; status: string; scope: string; project_workflow: string | null }>('/v1/mcp-servers', { slug: name, name, description: opts.description ?? '', definition, scope: opts.scope, ...(opts.workflow ? { workflow: opts.workflow } : {}), ...(opts.draft ? { draft: true } : {}) });
    console.log(`${green('added')} ${r.slug} ${dim(`(${r.scope}${r.project_workflow ? ` · ${r.project_workflow}` : ''}, ${r.status})`)}`);
    if (needs.length) console.log(`set ${needs.map((n) => n.name).join(', ')} where the harness runs; values are never stored in Azhi`);
    if (r.scope === 'global') console.log(`use it in a workflow: azhi mcp server attach ${name} <workflow>`);
  });
mcpServer
  .command('list')
  .description('MCP servers in the library; with --workflow, the ones that workflow can use')
  .option('--workflow <slug>')
  .action(async (opts: { workflow?: string }) => {
    const rows = await client().get<Array<{ slug: string; scope: string; project_workflow: string | null; status: string; definition: { transport: string; url?: string; command?: string[] }; attached?: boolean }>>(`/v1/mcp-servers${opts.workflow ? `?workflow=${encodeURIComponent(opts.workflow)}` : ''}`);
    table([['Name', 'Scope', 'Status', 'Runs', 'Attached'], ...rows.map((r) => [r.slug, r.project_workflow ? `project · ${r.project_workflow}` : r.scope, r.status, r.definition.transport === 'remote' ? (r.definition.url ?? '') : (r.definition.command ?? []).join(' '), r.attached ? 'yes' : ''])]);
  });
mcpServer
  .command('attach')
  .description('Use a published MCP server in a workflow (the workflow records that exact version)')
  .argument('<name>')
  .argument('<workflow>')
  .action(async (name: string, workflow: string) => {
    const a = await libraryServer(name);
    await client().post(`/v1/workflows/${encodeURIComponent(workflow)}/assets`, { asset_id: a.id });
    console.log(`${green('attached')} ${name} to ${workflow}`);
  });
mcpServer
  .command('remove')
  .description('Archive an MCP server (workflows that already use a version keep it)')
  .argument('<name>')
  .action(async (name: string) => {
    const a = await libraryServer(name);
    await client().post(`/v1/assets/${a.id}/archive`, {});
    console.log(`${green('archived')} ${name}`);
  });

const dataset = program.command('dataset').description('Manage knowledge datasets (Markdown and plain text)');
dataset
  .command('create')
  .argument('<name>')
  .option('--untrusted', 'mark content as untrusted: agents that read it are tainted')
  .option('--roles <roles>', 'comma-separated roles that may read it', 'viewer')
  .action(async (name: string, opts: { untrusted?: boolean; roles: string }) => {
    await client().post('/v1/datasets', { name, trusted: !opts.untrusted, acl: { roles: opts.roles.split(',') } });
    console.log(`dataset ${bold(name)} ready${opts.untrusted ? yellow(' (untrusted)') : ''}`);
  });
dataset
  .command('add')
  .description('Add or replace documents; files or directories (.md, .txt)')
  .argument('<name>')
  .argument('<paths...>')
  .action(async (name: string, paths: string[]) => {
    const docs = collectDocuments(paths);
    const r = await client().post<{ documents: Array<{ path: string; changed: boolean }> }>(`/v1/datasets/${name}/documents`, { documents: docs });
    for (const d of r.documents) console.log(`  ${d.changed ? green('+') : dim('=')} ${d.path}`);
    console.log(`${r.documents.filter((d) => d.changed).length} changed; run ${bold(`azhi dataset publish ${name}`)} to index them`);
  });
dataset
  .command('publish')
  .description('Chunk, embed and publish an immutable index revision')
  .argument('<name>')
  .option('-t, --tag <tag>', 'also point this tag (for example approved) at the new revision')
  .action(async (name: string, opts: { tag?: string }) => {
    const r = await client().post<{ revision: number; documents: number; chunks: number; embedder: string }>(`/v1/datasets/${name}/publish`, { tag: opts.tag });
    console.log(`${green('published')} ${name}@${r.revision}: ${r.documents} documents, ${r.chunks} chunks (${r.embedder})${opts.tag ? `, tagged ${opts.tag}` : ''}`);
  });
dataset
  .command('tag')
  .argument('<name>')
  .argument('<tag>')
  .argument('<revision>')
  .action(async (name: string, tag: string, revision: string) => {
    await client().put(`/v1/datasets/${name}/tags/${tag}`, { revision: Number(revision) });
    console.log(`${name}@${tag} -> revision ${revision}`);
  });
dataset
  .command('revoke')
  .description('Stop a document being retrievable, from every revision')
  .argument('<name>')
  .argument('<path>')
  .action(async (name: string, path: string) => {
    await client().del(`/v1/datasets/${name}/documents?path=${encodeURIComponent(path)}`);
    console.log(`revoked ${path} in ${name}`);
  });
dataset
  .command('search')
  .description('Run hybrid retrieval against a dataset revision')
  .argument('<ref>', 'name, name@tag or name@revision')
  .argument('<query>')
  .option('-k, --top-k <n>', 'chunks to return', '6')
  .action(async (ref: string, query: string, opts: { topK: string }) => {
    const r = await client().post<{ revision: number; chunks: any[] }>(`/v1/datasets/${encodeURIComponent(ref)}/search`, { query, top_k: Number(opts.topK) });
    console.log(dim(`revision ${r.revision}`));
    for (const c of r.chunks) console.log(`${bold(c.citation_id)} ${c.document}:${c.start}-${c.end} ${dim(c.heading)} ${dim(c.score.toFixed(4))}\n  ${c.text.slice(0, 160).replace(/\n/g, ' ')}`);
  });
dataset
  .command('list')
  .action(async () => {
    const rows = await client().get<any[]>('/v1/datasets');
    table([['DATASET', 'TRUSTED', 'DOCS', 'LATEST', 'TAGS'], ...rows.map((d) => [d.name, d.trusted ? 'yes' : 'no', String(d.documents), String(d.latest_revision ?? '-'), Object.entries(d.tags).map(([t, r]) => `${t}=${r}`).join(' ')])]);
  });

function collectDocuments(paths: string[]): Array<{ path: string; content: string }> {
  const out: Array<{ path: string; content: string }> = [];
  const walk = (p: string, rel: string) => {
    if (statSync(p).isDirectory()) {
      for (const f of readdirSync(p).sort()) walk(join(p, f), rel ? `${rel}/${f}` : f);
    } else if (/\.(md|markdown|txt|text)$/i.test(p)) out.push({ path: rel, content: readFileSync(p, 'utf8') });
  };
  for (const p of paths) walk(p, statSync(p).isDirectory() ? '' : basename(p));
  return out;
}

/**
 * A secret piped on stdin. Windows PowerShell 5.1 pipes text to programs as UTF-16 or with a
 * byte-order mark, which would end up inside the secret (and break HTTP headers), so both are undone.
 */
function readSecretStdin(): string {
  const raw = readFileSync(0);
  const utf16 = raw[0] === 0xff && raw[1] === 0xfe ? raw.subarray(2).toString('utf16le') : raw.length > 1 && raw[1] === 0 ? raw.toString('utf16le') : undefined;
  const text = utf16 ?? raw.toString('utf8');
  const strip = (s: string, code: number) => s.split(String.fromCharCode(code)).join('');
  return strip(strip(text, 0xfeff), 0).trim();
}

const signin = program.command('signin').description('Every sign-in the workspace has, and how each was supplied');
signin
  .command('list')
  .description('Show each integration (GitHub, Copilot, ChatGPT, Claude, Slack, Jira), its secrets and whether the value suits it')
  .action(async () => {
    type S = { name: string; status: string; kind?: string; host?: string; gh_ok?: boolean; problem?: string };
    const r = await client().get<{ integrations: Array<{ title: string; cli: string; secrets: S[] }>; other: S[] }>('/v1/signins');
    const how = (x: S) => (x.kind === 'gh-cli' ? `GitHub CLI login (${x.host})${x.gh_ok ? '' : ' - gh gives no token'}` : x.kind === 'chatgpt' ? 'ChatGPT sign-in' : x.kind === 'copilot' ? 'Copilot sign-in' : 'pasted token');
    for (const i of r.integrations) {
      console.log(bold(i.title));
      for (const x of i.secrets) console.log(`  ${x.name}: ${x.status === 'missing' ? yellow(`missing (${i.cli})`) : x.problem ? red(x.problem) : x.kind === 'gh-cli' && !x.gh_ok ? yellow(how(x)) : green(how(x))}`);
    }
    if (r.other.length) console.log(`${bold('Other secrets')}: ${r.other.map((x) => x.name).join(', ')}`);
    process.exitCode = r.integrations.some((i) => i.secrets.some((x) => x.problem)) ? 1 : 0;
  });

const settingsCmd = program.command('settings').description('Workspace settings');
settingsCmd
  .command('concurrency')
  .description('Show or set how many runs may work on one repository at once (0: no limit)')
  .option('--max-runs-per-repo <n>', "a number, or 'default' for the server's setting (admin)")
  .action(async (opts: { maxRunsPerRepo?: string }) => {
    if (opts.maxRunsPerRepo !== undefined) {
      const v = opts.maxRunsPerRepo === 'default' ? null : Number(opts.maxRunsPerRepo);
      if (v !== null && !(Number.isInteger(v) && v >= 0)) throw new Error(`--max-runs-per-repo must be a whole number 0 or more, or 'default'`);
      await client().put('/v1/settings/concurrency', { max_runs_per_repo: v });
    }
    const s = await client().get<{ max_runs_per_repo: number; source: string; server_default: number; repos: Array<{ repo: string; running: string[]; held: string[] }> }>('/v1/settings/concurrency');
    console.log(`runs per repository: ${s.max_runs_per_repo === 0 ? 'no limit' : s.max_runs_per_repo} (${s.source === 'workspace' ? 'workspace setting' : `server default, AZHI_MAX_RUNS_PER_REPO=${s.server_default}`})`);
    if (s.repos.length) table([['REPOSITORY', 'RUNNING', 'WAITING'], ...s.repos.map((r) => [r.repo, r.running.join(' ') || '-', r.held.join(' ') || '-'])]);
  });

const secret = program.command('secret').description('Manage workspace secrets');
secret
  .command('set')
  .argument('<name>')
  .option('--value <value>', 'secret value (default: read from stdin)')
  .action(async (name: string, opts: { value?: string }) => {
    const value = opts.value ?? readSecretStdin();
    // API keys and tokens travel in HTTP headers, which reject control and non-ASCII characters.
    // Report where they are (never the value) so a bad paste is caught here, not mid-run.
    const odd = [...value].flatMap((c, i) => (c.charCodeAt(0) < 0x20 || c.charCodeAt(0) > 0x7e ? [`position ${i + 1}: U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`] : []));
    if (odd.length) console.log(yellow(`warning: the value (${value.length} characters) contains characters an API key cannot have: ${odd.slice(0, 5).join(', ')}`));
    const r = await client().put<{ version: number }>(`/v1/secrets/${name}`, { value });
    console.log(`secret ${name} set (version ${r.version})`);
  });
secret.command('list').action(async () => {
  const rows = await client().get<any[]>('/v1/secrets');
  table([['NAME', 'VERSION', 'UPDATED'], ...rows.map((r) => [r.name, String(r.version), new Date(r.updated_at).toISOString()])]);
});

program
  .command('schedule')
  .description('Set the schedule of a workflow (runs its latest published version)')
  .argument('<workflow>')
  .requiredOption('--cron <expr>')
  .requiredOption('--timezone <iana>')
  .option('-i, --input <key=value>', 'input value; repeatable', collect)
  .option('--disable', 'disable the schedule')
  .action(async (workflow: string, opts: { cron: string; timezone: string; input?: string[]; disable?: boolean }) => {
    const s = await client().post<any>('/v1/schedules', { workflow, cron: opts.cron, timezone: opts.timezone, inputs: parseInputs(opts.input), enabled: !opts.disable });
    console.log(`schedule ${s.id}: next occurrence ${new Date(s.next_occurrence_at).toISOString()}`);
  });

const triggerCmd = program.command('trigger').description('Event triggers: webhooks that start a workflow');
triggerCmd
  .command('list')
  .description('Each trigger with its hook URL, state and last delivery')
  .action(async () => {
    const rows = await client().get<any[]>('/v1/triggers');
    table([['TRIGGER', 'WORKFLOW', 'SOURCE', 'EVENTS', 'STATE', 'DELIVERIES', 'LAST', 'URL'], ...rows.map((t) => [t.id, t.workflow, t.source, t.events.join(',') || 'any', t.enabled ? 'on' : 'off', String(t.deliveries), t.last_delivery_at ? new Date(t.last_delivery_at).toISOString() : '-', t.url])]);
  });
triggerCmd
  .command('deliveries')
  .description('What happened to the last webhooks of a trigger, including those that started nothing')
  .argument('<trigger>')
  .action(async (id: string) => {
    const rows = await client().get<any[]>(`/v1/triggers/${encodeURIComponent(id)}/deliveries`);
    table([['RECEIVED', 'EVENT', 'OUTCOME', 'RUN', 'REASON'], ...rows.map((d) => [new Date(d.received_at).toISOString(), d.event ?? '-', d.outcome, d.run_id ?? '-', d.reason ?? ''])]);
  });
triggerCmd
  .command('enable')
  .argument('<trigger>')
  .action(async (id: string) => void (await client().patch(`/v1/triggers/${encodeURIComponent(id)}`, { enabled: true })));
triggerCmd
  .command('disable')
  .argument('<trigger>')
  .action(async (id: string) => void (await client().patch(`/v1/triggers/${encodeURIComponent(id)}`, { enabled: false })));

const users = program.command('user').description('Manage workspace users (admin)');
users
  .command('add')
  .argument('<name>')
  .requiredOption('--role <role>', 'admin | author | operator | viewer')
  .option('--email <email>')
  .action(async (name: string, opts: { role: string; email?: string }) => {
    const r = await client().post<{ id: string; token: string }>('/v1/users', { display_name: name, role: opts.role, email: opts.email });
    console.log(`user ${r.id} (${opts.role}) created. API token, shown once:\n  ${r.token}`);
  });
users.command('list').action(async () => {
  const rows = await client().get<any[]>('/v1/users');
  table([['ID', 'NAME', 'ROLE'], ...rows.map((u) => [u.id, u.display_name ?? '', u.role])]);
});

program
  .command('login')
  .description('Save the server URL and API token for this CLI (--url and --token)')
  .action(async () => {
    // --url and --token are program-level options, so commander parses them before this
    // subcommand runs; read them from there rather than declaring them again on `login`.
    const { url, token } = program.opts<{ url?: string; token?: string }>();
    if (!url || !token) throw new Error('usage: azhi login --url <server> --token <token>');
    // Check the credentials before saving them, so a typo never replaces a working login.
    const me = await new ApiClient(url, token).get<any>('/v1/me');
    saveCliConfig({ url, token });
    console.log(`logged in to ${url} as ${me.userId} (${me.role})`);
  });

program
  .command('doctor')
  .description('Check the server, database, Temporal, workers and interpreter builds')
  .action(async () => {
    let ok = true;
    try {
      const r = await client().get<{ ok: boolean; checks: Array<{ name: string; ok: boolean; detail: string }> }>('/v1/doctor');
      for (const c of r.checks) console.log(`${c.ok ? green('ok  ') : red('FAIL')} ${c.name}: ${c.detail}`);
      ok = r.ok;
    } catch (e) {
      console.log(`${red('FAIL')} server: ${(e as Error).message}`);
      ok = false;
    }
    process.exitCode = ok ? 0 : 1;
  });

program
  .command('setup')
  .description('Check this machine has what OpenCode steps need (OpenCode, ripgrep, git) and say how to install what is missing')
  .option('--dcp', 'also install the DCP context-pruning plugin for OpenCode steps (AGPL-3.0, so installed from npm here, not shipped with Azhi)')
  .option('--opencode2', 'also install OpenCode 2 into the tools folder (used by workers that set AZHI_OPENCODE_MAJOR=2)')
  .action(async (opts: { dcp?: boolean; opencode2?: boolean }) => {
    const { detectCapabilities } = await import('../worker/capabilities.js');
    const { DCP_VERSION, dcpDir, dcpLimits, dcpPlugin, installDcp, installOpencode2, OPENCODE2_VERSION, opencode2Binary, opencode2Dir, ripgrepInstallHint, toolsDir } = await import('../worker/tools.js');
    if (opts.dcp && !dcpPlugin()) {
      console.log(`Installing @tarquinen/opencode-dcp ${DCP_VERSION} into ${dcpDir()} (about 180 MB; set AZHI_TOOLS_DIR to use another drive)`);
      installDcp();
    }
    if (opts.opencode2 && !opencode2Binary()) {
      console.log(`Installing @opencode/cli ${OPENCODE2_VERSION} into ${opencode2Dir()} (about 250 MB; set AZHI_TOOLS_DIR to use another drive)`);
      installOpencode2();
    }
    const rt = detectCapabilities().runtimes;
    const line = (ok: boolean, name: string, detail: string) => console.log(`${ok ? green('ok  ') : red('MISSING')} ${name}: ${detail}`);
    line(Boolean(rt.git), 'git', rt.git?.version ?? 'install git (needed to clone repositories for agent steps)');
    const two = process.env.AZHI_OPENCODE_MAJOR === '2';
    line(Boolean(rt.opencode), two ? 'opencode (2.x, AZHI_OPENCODE_MAJOR=2)' : 'opencode', rt.opencode ? `${rt.opencode.version} (${rt.opencode.path})` : two ? 'run azhi setup --opencode2, or set AZHI_OPENCODE2_BIN' : 'run npm ci (it installs the pinned OpenCode), or set AZHI_OPENCODE_BIN');
    if (rt.opencode) line(Boolean(rt.ripgrep), 'ripgrep', rt.ripgrep ? `${rt.ripgrep.version} (${rt.ripgrep.path})` : ripgrepInstallHint());
    else console.log(dim(`ripgrep is checked once OpenCode is present. Tools folder: ${toolsDir()} (AZHI_TOOLS_DIR to change it)`));
    if (rt.opencode) console.log(`${rt.dcp ? green('ok  ') : dim('--  ')} dcp (optional): ${rt.dcp ? `${rt.dcp.version} (used when token saving is on)` : `not installed; run azhi setup --dcp`}`);
    if (rt.dcp) {
      try {
        const l = dcpLimits();
        const at = (v: number | string | undefined, dflt: number) => (v === undefined ? `${dflt} tokens (default)` : typeof v === 'number' ? `${v} tokens` : `${v} of the context window`);
        console.log(dim(`     dcp asks the model to compress from ${at(l.minContextLimit, 50000)} and insists past ${at(l.maxContextLimit, 100000)} (AZHI_DCP_MIN_CONTEXT, AZHI_DCP_MAX_CONTEXT)`));
      } catch (e) {
        line(false, 'dcp limits', (e as Error).message);
      }
    }
    process.exitCode = rt.git && rt.opencode && rt.ripgrep ? 0 : 1;
  });

program
  .command('up')
  .description('Run Azhi on this machine without Docker: embedded database, Temporal dev server, server and a worker')
  .option('--port <port>', 'web and API port (default: $AZHI_PORT or 7400)')
  .option('--no-worker', 'do not start an execution worker')
  .option('--local-folders', 'let workflows work in git worktrees of local folders on this machine (workspace.local)')
  .action(async (opts: { port?: string; worker: boolean; localFolders?: boolean }) => {
    const { startLocal } = await import('../local/up.js');
    const h = await startLocal({ port: opts.port ? Number(opts.port) : undefined, worker: opts.worker, ...(opts.localFolders ? { localFolders: true } : {}) });
    console.log(`\n${green('Azhi is running')} at ${h.url}`);
    console.log(`Web UI: ${h.url.replace(/\/$/, '')}/ui#token=${encodeURIComponent(h.token)}`);
    console.log(dim(`Data in ${(await import('../local/up.js')).localHome()}. Stop with Ctrl+C or 'azhi down'.\n`));
    let stopping = false;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      await h.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });

program
  .command('down')
  .description("Stop Azhi started with 'azhi up'")
  .action(async () => {
    const { stopLocal } = await import('../local/up.js');
    console.log((await stopLocal()) ? 'stopped' : 'Azhi is not running locally');
  });

const server = program.command('server').description('Run the Azhi server');
server
  .command('start')
  .option('--roles <roles>', `comma-separated roles: ${ALL_ROLES.join(',')}`, ALL_ROLES.join(','))
  .action(async (opts: { roles: string }) => {
    const h = await startServer({ roles: opts.roles.split(',') as ServerRole[] });
    if (h.localToken) console.log(`\nLocal owner token (also in ${h.localTokenFile}):\n  ${h.localToken}\n`);
    const shutdown = async () => {
      await h.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });
server
  .command('migrate')
  .description('Apply database migrations and exit')
  .action(async () => {
    const db = createDb(settings().databaseUrl);
    const applied = await migrate(db.$client);
    console.log(applied.length ? `applied: ${applied.join(', ')}` : 'database is up to date');
    await db.$client.end();
  });

const worker = program.command('worker').description('Run an execution worker on this Linux host');
worker
  .command('start')
  .option('--name <name>', 'worker name (default: hostname)')
  .option('--temporal <address>', 'Temporal address', process.env.AZHI_TEMPORAL_ADDRESS ?? 'localhost:7233')
  .option('--trust <policy>', 'whose packages this worker runs: self | authors:<user,...> | workspace-publishers', 'self')
  .option('--local-folders', 'let workflows work in git worktrees of local folders on this machine (workspace.local)')
  .action(async (opts: { name?: string; temporal: string; trust: string; localFolders?: boolean }) => {
    const cfg = resolveCliConfig(program.opts());
    const w = await startWorker({ apiUrl: cfg.url, token: cfg.token, temporalAddress: opts.temporal, name: opts.name, trustPolicy: parseTrustPolicy(opts.trust), ...(opts.localFolders ? { localFolders: true } : {}) });
    const shutdown = async () => {
      await w.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });

// Worktrees of local folders (docs/local-workspaces.md) live on this machine, so they are listed and removed here.
const worktreeDir = async () => join((await import('../local/up.js')).localHome(), 'worker', 'worktrees');
const worktree = program.command('worktree').description("Runs' git worktrees of local folders on this machine");
worktree
  .command('list')
  .description('List the worktrees runs made on this machine')
  .action(async () => {
    const { listWorktrees } = await import('../worker/worktree.js');
    const all = listWorktrees(await worktreeDir());
    if (!all.length) return console.log('no worktrees');
    for (const w of all) console.log(`${w.run}  ${w.folder}  ${w.branch}  ${w.path}`);
  });
worktree
  .command('remove <run>')
  .description("Remove a run's worktree folder. Its branch stays in the repository; nothing is merged or pushed")
  .option('--folder <name>', 'only the worktree of this local folder')
  .option('--force', 'remove it even with uncommitted or untracked files')
  .action(async (run: string, opts: { folder?: string; force?: boolean }) => {
    const { listWorktrees, removeWorktree } = await import('../worker/worktree.js');
    const dir = await worktreeDir();
    const mine = listWorktrees(dir).filter((w) => w.run === run && (!opts.folder || w.folder === opts.folder));
    if (!mine.length) throw new Error(`no worktree of run ${run} on this machine`);
    for (const w of mine) {
      await removeWorktree(dir, w, { force: opts.force });
      console.log(`removed ${w.path} (branch ${w.branch} is still in ${w.repo})`);
      await client()
        .post(`/v1/runs/${encodeURIComponent(run)}/worktrees/${encodeURIComponent(w.folder)}/removed`)
        .catch((e: Error) => console.log(dim(`the server was not told: ${e.message}`)));
    }
  });

program.parseAsync(process.argv).catch((err: Error) => {
  console.error(red(`error: ${err.message}`));
  process.exit(1);
});
