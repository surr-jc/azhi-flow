import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { isArtifactHandle } from '../artifacts/store.js';
import { callTool } from '../gateway/gateway.js';
import { CONTEXT_CEILING_BYTES } from '../gateway/projection.js';
import { canonicalJson, sha256 } from '../lib/hash.js';
import { AzhiError, ErrorClass } from '../lib/errors.js';
import { byteSize } from '../lib/json.js';
import { loadToolRevision } from '../server/catalog.js';
import type { AppContext } from '../server/context.js';
import { packageFile } from '../server/packages.js';
import { opencodeMajorSetting } from '../server/repo-slots.js';
import { localFolderPath } from '../server/local-folders.js';
import { resolveSecret } from '../server/secrets.js';
import { profilePath } from '../compiler/compile.js';
import { WORKSPACE_CHANGE_SCHEMA } from '../compiler/plan.js';
import { CLAUDE_PLAN_ONLY_SDK, EXECUTORS, isClaudePlanToken } from '../executors/capabilities.js';
import { citationIds } from '../runtime/report.js';
import { applyContextBudget, type Withheld } from './context-budget.js';
import { MAX_NO_PROGRESS, MAX_REPAIRS, MAX_REPEATED_FAILURES, missingReceipts } from './limits.js';
import { redactor, writeTranscript, type TranscriptEntry } from './transcript.js';
import { applyModelDefaults, DEFAULT_MAX_OUTPUT_TOKENS, DEFAULT_MAX_TURNS, parseProfile, type AgentProfile, type ModelDefaults } from './profile.js';
import { OPENAI_PRICING_REVISION, openaiCost, openaiRate } from './openai-pricing.js';
import { anthropicProvider, openaiProvider, PROVIDER_DEFAULTS, scriptedProvider, SUBMIT_TOOL, toolName, type Block, type Message, type ModelProvider, type ModelTool, type Usage } from './providers.js';

/**
 * The built-in model agent (spec section 9): a platform-owned tool loop. Each model turn is one
 * activity; the transcript lives in the artifact store between turns, so a crash resumes at the
 * last completed turn. Every tool call goes through the gateway, every turn writes a context
 * manifest and a usage record, and the output is validated against the node's schema.
 */
const ajv = new Ajv2020({ allErrors: true, strict: false });
(addFormats as unknown as (a: Ajv2020) => void)(ajv);

export { MAX_REPAIRS, MAX_REPEATED_FAILURES };

const PLATFORM_RULES = `You are one agent node in an Azhi Flow workflow.
- Numbers in your input come from scripts and tools and are authoritative. Quote them; never recalculate or change them.
- Use only the tools provided. Every call goes through a governed gateway that may refuse it.
- When you are done, call ${SUBMIT_TOOL} exactly once with a result that matches its schema.
- If the evidence is insufficient, say so in your result instead of guessing.
- Cite retrieved excerpts by their chunk id.
- Write free-text string fields (summaries, explanations, designs, findings) in GitHub-flavored Markdown: short paragraphs, lists, tables and code spans where they help. Keep identifiers, enums, URLs, numbers and every other structured field exactly as the schema asks, with no Markdown.`;

export interface ManifestItem {
  kind: 'instructions' | 'profile' | 'output_schema' | 'tool_schema' | 'input' | 'chunk' | 'tool_result' | 'repair';
  source: string;
  reason: string;
  tokens: number;
  content_hash: string;
  content?: string;
}

export interface AgentTool {
  ref: string;
  effect: string;
  safeForTainted: boolean;
  revision?: number;
}

export interface Chunk {
  id: string;
  dataset: string;
  revision: number;
  heading: string;
  text: string;
}

interface Transcript {
  profile: string;
  profilePath: string;
  provider: AgentProfile['model']['provider'];
  model: string;
  messages: Message[];
  system: string;
  tools: ModelTool[];
  toolRefs: Record<string, string>;
  outputSchema: Record<string, unknown>;
  /** The output schema was not an object, so submit_output takes `{ value }`. */
  wrapped: boolean;
  items: ManifestItem[];
  /** Chunk IDs the agent was shown; citing anything else is a contract violation. */
  chunkIds?: string[];
  /** The provider and model chosen for the run, applied to a profile that says `name: default`. */
  modelDefaults?: ModelDefaults;
}

export interface AgentState {
  transcript: string;
  turn: number;
  toolCalls: number;
  /** Sum of reported output tokens; null once any turn's usage is unknown. */
  outputTokens: number | null;
  /** Sum of estimated cost; null when pricing or usage is unknown. */
  cost: number | null;
  repairs: number;
  failures: Record<string, number>;
  /** Successful calls by signature (tool, arguments and result): a repeat means the call made no progress. */
  repeats?: Record<string, number>;
  /** Write tools that returned a receipt (or a mock one in a test run), for `completes_with`. */
  written?: string[];
  /** Input fields a context_budget withheld (hash and size only; the content is not stored again). */
  withheld?: Withheld[];
}

