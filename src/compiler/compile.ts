import { CronExpressionParser } from 'cron-parser';
import { parse as parseYamlValue } from 'yaml';
import { checkCel, referencedNodes } from '../cel/evaluator.js';
import { checkTriggerFilter, validEventPath } from '../cel/trigger.js';
import type { Diagnostic } from '../definition/load.js';
import type { PackageSource } from '../definition/package.js';
import { isValueExpr, type JsonSchema, type NodeDef, type ParallelNode, type Value, type WorkflowDefinition } from '../definition/types.js';
import type { ToolCatalog } from '../gateway/types.js';
import { parseDuration } from '../lib/duration.js';
import { contentHash } from '../lib/hash.js';
import { modelDefaultsProblems, opencodeHarnessProblems, parseProfile, type AgentProfile } from '../agents/profile.js';
import {
  APPROVAL_OUTPUT_SCHEMA,
  COMPILER_VERSION,
  CONDITION_OUTPUT_SCHEMA,
  DEFAULT_TIMEOUTS,
  NOTIFY_OUTPUT_SCHEMA,
  REPORT_OUTPUT_SCHEMA,
  RETRIEVE_OUTPUT_SCHEMA,
  SUBWORKFLOW_OUTPUT_SCHEMA,
  WORKSPACE_CHANGE_SCHEMA,
  type ExecutionPlan,
  type PlanNode,
} from './plan.js';
import { compatible, projectSchema, resolvePath, schemaOfLiteral, typesOf } from './schema-path.js';
import { analyseTaint, untrustedEventInputs, type DatasetInfo } from './taint.js';
import { expandContexts, skipCauses, skipCoupling } from './contexts.js';
import { expandLoops } from './loops.js';

export interface CompileOptions {
  pkg?: PackageSource;
  /** Dataset trust, for taint analysis. Unknown datasets are treated as trusted. */
  datasets?: (ref: string) => DatasetInfo | undefined;
  /** Without a catalog, tool references cannot be checked and a warning says so. */
  catalog?: ToolCatalog;
  /** Node types the current release can execute. */
  supportedNodeTypes?: NodeDef['type'][];
}

export interface CompileResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  plan?: ExecutionPlan;
}

export const ALPHA_NODE_TYPES: NodeDef['type'][] = ['script', 'agent', 'tool', 'retrieve', 'condition', 'parallel', 'loop', 'subworkflow', 'approval', 'report', 'notify'];

const REF_ROOTS = new Set(['inputs', 'nodes', 'config', 'item', 'state', 'iteration', 'run']);

interface ExprSite {
  kind: 'ref' | 'cel' | 'map';
  text: string;
  path: string;
}

export function collectExprs(value: Value | undefined, path: string, out: ExprSite[] = []): ExprSite[] {
  if (value === undefined || value === null) return out;
  if (isValueExpr(value)) {
    const kind = Object.keys(value)[0] as ExprSite['kind'];
    out.push({ kind, text: (value as any)[kind], path });
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => collectExprs(v, `${path}[${i}]`, out));
  } else if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) collectExprs(v as Value, `${path}.${k}`, out);
  }
  return out;
}

/** Values a node evaluates, by field name. Used for dependency inference and checks. */
export function nodeValues(n: NodeDef): Record<string, Value | undefined> {
  switch (n.type) {
    case 'tool':
      return { arguments: n.arguments as Value };
    case 'agent':
      return n.workspace ? { input: n.input, 'workspace.repo': n.workspace.repo, 'workspace.ref': n.workspace.ref, 'workspace.base_ref': n.workspace.base_ref, 'workspace.merge_ref': n.workspace.merge_ref, 'workspace.from': n.workspace.from } : { input: n.input };
    case 'script':
    case 'subworkflow':
      return { input: n.input };
    case 'retrieve':
      return { query: n.query, filters: n.filters as Value };
    case 'parallel':
      return { for_each: n.for_each, ...prefixed('node', nodeValues({ ...(n.node as any), id: `${n.id}_item` })) };
    case 'loop':
      if ('rounds' in n) return { rounds: n.rounds as unknown as Value };
      if ('body' in n) return {};
      return { initial: n.initial, ...prefixed('node', nodeValues({ ...(n.node as any), id: `${n.id}_item` })) };
    case 'approval':
      return { message: n.message, payload: n.payload };
    case 'report':
      return { input: n.input, summary: n.summary };
    case 'notify':
      return { destination: n.destination, message: n.message };
    default:
      return {};
  }
}

function prefixed(prefix: string, vals: Record<string, Value | undefined>) {
  return Object.fromEntries(Object.entries(vals).map(([k, v]) => [`${prefix}.${k}`, v]));
}

function nodeCel(n: NodeDef): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = [];
  if (n.type === 'condition') out.push({ path: 'expression', text: n.expression });
  if ((n.type === 'notify' || n.type === 'tool') && n.guard) out.push({ path: 'guard', text: n.guard });
  if (n.type === 'parallel' || (n.type === 'loop' && 'node' in n)) {
    if (n.type === 'loop') out.push({ path: 'exit', text: n.exit });
    const guard = (n.node as { guard?: string }).guard;
    if (guard) out.push({ path: 'node.guard', text: guard });
  }
  return out;
}

export function compile(authored: WorkflowDefinition, opts: CompileOptions = {}): CompileResult {
  const diags: Diagnostic[] = [];
  const err = (code: string, message: string, node?: string, path?: string) => diags.push({ severity: 'error', code, message, node, path });
  const warn = (code: string, message: string, node?: string, path?: string) => diags.push({ severity: 'warning', code, message, node, path });
  const supported = opts.supportedNodeTypes ?? ALPHA_NODE_TYPES;

  // Multi-step loops are written out first, then context bundles into the steps' inputs, so everything below (refs,
  // types, ordering, taint) sees ordinary steps with ordinary inputs. `authored` stays what the definition hash and signing cover.
  const loops = expandLoops(authored);
  diags.push(...loops.diagnostics);
  if (loops.diagnostics.some((d) => d.severity === 'error')) return { ok: false, diagnostics: diags };
  const expansion = expandContexts(loops.def);
  const def = expansion.def;
  diags.push(...expansion.diagnostics);

  // Trigger
  if (def.trigger?.schedule) {
    const { cron, timezone } = def.trigger.schedule;
    if (!isValidTimezone(timezone)) err('invalid_timezone', `'${timezone}' is not an IANA timezone`, undefined, '/trigger/schedule/timezone');
    else {
      try {
        CronExpressionParser.parse(cron, { tz: timezone });
      } catch (e) {
        err('invalid_cron', `invalid cron '${cron}': ${(e as Error).message}`, undefined, '/trigger/schedule/cron');
      }
    }
  }

  const inputProps = ((def.inputs as { properties?: Record<string, unknown> } | undefined)?.properties ?? {}) as Record<string, unknown>;
  (def.trigger?.events ?? []).forEach((ev, i) => {
    const at = `/trigger/events/${i}`;
    if (ev.when !== undefined) {
      const c = checkTriggerFilter(ev.when);
      if (!c.valid) err('invalid_trigger_filter', `event trigger ${i + 1}: invalid 'when' expression: ${c.error}`, undefined, `${at}/when`);
    }
    for (const [name, path] of Object.entries(ev.inputs ?? {})) {
      if (!validEventPath(path)) err('invalid_trigger_input', `event trigger ${i + 1}: '${path}' is not a payload path like event.pull_request.number`, undefined, `${at}/inputs/${name}`);
      if (!(name in inputProps)) err('unknown_trigger_input', `event trigger ${i + 1}: '${name}' is not declared in the workflow's inputs`, undefined, `${at}/inputs/${name}`);
    }
    for (const name of (def.inputs as { required?: string[] } | undefined)?.required ?? []) {
      if (!(name in (ev.inputs ?? {}))) warn('trigger_input_missing', `event trigger ${i + 1}: required input '${name}' is not mapped, so every delivery is refused`, undefined, `${at}/inputs`);
    }
  });

  for (const m of modelDefaultsProblems(def.model_defaults)) err('invalid_model_defaults', m, undefined, '/model_defaults');

  // Node identity
  const byId = new Map<string, NodeDef>();
  for (const n of def.nodes) {
    if (byId.has(n.id)) err('duplicate_node_id', `node id '${n.id}' is used more than once`, n.id);
    byId.set(n.id, n);
    if (!supported.includes(n.type)) err('unsupported_in_release', `node type '${n.type}' is not available in this release`, n.id);
  }

  // Dependencies
  const deps = new Map<string, Set<string>>(def.nodes.map((n) => [n.id, new Set(n.depends_on ?? [])]));
  // Data edges only (refs and CEL references); taint flows along these.
  const dataDeps = new Map<string, Set<string>>(def.nodes.map((n) => [n.id, new Set<string>()]));
  for (const n of def.nodes) {
    for (const d of n.depends_on ?? []) if (!byId.has(d)) err('unknown_dependency', `depends_on '${d}' is not a node`, n.id);
    // Only the gate a loop generates may merge: it must still decide when an inner route skipped part of its round.
    if (n.merge && n.type === 'condition' && loops.origins.get(n.id)?.step !== 'gate') err('invalid_merge', 'a condition node cannot merge branches; merge in the node after it', n.id);
  }
  const routeOf = new Map<string, { condition: string; route: string }>();
  for (const n of def.nodes) {
    if (n.type !== 'condition') continue;
    if (n.default !== undefined && !(n.default in n.routes)) err('unknown_route', `default route '${n.default}' is not one of: ${Object.keys(n.routes).join(', ')}`, n.id);
    for (const [route, members] of Object.entries(n.routes)) {
      for (const m of members) {
        if (!byId.has(m)) err('unknown_route_node', `route '${route}' names unknown node '${m}'`, n.id);
        else if (routeOf.has(m)) err('node_in_multiple_routes', `node '${m}' is in more than one route`, n.id);
        else {
          routeOf.set(m, { condition: n.id, route });
          deps.get(m)!.add(n.id);
        }
      }
    }
  }

  // Expressions: refs and CEL, collected per node
  const nodeRefs = new Map<string, Array<{ site: ExprSite; segments: string[] }>>();
  for (const n of def.nodes) {
    const refs: Array<{ site: ExprSite; segments: string[] }> = [];
    const inParallel = n.type === 'parallel';
    const inLoop = n.type === 'loop';
    for (const [field, value] of Object.entries(nodeValues(n))) {
      for (const site of collectExprs(value, field)) {
        if (site.kind === 'ref') {
          const segments = site.text.split('.');
          const root = segments[0]!;
          if (!REF_ROOTS.has(root)) {
            err('invalid_ref', `ref '${site.text}' must start with inputs, nodes, config, item, state, iteration or run`, n.id, site.path);
            continue;
          }
          if (root === 'item' && !(inParallel && site.path.startsWith('node.'))) {
            err('invalid_ref', `'item' is only available inside a parallel node's body`, n.id, site.path);
            continue;
          }
          if ((root === 'state' || root === 'iteration') && !(inLoop && site.path.startsWith('node.'))) {
            err('invalid_ref', `'${root}' is only available inside a loop node's body`, n.id, site.path);
            continue;
          }
          if (root === 'nodes') {
            const target = segments[1];
            if (!target || !byId.has(target)) {
              err('unknown_ref_node', `ref '${site.text}' names unknown node '${target ?? ''}'`, n.id, site.path);
              continue;
            }
            if (segments[2] !== 'output') {
              err('invalid_ref', `ref '${site.text}' must select '.output' of node '${target}'`, n.id, site.path);
              continue;
            }
            if (target === n.id) {
              err('self_reference', `node '${n.id}' refers to its own output`, n.id, site.path);
              continue;
            }
            deps.get(n.id)!.add(target);
            dataDeps.get(n.id)!.add(target);
          }
          refs.push({ site, segments });
        } else {
          const check = checkCel(site.text);
          if (!check.valid) err('invalid_cel', `${site.kind} expression at ${site.path}: ${check.error}`, n.id, site.path);
          for (const target of referencedNodes(site.text)) {
            if (!byId.has(target)) err('unknown_ref_node', `expression at ${site.path} names unknown node '${target}'`, n.id, site.path);
            else if (target !== n.id) {
              deps.get(n.id)!.add(target);
              dataDeps.get(n.id)!.add(target);
            }
          }
        }
      }
    }
    for (const { path, text } of nodeCel(n)) {
      const check = checkCel(text);
      if (!check.valid) err('invalid_cel', `${path}: ${check.error}`, n.id, path);
      for (const target of referencedNodes(text)) {
        if (!byId.has(target)) err('unknown_ref_node', `${path} names unknown node '${target}'`, n.id, path);
        else if (target !== n.id) {
          deps.get(n.id)!.add(target);
          dataDeps.get(n.id)!.add(target);
        }
      }
    }
    nodeRefs.set(n.id, refs);
  }
  // Which steps read a run input a trigger maps from an event payload (refs and CEL alike); taint starts there.
  const eventInputs = new Map<string, string>();
  const fromEvents = untrustedEventInputs(def);
  if (fromEvents.size) {
    for (const n of def.nodes) {
      const names = [...(nodeRefs.get(n.id) ?? []).filter((r) => r.segments[0] === 'inputs').map((r) => r.segments[1] ?? '')];
      for (const [field, value] of Object.entries(nodeValues(n))) for (const site of collectExprs(value, field)) if (site.kind !== 'ref') names.push(...[...site.text.matchAll(/\binputs\.([A-Za-z_]\w*)/g)].map((m) => m[1]!));
      for (const { text } of nodeCel(n)) names.push(...[...text.matchAll(/\binputs\.([A-Za-z_]\w*)/g)].map((m) => m[1]!));
      const hit = names.find((x) => fromEvents.has(x));
      if (hit) eventInputs.set(n.id, hit);
    }
  }

  // Topological order and cycle detection
  const order = topoSort(def.nodes.map((n) => n.id), deps);
  if (!order.ok) {
    const viaBundle = order.cycle.flatMap((c) => (expansion.fromBundle.get(c) ?? []).flatMap((k) => [...targetsOf(k.value)].filter((t) => order.cycle.includes(t)).map((t) => `step '${c}' takes '${t}' through context '${k.bundle}' (key '${k.key}')`)));
    err('cycle', `the graph has a cycle through: ${order.cycle.join(' -> ')}; cycles are only allowed inside a loop node${viaBundle.length ? `. ${[...new Set(viaBundle)].join('; ')}` : ''}`);
    return { ok: false, diagnostics: diags };
  }
  const topoOrder = order.order;

  // Output schemas, in dependency order
  const outputs = new Map<string, JsonSchema | undefined>();
  const agentToolsById = new Map<string, NonNullable<PlanNode['agentTools']>>();
  const planNodes = new Map<string, PlanNode>();
  const loadSchema = (ref: string | JsonSchema | undefined, nodeId: string, field: string): JsonSchema | undefined => {
    if (ref === undefined) return undefined;
    if (typeof ref === 'object') return ref;
    if (!opts.pkg) return undefined;
    const text = opts.pkg.readText(ref);
    if (text === undefined) {
      err('missing_file', `${field} '${ref}' is not in the package`, nodeId, field);
      return undefined;
    }
    try {
      return (ref.endsWith('.json') ? JSON.parse(text) : parseYamlValue(text)) as JsonSchema;
    } catch (e) {
      err('invalid_schema_file', `${field} '${ref}' is not valid JSON/YAML: ${(e as Error).message}`, nodeId, field);
      return undefined;
    }
  };

  const inputSchemaFor = (root: string): JsonSchema | undefined => {
    if (root === 'inputs') return def.inputs;
    if (root === 'config') return schemaOfLiteral(def.config ?? {});
    return undefined;
  };

  if (!opts.catalog && def.nodes.some((n) => n.type === 'tool' || ((n.type === 'parallel' || (n.type === 'loop' && 'node' in n)) && n.node.type === 'tool'))) {
    warn('catalog_unavailable', 'tool catalog not available: tool references, arguments and projections were not checked');
  }

  for (const id of order.order) {
    const n = byId.get(id)!;
    let outputSchema: JsonSchema | undefined;
    /** What downstream refs see, when it differs from what the node itself produces (write-mode workspaces). */
    let refSchema: JsonSchema | undefined;
    let toolInfo: PlanNode['tool'];

    const typeOfRef = (segments: string[], site: ExprSite): JsonSchema | undefined => {
      const root = segments[0]!;
      if (root === 'nodes') {
        const r = resolvePath(outputs.get(segments[1]!), segments.slice(3));
        if (!r.ok) err('ref_type', `ref '${site.text}': ${r.error}`, n.id, site.path);
        return r.ok ? r.schema : undefined;
      }
      if ((root === 'state' || root === 'iteration') && n.type === 'loop') return root === 'iteration' ? { type: 'integer' } : undefined;
      if (root === 'item' && n.type === 'parallel') {
        const items = forEachSchema(n);
        const r = resolvePath(items, segments.slice(1));
        if (!r.ok) err('ref_type', `ref '${site.text}': ${r.error}`, n.id, site.path);
        return r.ok ? r.schema : undefined;
      }
      const r = resolvePath(inputSchemaFor(root), segments.slice(1));
      if (!r.ok) err('ref_type', `ref '${site.text}': ${r.error}`, n.id, site.path);
      return r.ok ? r.schema : undefined;
    };

    const forEachSchema = (p: ParallelNode): JsonSchema | undefined => {
      if (!isValueExpr(p.for_each) || !('ref' in p.for_each)) return undefined;
      const s = typeOfRef(p.for_each.ref.split('.'), { kind: 'ref', text: p.for_each.ref, path: 'for_each' });
      if (s && typesOf(s).length && !typesOf(s).includes('array')) err('ref_type', `for_each must be a list, got ${typesOf(s).join('|')}`, n.id, 'for_each');
      return s?.items as JsonSchema | undefined;
    };

    const refTypes = new Map<string, JsonSchema | undefined>();
    for (const { site, segments } of nodeRefs.get(id) ?? []) refTypes.set(site.path, typeOfRef(segments, site));

    const checkTool = (tool: string, args: Record<string, Value> | undefined, project: string[] | undefined, argPrefix: string) => {
      const spec = opts.catalog?.get(tool);
      if (!opts.catalog) return undefined;
      if (!spec) {
        err('unknown_tool', `tool '${tool}' is not registered in this workspace`, n.id, 'tool');
        return undefined;
      }
      const inputProps = (spec.input_schema.properties ?? {}) as Record<string, JsonSchema>;
      for (const r of (spec.input_schema.required ?? []) as string[]) {
        if (!args || !(r in args)) err('missing_argument', `tool '${tool}' requires argument '${r}'`, n.id, `${argPrefix}.${r}`);
      }
      for (const [k, v] of Object.entries(args ?? {})) {
        if (!(k in inputProps)) {
          if (spec.input_schema.additionalProperties === false) err('unknown_argument', `tool '${tool}' has no argument '${k}'`, n.id, `${argPrefix}.${k}`);
          continue;
        }
        const producer = isValueExpr(v) ? ('ref' in v ? refTypes.get(`${argPrefix}.${k}`) : undefined) : schemaOfLiteral(v);
        if (!compatible(producer, inputProps[k])) {
          err('argument_type', `argument '${k}' of '${tool}' expects ${typesOf(inputProps[k]).join('|')}, got ${typesOf(producer).join('|')}`, n.id, `${argPrefix}.${k}`);
        }
      }
      let out: JsonSchema | undefined = spec.output_schema;
      if (project?.length) {
        const p = projectSchema(spec.output_schema, project);
        for (const u of p.unknown) err('projection_unknown_field', `projected field '${u}' is not in the output of '${tool}'`, n.id, 'project');
        out = p.schema;
      }
      toolInfo = {
        ref: tool,
        effect: spec.effect,
        revision: spec.revision,
        outputTrusted: spec.output_trusted === true,
        safeForTainted: spec.safe_for_tainted === true,
      };
      return out;
    };

    switch (n.type) {
      case 'tool':
        outputSchema = checkTool(n.tool, n.arguments, n.project, 'arguments');
        break;
      case 'script':
        checkScript(n.runtime, n.entrypoint, n.id);
        outputSchema = loadSchema(n.output_schema, n.id, 'output_schema');
        if (!n.output_schema) warn('untyped_output', `script '${n.id}' declares no output_schema; downstream refs are not type-checked`, n.id);
        break;
      case 'agent': {
        outputSchema = loadSchema(n.output_schema, n.id, 'output_schema');
        const profileText = opts.pkg?.readText(profilePath(n.profile));
        if (opts.pkg && profileText === undefined) err('missing_file', `agent profile '${n.profile}' is not in the package (expected ${profilePath(n.profile)})`, n.id, 'profile');
        if (n.workspace && n.executor !== 'opencode') err('workspace_unsupported', `a workspace needs executor: opencode (got ${n.executor ?? 'model-agent'})`, n.id, 'workspace');
        if (n.workspace?.local !== undefined) {
          // The folder is named, never a path or a value: the path is set by an admin on the Workers page.
          const clash = (['repo', 'host', 'credential', 'depth', 'merge_ref', 'from'] as const).filter((k) => n.workspace![k] !== undefined);
          if (clash.length) err('workspace_local', `workspace.local works in a worktree of a local folder and clones nothing, so it cannot be combined with ${clash.join(', ')}`, n.id, 'workspace.local');
          warn('workspace_local_folder', `workspace.local works in a folder on the worker's machine that stays after the run; filesystem isolation is not enforced for it`, n.id, 'workspace.local');
        }
        if (n.workspace?.test && n.workspace.mode !== 'write') err('workspace_test_needs_write', 'workspace.test runs after the agent changes the checkout, so it needs mode: write', n.id, 'workspace.test');
        if (n.workspace?.test && /\{\{\w+\}\}/.test(n.workspace.test.command)) warn('unfilled_setting', `workspace.test.command is still a setting placeholder (${n.workspace.test.command}); the example install fills it, or edit it`, n.id, 'workspace.test.command');
        if (n.workspace?.test?.timeout) {
          try {
            parseDuration(n.workspace.test.timeout);
          } catch {
            err('invalid_duration', `invalid workspace.test.timeout '${n.workspace.test.timeout}'`, n.id, 'workspace.test.timeout');
          }
        }
        if (n.workspace?.smoke && n.workspace.mode !== 'write') err('workspace_smoke_needs_write', 'workspace.smoke runs the changed program after the agent edits the checkout, so it needs mode: write', n.id, 'workspace.smoke');
        if (n.workspace?.smoke && /\{\{\w+\}\}/.test(n.workspace.smoke.command)) warn('unfilled_setting', `workspace.smoke.command is still a setting placeholder (${n.workspace.smoke.command}); the example install fills it, or edit it`, n.id, 'workspace.smoke.command');
        if (n.workspace?.smoke?.timeout) {
          try {
            parseDuration(n.workspace.smoke.timeout);
          } catch {
            err('invalid_duration', `invalid workspace.smoke.timeout '${n.workspace.smoke.timeout}'`, n.id, 'workspace.smoke.timeout');
          }
        }
        if (n.workspace?.merge_ref !== undefined) {
          const clash = [n.workspace.base_ref !== undefined && 'base_ref', n.workspace.from !== undefined && 'from', n.workspace.depth !== undefined && 'depth'].filter(Boolean);
          if (clash.length) err('workspace_merge_ref', `workspace.merge_ref needs the full history and starts from the checked-out ref, so it cannot be combined with ${clash.join(', ')}`, n.id, 'workspace.merge_ref');
        }
        const from = n.workspace?.from;
        if (from !== undefined) {
          const plain = isValueExpr(from) && 'ref' in from && from.ref.startsWith('nodes.') ? from.ref : undefined;
          if (!plain) {
            err('workspace_from_invalid', "workspace.from must be a plain {ref: nodes.<id>.output...} to a workspace change; a CEL expression, a map or a literal cannot name the step the worker continues from", n.id, 'workspace.from');
          } else if (n.workspace?.base_ref !== undefined) {
            err('workspace_from_base_ref', 'workspace.from and workspace.base_ref cannot be used together: the worker starts from the change\'s own base_sha', n.id, 'workspace.from');
          } else if (byId.has(plain.split('.')[1] ?? '') && plain.split('.')[1] !== n.id) {
            const t = refTypes.get('workspace.from');
            const props = (t as { properties?: Record<string, unknown> } | undefined)?.properties;
            if (!t) warn('workspace_from_untyped', `workspace.from '${plain}' has no declared type, so it is checked when the step runs (it must carry base_sha and files)`, n.id, 'workspace.from');
            else if (!compatible(t, WORKSPACE_CHANGE_SCHEMA)) err('workspace_from_type', `workspace.from '${plain}' is ${typesOf(t).join('|')}, not a workspace change (an object with repo, base_sha and files)`, n.id, 'workspace.from');
            else if (props && (!('repo' in props) || !('base_sha' in props) || !('files' in props)) && !(t as { additionalProperties?: unknown }).additionalProperties) {
              err('workspace_from_type', `workspace.from '${plain}' does not carry repo, base_sha and files; point it at the 'workspace' field of the step that made the change`, n.id, 'workspace.from');
            }
          }
        }
        if (n.workspace?.mode === 'write') {
          // The worker fills `workspace` with what really changed in the checkout; the agent may not claim it.
          const props = (outputSchema as { properties?: Record<string, unknown> } | undefined)?.properties;
          if (outputSchema && (outputSchema as { type?: unknown }).type !== 'object') err('workspace_output', 'a write-mode workspace step needs an object output_schema (the worker adds a workspace field)', n.id, 'output_schema');
          else if (props && 'workspace' in props) err('workspace_output', "output_schema may not declare 'workspace': the worker sets it to the change it found in the checkout", n.id, 'output_schema');
          else if (outputSchema) {
            const required = (outputSchema as { required?: string[] }).required ?? [];
            refSchema = { ...outputSchema, properties: { ...(props ?? {}), workspace: WORKSPACE_CHANGE_SCHEMA }, required: [...required, 'workspace'] } as JsonSchema;
          }
        }
        if (opts.pkg && profileText !== undefined) {
          let harness: AgentProfile['harness'];
          try {
            harness = parseProfile(profileText, profilePath(n.profile)).harness;
          } catch {
            // The run plan reports a profile that does not parse; here only its harness section is checked.
          }
          if (harness?.opencode) {
            if (n.executor !== 'opencode') warn('harness_ignored', `profile '${n.profile}' has an OpenCode section, which ${n.executor ?? 'model-agent'} ignores`, n.id, 'profile');
            for (const p of opencodeHarnessProblems(harness.opencode, (f) => opts.pkg!.readText(f))) err('invalid_profile', `${n.profile}: ${p}`, n.id, 'profile');
          }
        }
        const agentTools: NonNullable<PlanNode['agentTools']> = [];
        for (const ref of n.tools ?? []) {
          const spec = opts.catalog?.get(ref);
          if (opts.catalog && !spec) err('unknown_tool', `agent tool '${ref}' is not registered in this workspace`, n.id, 'tools');
          if (spec) agentTools.push({ ref, effect: spec.effect, outputTrusted: spec.output_trusted === true, safeForTainted: spec.safe_for_tainted === true, revision: spec.revision });
        }
        for (const ref of n.completes_with ?? []) {
          const t = agentTools.find((x) => x.ref === ref);
          if (!(n.tools ?? []).includes(ref)) err('invalid_completes_with', `completes_with names '${ref}', which is not in this step's tools`, n.id, 'completes_with');
          else if (t && t.effect === 'read') err('invalid_completes_with', `completes_with names '${ref}', a read tool: only a write has a receipt`, n.id, 'completes_with');
        }
        agentToolsById.set(n.id, agentTools);
        break;
      }
      case 'retrieve':
        outputSchema = RETRIEVE_OUTPUT_SCHEMA;
        break;
      case 'condition':
        outputSchema = CONDITION_OUTPUT_SCHEMA;
        break;
      case 'approval':
        outputSchema = APPROVAL_OUTPUT_SCHEMA;
        break;
      case 'report':
        if (opts.pkg && opts.pkg.readText(n.template) === undefined) err('missing_file', `template '${n.template}' is not in the package`, n.id, 'template');
        outputSchema = REPORT_OUTPUT_SCHEMA;
        break;
      case 'notify':
        outputSchema = NOTIFY_OUTPUT_SCHEMA;
        break;
      case 'parallel': {
        forEachSchema(n);
        let inner: JsonSchema | undefined;
        if (n.node.type === 'tool') inner = checkTool(n.node.tool, n.node.arguments, n.node.project, 'node.arguments');
        else if (n.node.type === 'script') {
          checkScript(n.node.runtime, n.node.entrypoint, n.id);
          inner = loadSchema(n.node.output_schema, n.id, 'node.output_schema');
        } else inner = SUBWORKFLOW_OUTPUT_SCHEMA;
        outputSchema = {
          type: 'object',
          properties: { items: { type: 'array', items: inner ?? {} }, completed: { type: 'integer' }, failed: { type: 'integer' } },
        };
        break;
      }
      case 'loop': {
        if ('rounds' in n) {
          // Later steps are type-checked against the steps of the body. A step whose round skipped it is null.
          const stepOf = (ref: Value) => outputs.get((ref as { ref: string }).ref.split('.')[1]!) ?? {};
          const steps = { type: 'object', properties: Object.fromEntries(Object.entries(n.rounds[0]!.steps).map(([k, v]) => [k, stepOf(v)])) };
          outputSchema = {
            type: 'object',
            properties: {
              outcome: { type: 'string' },
              reason: { type: ['string', 'null'] },
              count: { type: 'integer' },
              exited: { type: 'boolean' },
              last: steps,
              rounds: { type: 'array', items: { type: 'object', properties: { round: { type: 'integer' }, outcome: { type: 'string' }, steps } } },
            },
          };
          break;
        }
        if ('body' in n) break;
        let inner: JsonSchema | undefined;
        if (n.node.type === 'tool') inner = checkTool(n.node.tool, n.node.arguments, n.node.project, 'node.arguments');
        else if (n.node.type === 'script') {
          checkScript(n.node.runtime, n.node.entrypoint, n.id);
          inner = loadSchema(n.node.output_schema, n.id, 'node.output_schema');
        }
        outputSchema = {
          type: 'object',
          properties: { state: inner ?? {}, iterations: { type: 'array', items: inner ?? {} }, count: { type: 'integer' }, exited: { type: 'boolean' } },
        };
        break;
      }
      case 'subworkflow':
        outputSchema = SUBWORKFLOW_OUTPUT_SCHEMA;
        break;
      default:
        outputSchema = undefined;
    }
    outputs.set(id, refSchema ?? outputSchema);

    // Each round would repeat a write, and a rejection partway needs rules of its own. Reads and checkouts can repeat.
    if (loops.origins.has(id)) {
      const tool = toolInfo as PlanNode['tool'];
      if (tool && tool.effect !== 'read') err('loop_body_write', `step '${id}' in a loop calls ${tool.ref}, a write tool. Write after the loop, from what its output says`, id, 'tool');
      for (const t of agentToolsById.get(id) ?? []) {
        if (t.effect !== 'read') err('loop_body_write', `agent '${id}' in a loop holds ${t.ref}, a write tool, which each round could call again. Write after the loop, from what its output says`, id, 'tools');
      }
    }

    const timeout = n.type === 'script' && n.limits?.time ? n.limits.time : n.type === 'approval' && n.expires_in ? n.expires_in : n.timeout;
    let timeoutMs = DEFAULT_TIMEOUTS[n.type];
    if (timeout) {
      try {
        timeoutMs = parseDuration(timeout);
      } catch {
        err('invalid_duration', `invalid timeout '${timeout}'`, n.id, 'timeout');
      }
    }
    planNodes.set(id, {
      id,
      type: n.type,
      deps: [...deps.get(id)!].sort(),
      dataDeps: [...dataDeps.get(id)!].sort(),
      def: n,
      ...(expansion.parts.has(id) ? { inputParts: expansion.parts.get(id)! } : {}),
      outputSchema,
      timeoutMs,
      maxAttempts: n.retry?.max_attempts ?? 3,
      ...(toolInfo ? { tool: toolInfo } : {}),
      ...(routeOf.has(id) ? { route: routeOf.get(id)! } : {}),
      ...(loops.origins.has(id) ? { loop: loops.origins.get(id)! } : {}),
      ...(agentToolsById.has(id) ? { agentTools: agentToolsById.get(id)! } : {}),
    });
  }

  /** The steps a value refers to (refs and CEL), as the dependency pass reads them. */
  function targetsOf(value: Value | undefined): Set<string> {
    const out = new Set<string>();
    for (const site of collectExprs(value, '')) {
      if (site.kind === 'ref') {
        const seg = site.text.split('.');
        if (seg[0] === 'nodes' && seg[1] && byId.has(seg[1])) out.add(seg[1]);
      } else for (const t of referencedNodes(site.text)) if (byId.has(t)) out.add(t);
    }
    return out;
  }

  /**
   * What a bundle couples. Every ref in a bundle is a dependency and a data dependency of every step that uses
   * it, so a step can be skipped because of a value it only takes from a shared context, and one untrusted
   * field taints every step that uses the bundle. Both are legitimate, so they are warnings that say where.
   */
  function contextCoupling(): Diagnostic[] {
    const consumers = [...expansion.parts.keys()];
    // What each consumer depends on without its bundles: depends_on, its condition route, refs in its own values.
    const ownDeps = new Map<string, Set<string>>();
    const ownData = new Map<string, Set<string>>();
    for (const c of consumers) {
      const original = loops.def.nodes.find((x) => x.id === c)!;
      const data = new Set<string>();
      for (const v of Object.values(nodeValues(original))) for (const t of targetsOf(v)) data.add(t);
      ownData.set(c, data);
      ownDeps.set(c, new Set([...(original.depends_on ?? []), ...data, ...(routeOf.has(c) ? [routeOf.get(c)!.condition] : [])]));
    }
    const out = skipCoupling({ consumers, fromBundle: expansion.fromBundle, targets: targetsOf, ownDeps, deps, causes: skipCauses(topoOrder, byId, deps, routeOf), routeOf, byId });

    // Taint again with the edges that exist only because of a bundle removed: a step tainted only through one is named.
    const bundleOnly = new Map<string, Set<string>>();
    for (const c of consumers) {
      const set = new Set<string>();
      for (const k of expansion.fromBundle.get(c) ?? []) for (const t of targetsOf(k.value)) if (!ownData.get(c)!.has(t)) set.add(t);
      bundleOnly.set(c, set);
    }
    const without = analyseTaint(orderedNodes.map((p) => (bundleOnly.has(p.id) ? { ...p, dataDeps: p.dataDeps.filter((d) => !bundleOnly.get(p.id)!.has(d)) } : p)), opts.datasets, eventInputs).report;
    for (const c of consumers) {
      if (!((taint.report.tainted[c] && !without.tainted[c]) || (taint.report.untrusted[c] && !without.untrusted[c]))) continue;
      const via = (expansion.fromBundle.get(c) ?? []).find((k) => [...targetsOf(k.value)].some((t) => bundleOnly.get(c)!.has(t) && taint.report.untrusted[t]));
      const source = via && [...targetsOf(via.value)].find((t) => bundleOnly.get(c)!.has(t) && taint.report.untrusted[t]);
      if (via && source) {
        out.push({
          severity: 'warning',
          code: 'context_taints',
          message: `context '${via.bundle}' key '${via.key}' carries untrusted data from '${source}' (${taint.report.untrusted[source]}), so step '${c}' is ${def.nodes.find((x) => x.id === c)?.type === 'agent' ? 'tainted' : 'untrusted'} and so is every step that uses this context. Keep untrusted values in their own context`,
          node: c,
          path: `input.${via.key}`,
        });
      }
    }
    return out;
  }

  function checkScript(runtime: string, entrypoint: string, nodeId: string) {
    const ext = entrypoint.split('.').pop();
    if (runtime === 'python' && ext !== 'py') err('runtime_mismatch', `python entrypoint must be a .py file: ${entrypoint}`, nodeId, 'entrypoint');
    if (runtime === 'bun' && !['ts', 'js', 'mjs'].includes(ext ?? '')) err('runtime_mismatch', `bun entrypoint must be .ts or .js: ${entrypoint}`, nodeId, 'entrypoint');
    if (opts.pkg && opts.pkg.read(entrypoint) === undefined) err('missing_file', `entrypoint '${entrypoint}' is not in the package`, nodeId, 'entrypoint');
  }

  const orderedNodes = order.order.map((id) => planNodes.get(id)!);
  const taint = analyseTaint(orderedNodes, opts.datasets, eventInputs);
  diags.push(...taint.diagnostics);
  if (expansion.parts.size) diags.push(...contextCoupling());
  for (const n of def.nodes) {
    if (n.type === 'approval' && n.payload === undefined) warn('approval_without_payload', `approval '${n.id}' shows no payload; approvers should see the concrete target and payload`, n.id);
  }

  const errors = diags.filter((d) => d.severity === 'error');
  if (errors.length) return { ok: false, diagnostics: diags };

  const plan: ExecutionPlan = {
    format: 'azhi-plan/1',
    compiler: COMPILER_VERSION,
    workflowId: def.id,
    definitionHash: contentHash(authored),
    ...(opts.pkg ? { packageHash: opts.pkg.hash } : {}),
    ...(def.inputs ? { inputsSchema: def.inputs } : {}),
    config: def.config ?? {},
    ...(def.trigger ? { trigger: def.trigger } : {}),
    nodes: orderedNodes,
    taint: taint.report,
  };
  return { ok: true, diagnostics: diags, plan };
}