export interface AgentBeginInput {
  runId: string;
  workspaceId: string;
  nodeId: string;
  packageHash: string;
  profile: string;
  outputSchema: Record<string, unknown>;
  tools: AgentTool[];
  input: unknown;
  /** The node's `context_budget`; each limit overrides the server default. */
  contextBudget?: { max_item_bytes?: number; max_input_bytes?: number; on_exceed?: 'fail' | 'withhold' };
  /** Only for a step that uses `context`: where each top-level input key came from (`input` or `context:<name>`). */
  inputParts?: Array<{ key: string; source: string }>;
  /** Upstream nodes the input came from, for the manifest. */
  inputSources: string[];
  chunks?: Chunk[];
  /** Datasets the context builder retrieves from, pinned in the run snapshot. */
  datasets?: Array<{ ref: string; revision: number }>;
  principal?: { userId: string; role: string };
  /** Run-level provider and model for profiles that say `name: default`. */
  modelDefaults?: ModelDefaults;
}

export interface AgentTurnInput {
  runId: string;
  workspaceId: string;
  nodeId: string;
  packageHash: string;
  tools: AgentTool[];
  tainted?: string;
  budget?: { max_output_tokens?: number; max_tool_calls?: number; max_cost_usd?: number };
  /** Test runs: write tools return a mock receipt instead of executing. */
  mockWrites?: boolean;
  /** Write tools the node must have a receipt from before its output is accepted. */
  completesWith?: string[];
  state: AgentState;
}

export interface AgentTurnResult {
  state: AgentState;
  done: boolean;
  output?: unknown;
  usageKnown: boolean;
}

const estimateTokens = (s: string) => Math.ceil(s.length / 4);

function item(kind: ManifestItem['kind'], source: string, reason: string, content: string, storeContent: boolean): ManifestItem {
  return { kind, source, reason, tokens: estimateTokens(content), content_hash: `sha256:${sha256(content)}`, ...(storeContent ? { content } : {}) };
}

async function loadProfile(ctx: AppContext, workspaceId: string, packageHash: string, profile: string, defaults?: ModelDefaults | null): Promise<{ path: string; profile: AgentProfile; text: string }> {
  const path = profilePath(profile);
  const text = (await packageFile(ctx, workspaceId, packageHash, path)).toString('utf8');
  return { path, profile: applyModelDefaults(parseProfile(text, path), defaults), text };
}

export function resolveModelName(ctx: AppContext, profile: AgentProfile): string {
  if (profile.model.provider === 'scripted') return 'scripted';
  const name = profile.model.name ?? 'default';
  if (name !== 'default') return name;
  const d = PROVIDER_DEFAULTS[profile.model.provider];
  const model = d.model(ctx.settings);
  if (!model) throw new AzhiError(ErrorClass.unsupportedCapability, `the profile uses the default ${profile.model.provider} model but ${d.modelEnv} is not set on the server`);
  return model;
}

async function providerFor(ctx: AppContext, workspaceId: string, profile: AgentProfile): Promise<ModelProvider> {
  if (profile.model.provider === 'scripted') return scriptedProvider(profile.script ?? []);
  const provider = profile.model.provider;
  if (provider === 'github-copilot') throw new AzhiError(ErrorClass.unsupportedCapability, 'GitHub Copilot models run through OpenCode: give this step executor: opencode');
  if (provider === 'openai-chatgpt') throw new AzhiError(ErrorClass.unsupportedCapability, 'ChatGPT plan models run through OpenCode: give this step executor: opencode');
  const d = PROVIDER_DEFAULTS[provider];
  const credential = profile.model.credential ?? d.credential;
  const key = await resolveSecret(ctx, workspaceId, credential);
  if (!key) throw new AzhiError(ErrorClass.authorization, `credential '${credential}' for the ${provider} provider is not set`);
  if (provider === 'anthropic' && isClaudePlanToken(key.value)) throw new AzhiError(ErrorClass.unsupportedCapability, CLAUDE_PLAN_ONLY_SDK);
  const make = provider === 'openai' ? openaiProvider : anthropicProvider;
  return make({ apiUrl: d.apiUrl(ctx.settings), apiKey: key.value });
}

/** Replaces artifact handles and deferred refs in the agent input with their content. */
export function materialise(ctx: AppContext, v: unknown): unknown {
  if (Array.isArray(v)) return v.map((x) => materialise(ctx, x));
  if (!v || typeof v !== 'object') return v;
  const o = v as Record<string, any>;
  if (isArtifactHandle(o)) return JSON.parse(ctx.artifacts.get(o.$artifact.hash)?.toString('utf8') ?? 'null');
  if (o.$artifact_path && Object.keys(o).length === 1) {
    let cur: any = JSON.parse(ctx.artifacts.get(o.$artifact_path.hash)?.toString('utf8') ?? 'null');
    for (const seg of o.$artifact_path.path as string[]) cur = cur?.[seg];
    return cur;
  }
  return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, materialise(ctx, x)]));
}

function saveTranscript(ctx: AppContext, t: Transcript): string {
  return ctx.artifacts.put(JSON.stringify(t)).hash;
}

function loadTranscript(ctx: AppContext, hash: string): Transcript {
  const b = ctx.artifacts.get(hash);
  if (!b) throw new AzhiError(ErrorClass.internal, `agent transcript ${hash} is missing from the artifact store`);
  return JSON.parse(b.toString('utf8'));
}