/** Agent profiles live in the package: `quality-analyst@1` -> `profiles/quality-analyst@1.yaml`. */
export function profilePath(profile: string): string {
  return `profiles/${profile}.yaml`;
}

function topoSort(ids: string[], deps: Map<string, Set<string>>): { ok: true; order: string[] } | { ok: false; cycle: string[] } {
  const indeg = new Map(ids.map((id) => [id, 0]));
  const children = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const id of ids) {
    for (const d of deps.get(id) ?? []) {
      if (!indeg.has(d)) continue;
      indeg.set(id, indeg.get(id)! + 1);
      children.get(d)!.push(id);
    }
  }
  // Stable: keep definition order among ready nodes.
  const ready = ids.filter((id) => indeg.get(id) === 0);
  const order: string[] = [];
  while (ready.length) {
    const id = ready.shift()!;
    order.push(id);
    for (const c of children.get(id)!) {
      indeg.set(c, indeg.get(c)! - 1);
      if (indeg.get(c) === 0) {
        const pos = ready.findIndex((r) => ids.indexOf(r) > ids.indexOf(c));
        pos === -1 ? ready.push(c) : ready.splice(pos, 0, c);
      }
    }
  }
  if (order.length === ids.length) return { ok: true, order };
  // Report one cycle among the remaining nodes.
  const remaining = new Set(ids.filter((id) => !order.includes(id)));
  const start = [...remaining][0]!;
  const path: string[] = [start];
  let cur = start;
  for (;;) {
    const next = [...(deps.get(cur) ?? [])].find((d) => remaining.has(d))!;
    const at = path.indexOf(next);
    if (at !== -1) return { ok: false, cycle: [...path.slice(at), next].reverse() };
    path.push(next);
    cur = next;
  }
}

function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