/** Assembles the context (stable parts first, for prefix caching) and the first manifest items. */
export async function agentBegin(ctx: AppContext, i: AgentBeginInput, opts: { transcript?: boolean } = {}): Promise<AgentState> {
  const store = ctx.settings.storeContextContent;
  const { path, profile } = await loadProfile(ctx, i.workspaceId, i.packageHash, i.profile, i.modelDefaults);
  const model = resolveModelName(ctx, profile);
  const items: ManifestItem[] = [item('instructions', 'platform', 'always included', PLATFORM_RULES, store), item('profile', path, `agent profile ${i.profile}`, profile.instructions, store)];

  const wrapped = i.outputSchema.type !== 'object';
  const submitSchema = wrapped ? { type: 'object', properties: { value: i.outputSchema }, required: ['value'] } : i.outputSchema;
  const tools: ModelTool[] = [];
  const toolRefs: Record<string, string> = {};
  for (const t of i.tools) {
    const spec = await loadToolRevision(ctx, i.workspaceId, t.ref, t.revision);
    if (!spec) throw new AzhiError(ErrorClass.unsupportedCapability, `agent tool ${t.ref} is not registered`);
    const mt: ModelTool = { name: toolName(t.ref), description: `${spec.description} (effect: ${spec.effect})`, input_schema: spec.input_schema as Record<string, unknown> };
    tools.push(mt);
    toolRefs[mt.name] = t.ref;
    items.push(item('tool_schema', `${t.ref}${t.revision ? ` revision ${t.revision}` : ''}`, 'allowlisted for this node', JSON.stringify(mt), store));
  }
  const submit: ModelTool = { name: SUBMIT_TOOL, description: 'Return the final result of this node. Call exactly once.', input_schema: submitSchema };
  tools.push(submit);
  items.push(item('output_schema', `node ${i.nodeId}`, 'output contract, validated by the platform', JSON.stringify(submitSchema), store));

  const materialised = materialise(ctx, i.input);
  // Sized after materialise: artifact handles and deferred refs are content by now.
  const { input, withheld } = applyContextBudget(
    materialised,
    {
      maxItemBytes: i.contextBudget?.max_item_bytes ?? ctx.settings.contextBudget.maxItemBytes,
      maxInputBytes: i.contextBudget?.max_input_bytes ?? ctx.settings.contextBudget.maxInputBytes,
      onExceed: i.contextBudget?.on_exceed ?? 'fail',
    },
    i.nodeId,
  );
  const inputText = `Input:\n\`\`\`json\n${JSON.stringify(input ?? null, null, 2)}\n\`\`\``;
  const fields = i.inputParts && input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : undefined;
  if (fields && i.inputParts) {
    // One item per field, so the manifest says which values came from a shared context. A withheld field has its own item below.
    const gone = new Set(withheld.map((w) => w.key));
    for (const p of i.inputParts) {
      if (gone.has(p.key) || !(p.key in fields)) continue;
      items.push(item('input', `${p.source}.${p.key}`, p.source === 'input' ? `node input field '${p.key}'` : `node input field '${p.key}', from ${p.source.replace(':', " '")}'`, JSON.stringify(fields[p.key] ?? null), store));
    }
  } else {
    items.push(item('input', i.inputSources.length ? i.inputSources.map((s) => `nodes.${s}`).join(', ') : 'inputs', 'node input', inputText, store));
  }
  for (const w of withheld) {
    items.push({ kind: 'input', source: `input.${w.key}`, reason: `withheld by context_budget (${w.bytes} bytes); the agent cannot read it`, tokens: 0, content_hash: `sha256:${w.sha256}` });
  }
  let user = inputText;
  if (i.chunks?.length) {
    const excerpts = i.chunks.map((c) => `[${c.id}] ${c.heading ? `${c.heading}: ` : ''}${c.text}`);
    for (const [n, c] of i.chunks.entries()) items.push(item('chunk', `${c.dataset}@${c.revision} ${c.id}`, `retrieved for the node input (rank ${n + 1})`, excerpts[n]!, store));
    user += `\n\nRetrieved excerpts (cite by id):\n${excerpts.join('\n\n')}`;
  }

  const t: Transcript = {
    profile: i.profile,
    profilePath: path,
    provider: profile.model.provider,
    model,
    system: `${PLATFORM_RULES}\n\n${profile.instructions}`,
    tools,
    toolRefs,
    outputSchema: i.outputSchema,
    wrapped,
    messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
    items,
    chunkIds: (i.chunks ?? []).map((c) => c.id),
    ...(i.modelDefaults?.provider ? { modelDefaults: i.modelDefaults } : {}),
  };
  // A harness step records its own transcript (its harness rewrites the prompt), so only the model agent's goes here.
  if (opts.transcript !== false) await showTranscript(ctx, i, [
    { id: 'system', kind: 'system', text: t.system, at: Date.now() },
    { id: 'u0', kind: 'user', text: user, at: Date.now() },
  ]);
  return { transcript: saveTranscript(ctx, t), turn: 0, toolCalls: 0, outputTokens: 0, cost: 0, repairs: 0, failures: {}, ...(withheld.length ? { withheld } : {}) };
}

/** One model turn: call the model, run its tool calls through the gateway, validate output. */
export async function agentTurn(ctx: AppContext, i: AgentTurnInput, opts: { fence: number; signal?: AbortSignal }): Promise<AgentTurnResult> {
  const store = ctx.settings.storeContextContent;
  const t = loadTranscript(ctx, i.state.transcript);
  const { profile } = await loadProfile(ctx, i.workspaceId, i.packageHash, t.profile, t.modelDefaults);
  const turn = i.state.turn + 1;
  const maxTurns = profile.max_turns ?? DEFAULT_MAX_TURNS;
  if (turn > maxTurns) throw new AzhiError(ErrorClass.contractViolation, `the agent produced no valid output within ${maxTurns} turns`);

  const remaining = i.budget?.max_output_tokens !== undefined && i.state.outputTokens !== null ? i.budget.max_output_tokens - i.state.outputTokens : undefined;
  const maxTokens = Math.max(1, Math.min(profile.max_output_tokens ?? DEFAULT_MAX_OUTPUT_TOKENS, remaining ?? Infinity));
  const provider = await providerFor(ctx, i.workspaceId, profile);
  const res = await provider.complete({ model: t.model, system: t.system, messages: t.messages, tools: t.tools, maxTokens, temperature: profile.temperature, signal: opts.signal });

  // Usage and cost: unknown stays null, cost is estimated only from declared pricing.
  const usageKnown = res.usage.input_tokens !== null && res.usage.output_tokens !== null;
  // OpenAI turns fall back to the built-in / configured OpenAI rates when the profile declares none.
  const oa = profile.model.provider === 'openai' ? openaiRate(t.model, profile.pricing, ctx.settings) : undefined;
  const cost = oa ? openaiCost(res.usage, oa.rate) : estimateCost(res.usage, profile.pricing);
  const pricingRevision = oa && !profile.pricing?.revision ? (oa.source === 'configured' ? 'configured rate' : oa.source === 'builtin' ? OPENAI_PRICING_REVISION : 'unversioned') : (profile.pricing?.revision ?? 'unversioned');
  await ctx.pool.query(
    `INSERT INTO usage_records(workspace_id, run_id, node_id, attempt, turn, executor, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, cost, currency, cost_label, pricing_revision)
     VALUES ($1,$2,$3,1,$4,'model-agent',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (run_id, node_id, attempt, turn) DO UPDATE SET input_tokens=EXCLUDED.input_tokens, output_tokens=EXCLUDED.output_tokens,
       cache_read_tokens=EXCLUDED.cache_read_tokens, cache_write_tokens=EXCLUDED.cache_write_tokens, cost=EXCLUDED.cost, cost_label=EXCLUDED.cost_label, at=now()`,
    [
      i.workspaceId,
      i.runId,
      i.nodeId,
      turn,
      provider.id,
      res.model,
      res.usage.input_tokens,
      res.usage.output_tokens,
      res.usage.cache_read_tokens,
      res.usage.cache_write_tokens,
      res.usage.reasoning_tokens,
      cost,
      cost === null ? null : (profile.pricing?.currency ?? 'USD'),
      cost === null ? 'unavailable' : 'estimated',
      cost === null ? null : pricingRevision,
    ],
  );
  const estimated = t.items.reduce((n, x) => n + x.tokens, 0);
  await ctx.pool.query(
    `INSERT INTO context_manifests(workspace_id, run_id, node_id, attempt, turn, tainted, items, total_tokens, token_source) VALUES ($1,$2,$3,1,$4,$5,$6,$7,$8)
     ON CONFLICT (run_id, node_id, attempt, turn) DO UPDATE SET items=EXCLUDED.items, total_tokens=EXCLUDED.total_tokens, token_source=EXCLUDED.token_source`,
    [i.workspaceId, i.runId, i.nodeId, turn, Boolean(i.tainted), JSON.stringify(t.items), res.usage.input_tokens ?? estimated, res.usage.input_tokens === null ? 'estimated' : 'reported'],
  );

  const state: AgentState = {
    ...i.state,
    turn,
    outputTokens: i.state.outputTokens === null || res.usage.output_tokens === null ? null : i.state.outputTokens + res.usage.output_tokens,
    cost: i.state.cost === null || cost === null ? null : i.state.cost + cost,
    failures: { ...i.state.failures },
    repeats: { ...i.state.repeats },
    written: [...(i.state.written ?? [])],
  };
  if (i.budget?.max_output_tokens !== undefined && state.outputTokens !== null && state.outputTokens > i.budget.max_output_tokens) {
    throw new AzhiError(ErrorClass.budgetExceeded, `output tokens ${state.outputTokens} exceed the budget of ${i.budget.max_output_tokens}`);
  }
  if (i.budget?.max_cost_usd !== undefined && state.cost !== null && state.cost > i.budget.max_cost_usd) {
    throw new AzhiError(ErrorClass.budgetExceeded, `estimated cost ${state.cost.toFixed(4)} exceeds the budget of ${i.budget.max_cost_usd}`);
  }

  t.messages.push({ role: 'assistant', content: res.content });
  const shown = new Map<string, TranscriptEntry>();
  const said: TranscriptEntry[] = res.content.flatMap((b, n): TranscriptEntry[] => {
    if (b.type === 'text' && b.text) return [{ id: `t${turn}-${n}`, kind: 'assistant', text: b.text, model: res.model, at: Date.now() }];
    if (b.type !== 'tool_use') return [];
    const e: TranscriptEntry = { id: `tool-${turn}-${b.id}`, kind: 'tool', tool: b.name, status: 'running', input: b.input, at: Date.now() };
    shown.set(b.id, e);
    return [e];
  });
  said.push({ id: `step-${turn}`, kind: 'step', model: res.model, tokens: { input: res.usage.input_tokens ?? undefined, output: res.usage.output_tokens ?? undefined, cache_read: res.usage.cache_read_tokens ?? undefined, cache_write: res.usage.cache_write_tokens ?? undefined, reasoning: res.usage.reasoning_tokens ?? undefined }, at: Date.now() });
  await showTranscript(ctx, i, said);
  const results: Block[] = [];
  let output: unknown;
  let done = false;
  const toolUses = res.content.filter((b): b is Extract<Block, { type: 'tool_use' }> => b.type === 'tool_use');
  for (const [n, call] of toolUses.entries()) {
    if (call.name === SUBMIT_TOOL) {
      const value = t.wrapped ? (call.input as { value?: unknown }).value : call.input;
      const validate = ajv.compile(t.outputSchema);
      const unknownCitations = citationIds(value).filter((id) => !(t.chunkIds ?? []).includes(id));
      if (validate(value) && unknownCitations.length) {
        state.repairs++;
        if (state.repairs > MAX_REPAIRS) throw new AzhiError(ErrorClass.contractViolation, `output cites excerpts it was not given: ${unknownCitations.join(', ')}`);
        const feedback = JSON.stringify({ error: 'contract_violation', message: `cite only the excerpt ids you were given; unknown: ${unknownCitations.join(', ')}` });
        results.push({ type: 'tool_result', tool_use_id: call.id, content: feedback, is_error: true });
        t.items.push(item('repair', 'platform', `output cited unknown excerpts (repair ${state.repairs} of ${MAX_REPAIRS})`, feedback, store));
        continue;
      }
      const missing = validate(value) ? missingReceipts(i.completesWith, state.written) : [];
      if (missing.length) {
        // The node may only report done once the write it exists for has a receipt (mode 6 in docs/failure-modes.md).
        state.repairs++;
        if (state.repairs > MAX_REPAIRS) throw new AzhiError(ErrorClass.contractViolation, `output submitted without a receipt from ${missing.join(', ')}`);
        const feedback = JSON.stringify({ error: 'contract_violation', message: `call ${missing.join(', ')} successfully before submitting your result` });
        results.push({ type: 'tool_result', tool_use_id: call.id, content: feedback, is_error: true });
        t.items.push(item('repair', 'platform', `output submitted without a receipt (repair ${state.repairs} of ${MAX_REPAIRS})`, feedback, store));
        continue;
      }
      if (validate(value)) {
        output = value;
        done = true;
        results.push({ type: 'tool_result', tool_use_id: call.id, content: 'accepted' });
        continue;
      }
      state.repairs++;
      if (state.repairs > MAX_REPAIRS) throw new AzhiError(ErrorClass.contractViolation, `output still invalid after ${MAX_REPAIRS} repair attempts: ${ajv.errorsText(validate.errors)}`);
      const feedback = JSON.stringify({ error: 'contract_violation', failed_fields: (validate.errors ?? []).map((e) => ({ path: e.instancePath || '/', message: e.message })) });
      results.push({ type: 'tool_result', tool_use_id: call.id, content: feedback, is_error: true });
      t.items.push(item('repair', 'platform', `output failed validation (repair ${state.repairs} of ${MAX_REPAIRS})`, feedback, store));
      continue;
    }

    const ref = t.toolRefs[call.name];
    const tool = i.tools.find((x) => x.ref === ref);
    let content: string;
    let isError = false;
    state.toolCalls++;
    if (i.budget?.max_tool_calls !== undefined && state.toolCalls > i.budget.max_tool_calls) {
      throw new AzhiError(ErrorClass.budgetExceeded, `tool calls exceed the budget of ${i.budget.max_tool_calls}`);
    }
    if (!ref || !tool) {
      content = JSON.stringify({ error: 'authorization', message: `tool ${call.name} is not allowed for this node` });
      isError = true;
    } else if (i.tainted && tool.effect !== 'read' && !tool.safeForTainted) {
      // ADR-10: the gateway refuses writes from a tainted agent unless the tool is marked safe.
      content = JSON.stringify({ error: 'authorization', message: `refused: this agent's context is tainted (${i.tainted}) and ${ref} is a ${tool.effect} tool not marked safe_for_tainted` });
      isError = true;
      await ctx.pool.query(`INSERT INTO run_events(workspace_id, run_id, kind, node_id, data) VALUES ($1,$2,'gateway.refused',$3,$4)`, [
        i.workspaceId,
        i.runId,
        i.nodeId,
        JSON.stringify({ tool: ref, reason: 'tainted_write' }),
      ]);
    } else if (i.mockWrites && tool.effect !== 'read') {
      content = JSON.stringify({ mocked: true, tool: ref, args: call.input });
      if (!state.written!.includes(ref)) state.written!.push(ref);
    } else {
      try {
        const r = await callTool(ctx, {
          workspaceId: i.workspaceId,
          runId: i.runId,
          nodeId: i.nodeId,
          attempt: opts.fence,
          tool: ref,
          revision: tool.revision,
          args: call.input,
          allowed: i.tools.map((x) => x.ref),
          ordinal: turn * 100 + n,
        });
        content = contextSafe(r.output, r.observation.artifact);
        if (tool.effect !== 'read' && !state.written!.includes(ref)) state.written!.push(ref);
      } catch (err) {
        if (!(err instanceof AzhiError)) throw err;
        if (err.errorClass === ErrorClass.transient) throw err;
        content = JSON.stringify({ error: err.errorClass, message: err.message, ...(err.details?.failed_fields ? { failed_fields: err.details.failed_fields } : {}) });
        isError = true;
      }
    }
    if (isError) {
      const signature = sha256(canonicalJson({ tool: call.name, args: call.input, error: JSON.parse(content).error }));
      state.failures[signature] = (state.failures[signature] ?? 0) + 1;
      if (state.failures[signature]! > MAX_REPEATED_FAILURES) {
        throw new AzhiError(ErrorClass.contractViolation, `the agent repeated a failing call to ${ref ?? call.name} after ${MAX_REPEATED_FAILURES} correction attempts: ${content}`);
      }
    } else {
      // The same call with the same result changes nothing: stop a loop that has stopped making progress.
      const signature = sha256(canonicalJson({ tool: call.name, args: call.input, result: content }));
      state.repeats![signature] = (state.repeats![signature] ?? 0) + 1;
      if (state.repeats![signature]! > MAX_NO_PROGRESS) {
        throw new AzhiError(ErrorClass.budgetExceeded, `no progress: the agent repeated the same call to ${ref ?? call.name} with the same result ${MAX_NO_PROGRESS + 1} times`, { reason: 'no_progress' });
      }
    }
    results.push({ type: 'tool_result', tool_use_id: call.id, content, ...(isError ? { is_error: true } : {}) });
    t.items.push(item('tool_result', ref ?? call.name, isError ? 'tool call failed' : 'tool call result', content, store));
  }

  if (!done && toolUses.length === 0) {
    state.repairs++;
    if (state.repairs > MAX_REPAIRS) throw new AzhiError(ErrorClass.contractViolation, `the agent did not call ${SUBMIT_TOOL} after ${MAX_REPAIRS} reminders`);
    const reminder = `Return your result by calling ${SUBMIT_TOOL}.`;
    results.push({ type: 'text', text: reminder });
    t.items.push(item('repair', 'platform', 'no output submitted', reminder, store));
  }
  if (!done) t.messages.push({ role: 'user', content: results });
  await showTranscript(
    ctx,
    i,
    results.flatMap((b, n): TranscriptEntry[] => {
      if (b.type === 'text') return [{ id: `u${turn}-${n}`, kind: 'user', text: b.text, at: Date.now() }];
      if (b.type !== 'tool_result') return [];
      const e = shown.get(b.tool_use_id);
      return e ? [{ ...e, status: b.is_error ? 'error' : 'completed', ...(b.is_error ? { error: b.content } : { output: b.content }) }] : [];
    }),
  );
  state.transcript = saveTranscript(ctx, t);
  return { state, done, ...(done ? { output } : {}), usageKnown };
}

/** Adds entries to the step's transcript for the run page; never fails the turn. */
async function showTranscript(ctx: AppContext, i: { workspaceId: string; runId: string; nodeId: string }, entries: TranscriptEntry[]) {
  if (!ctx.settings.agentTranscripts || !entries.length) return;
  try {
    await writeTranscript(ctx.pool, { workspaceId: i.workspaceId, runId: i.runId, nodeId: i.nodeId, attempt: 1 }, entries, redactor([]));
  } catch {
    /* the transcript is a view; the turn's own records are what count */
  }
}

/** Tool output for agent context: within the 8 KiB ceiling, or a summary plus the artifact handle. */
function contextSafe(output: unknown, artifact: string): string {
  const text = JSON.stringify(output);
  if (byteSize(output) <= CONTEXT_CEILING_BYTES) return text;
  const shape = Array.isArray(output) ? { items: output.length } : output && typeof output === 'object' ? { fields: Object.keys(output as object) } : {};
  return JSON.stringify({ note: `output is ${byteSize(output)} bytes, above the ${CONTEXT_CEILING_BYTES}-byte context ceiling; not included`, artifact, ...shape });
}

export function estimateCost(u: Usage, pricing: AgentProfile['pricing']): number | null {
  if (!pricing || u.input_tokens === null || u.output_tokens === null) return null;
  const per = (n: number | null, price: number | undefined) => ((n ?? 0) * (price ?? 0)) / 1_000_000;
  return per(u.input_tokens, pricing.input_per_mtok) + per(u.output_tokens, pricing.output_per_mtok) + per(u.cache_read_tokens, pricing.cache_read_per_mtok) + per(u.cache_write_tokens, pricing.cache_write_per_mtok);
}

/** Where a continuing step's change comes from: a ref into this run's stored outputs, or (test runs) a fixture value. */
export type WorkspaceFrom = { ref: string } | { value: unknown; producer: string };

const changeValidator = ajv.compile({ ...WORKSPACE_CHANGE_SCHEMA, required: ['repo', 'base_sha', 'files'] });

/**
 * Finds the change a step continues from, in the stored output of the step that made it (never in
 * workflow history: a change carries up to 1 MB of file contents), checks it, and keeps the part the
 * worker needs as an artifact it fetches with its run token.
 */
async function loadContinuation(ctx: AppContext, i: { runId: string; workspaceId: string }, from: WorkspaceFrom, repo: string) {
  let producer: string;
  let value: unknown;
  if ('value' in from) {
    producer = from.producer;
    value = materialise(ctx, from.value);
  } else {
    const seg = from.ref.split('.');
    if (seg[0] !== 'nodes' || seg[2] !== 'output' || !seg[1]) throw new AzhiError(ErrorClass.invalidInput, `workspace.from '${from.ref}' is not a ref to a step's output`);
    producer = seg[1];
    const row = (await ctx.pool.query(`SELECT output FROM node_attempts WHERE run_id=$1 AND workspace_id=$2 AND node_id=$3 AND state='succeeded' ORDER BY attempt DESC LIMIT 1`, [i.runId, i.workspaceId, producer])).rows[0] as { output: unknown } | undefined;
    if (!row) throw new AzhiError(ErrorClass.invalidInput, `workspace.from '${from.ref}': step '${producer}' has no output in this run (it did not run, or was skipped), so there is no change to continue from`);
    value = materialise(ctx, row.output);
    for (const k of seg.slice(3)) value = materialise(ctx, (value as Record<string, unknown> | null | undefined)?.[k]);
  }
  if (!changeValidator(value)) {
    throw new AzhiError(ErrorClass.invalidInput, `workspace.from: the output of '${producer}' is not a workspace change (${ajv.errorsText(changeValidator.errors, { dataVar: 'change' })}); point it at the 'workspace' field of the step that made the change`);
  }
  const change = value as { repo: string; base_sha: string; files: Array<{ path: string; status: string; mode: string; content?: string; encoding?: string }> };
  if (change.repo.toLowerCase() !== repo.toLowerCase()) throw new AzhiError(ErrorClass.invalidInput, `workspace.from: the change in '${producer}' is for ${change.repo}, but this step works in ${repo}`);
  const files = change.files.map((f) => ({ path: f.path, status: f.status, mode: f.mode, ...(f.content !== undefined ? { content: f.content } : {}), ...(f.encoding ? { encoding: f.encoding } : {}) }));
  const a = ctx.artifacts.put(JSON.stringify({ baseSha: change.base_sha, files }));
  // Awaited, unlike asArtifact: the worker asks for it as soon as this activity returns.
  await ctx.pool.query(`INSERT INTO artifacts(workspace_id, hash, size, media_type) VALUES ($1,$2,$3,'application/json') ON CONFLICT DO NOTHING`, [i.workspaceId, a.hash, a.size]);
  return { producer, artifact: a.hash, baseSha: change.base_sha, files: change.files.map((f) => f.path) };
}

/**
 * Harness executors get the same context the model agent would: platform rules and profile as
 * the system prompt, the input and retrieved excerpts as the prompt, the node's gateway tools.
 * The manifest adds one item for what the harness owns and Azhi cannot see.
 */
export async function harnessPrepare(ctx: AppContext, i: AgentBeginInput & { workspace?: { repo: string; ref: string; baseRef?: string; mode?: 'read' | 'write'; local?: string }; workspaceFrom?: WorkspaceFrom }, executor: string) {
  // A local folder is named by the workflow; its path comes from the workspace's registry, here, and nowhere else.
  const localPath = i.workspace?.local ? await localFolderPath(ctx, i.workspaceId, i.workspace.local) : undefined;
  if (i.workspace?.local && !localPath) throw new AzhiError(ErrorClass.invalidInput, `local folder '${i.workspace.local}' is not registered in this workspace; an admin adds it on the Workers page`);
  const state = await agentBegin(ctx, i, { transcript: false });
  const continuation = i.workspaceFrom && i.workspace ? await loadContinuation(ctx, i, i.workspaceFrom, i.workspace.repo) : undefined;
  if (i.workspaceFrom && !i.workspace) throw new AzhiError(ErrorClass.invalidInput, 'workspace.from needs a workspace');
  const t = loadTranscript(ctx, state.transcript);
  const { profile } = await loadProfile(ctx, i.workspaceId, i.packageHash, i.profile, i.modelDefaults);
  // The run plan marks providers an adapter cannot drive as unsupported; this is the same check at run time.
  const provider = profile.model.provider;
  if (provider === 'scripted' || !EXECUTORS[executor]?.providers.includes(provider)) {
    throw new AzhiError(ErrorClass.unsupportedCapability, `the ${executor} executor needs a ${EXECUTORS[executor]?.providers.join(' or ') ?? 'supported'} profile, not ${provider}`);
  }
  const items = [
    ...t.items,
    { kind: 'instructions' as const, source: executor, reason: 'harness-owned system prompt, built-in tool schemas and compaction; not observable', tokens: 0, content_hash: 'unobservable' },
  ];
  const oc = executor === 'opencode' ? profile.harness?.opencode : undefined;
  if (oc) {
    const files = [oc.agent, oc.command, ...(oc.skills ?? []).map((d) => `${d.replace(/\/$/, '')}/SKILL.md`)].filter((f): f is string => Boolean(f));
    const content = (await Promise.all(files.map(async (f) => `${f}\n${(await packageFile(ctx, i.workspaceId, i.packageHash, f)).toString('utf8')}`))).join('\n');
    items.push({ kind: 'instructions', source: `package: ${files.join(', ')}`, reason: 'OpenCode agent prompt, command template and skills (a skill enters the context only when the agent loads it)', tokens: estimateTokens(content), content_hash: `sha256:${sha256(content)}` });
  }
  if (i.workspace?.local) {
    items.push({ kind: 'input', source: `local folder ${i.workspace.local}@${i.workspace.ref}`, reason: "a git worktree of a folder on the worker's machine; the files the agent reads are untrusted and not observable here", tokens: 0, content_hash: 'unobservable' });
  } else if (i.workspace) {
    items.push({ kind: 'input', source: `workspace ${i.workspace.repo}@${i.workspace.ref}${i.workspace.baseRef ? ` (base ${i.workspace.baseRef})` : ''}`, reason: 'cloned on the worker; the files the agent reads are untrusted and not observable here', tokens: 0, content_hash: 'unobservable' });
  }
  // Tells a continued agent what its checkout already holds; skills written for a fresh base would otherwise redo the change.
  let note = '';
  if (continuation) {
    const shown = continuation.files.slice(0, 12).map((p) => (p.length > 120 ? `${p.slice(0, 120)}...` : p));
    const more = continuation.files.length - shown.length;
    // File names are written by an agent: listed as quoted data, never as instructions.
    const names = `${JSON.stringify(shown)}${more > 0 ? ` and ${more} more` : ''}`;
    note =
      i.workspace?.mode === 'write'
        ? `\n\nYour checkout already contains the change made by step ${continuation.producer} (${continuation.files.length} files, names given as data: ${names}). Build on it; do not apply it again.`
        : `\n\nYour checkout contains the change made by step ${continuation.producer} (${continuation.files.length} files, names given as data: ${names}), committed on top of the base commit, so its files are in the checkout and a diff against refs/azhi/base shows them. Inspect the files in the checkout.`;
    items.push({ kind: 'input', source: `workspace continuation from nodes.${continuation.producer}`, reason: `the checkout starts from this earlier change (${continuation.files.length} files, base ${continuation.baseSha.slice(0, 12)}); its files are untrusted and not observable here`, tokens: 0, content_hash: `sha256:${continuation.artifact.replace(/^sha256:/, '')}` });
  }
  await ctx.pool.query(
    `INSERT INTO context_manifests(workspace_id, run_id, node_id, attempt, turn, tainted, items, total_tokens, token_source) VALUES ($1,$2,$3,1,1,$4,$5,NULL,'estimated')
     ON CONFLICT (run_id, node_id, attempt, turn) DO UPDATE SET items=EXCLUDED.items`,
    [i.workspaceId, i.runId, i.nodeId, false, JSON.stringify(items)],
  );
  const first = t.messages[0]!.content[0];
  const opencodeMajor = executor === 'opencode' ? await opencodeMajorSetting(ctx, i.workspaceId) : null;
  return {
    system: t.system,
    prompt: `${first && first.type === 'text' ? first.text : ''}${note}`,
    withheld: state.withheld ?? [],
    ...(continuation ? { continuation: { artifact: continuation.artifact, baseSha: continuation.baseSha, files: continuation.files.length } } : {}),
    ...(i.workspace?.local && localPath ? { localFolder: { name: i.workspace.local, path: localPath } } : {}),
    tools: t.tools.filter((x) => x.name !== SUBMIT_TOOL).map((x) => ({ name: x.name, ref: t.toolRefs[x.name]!, description: x.description, input_schema: x.input_schema })),
    outputSchema: t.outputSchema,
    model: t.model,
    credential: profile.model.credential ?? PROVIDER_DEFAULTS[provider].credential,
    providerUrl: PROVIDER_DEFAULTS[provider].apiUrl(ctx.settings),
    provider,
    ...(executor === 'opencode' && opencodeMajor ? { opencodeMajor } : {}),
    ...(provider === 'github-copilot' && ctx.settings.copilotApiUrl ? { endpointModels: [...new Set([ctx.settings.copilotModel, ...ctx.settings.copilotEndpointModels, ...(i.modelDefaults?.name ? [t.model] : [])])] } : {}),
  };
}

export { loadProfile };
