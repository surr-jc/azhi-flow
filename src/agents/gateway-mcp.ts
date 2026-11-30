import { readFileSync, writeFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { canonicalJson, sha256 } from '../lib/hash.js';
import { ApiClient } from '../worker/api-client.js';
import { MAX_NO_PROGRESS, MAX_REPAIRS, MAX_REPEATED_FAILURES, missingReceipts } from './limits.js';
import { SUBMIT_TOOL } from './providers.js';

/**
 * The gateway bridged to a harness as a stdio MCP server (spec section 9: harnesses reach the
 * gateway as an MCP server). It holds only a run-scoped token: every tool call goes through
 * POST /v1/gateway/call, where authorisation, the ledger and the taint rule apply. It also
 * offers `submit_output`, validates the result against the node's output schema, and keeps a
 * small state file the adapter reads afterwards (output, tool calls, repairs, failures).
 *
 * Configured by the adapter through environment variables, never by the package.
 */
export interface BridgeTool {
  name: string;
  ref: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface BridgeState {
  output?: unknown;
  toolCalls: number;
  repairs: number;
  failures: Record<string, number>;
  /** Successful calls by signature (tool, arguments and result): a repeat means no progress. */
  repeats?: Record<string, number>;
  /** Set when the bridge stops the node: budget, repeated failures or repairs exhausted. */
  stopped?: { class: string; message: string };
  calls: Array<{ tool: string; ok: boolean; write?: boolean }>;
}

export async function runGatewayBridge(env: NodeJS.ProcessEnv = process.env) {
  const tools = JSON.parse(env.AZHI_BRIDGE_TOOLS ?? '[]') as BridgeTool[];
  const outputSchema = JSON.parse(env.AZHI_BRIDGE_OUTPUT_SCHEMA ?? '{"type":"object"}') as Record<string, unknown>;
  const stateFile = env.AZHI_BRIDGE_STATE!;
  const maxToolCalls = env.AZHI_BRIDGE_MAX_TOOL_CALLS ? Number(env.AZHI_BRIDGE_MAX_TOOL_CALLS) : undefined;
  const completesWith = JSON.parse(env.AZHI_BRIDGE_COMPLETES_WITH ?? '[]') as string[];
  const api = new ApiClient(env.AZHI_URL!, env.AZHI_RUN_TOKEN!);
  const wrapped = outputSchema.type !== 'object';
  const submitSchema = wrapped ? { type: 'object', properties: { value: outputSchema }, required: ['value'] } : outputSchema;
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(outputSchema);

  const load = (): BridgeState => {
    try {
      return JSON.parse(readFileSync(stateFile, 'utf8'));
    } catch {
      return { toolCalls: 0, repairs: 0, failures: {}, calls: [] };
    }
  };
  const save = (s: BridgeState) => writeFileSync(stateFile, JSON.stringify(s));
  save(load());

  const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], ...(isError ? { isError: true } : {}) });
  // A harness that checks arguments itself would reject a bad call before the repair below could see it.
  const advertised = env.AZHI_BRIDGE_LOOSE_SUBMIT ? looseSubmitSchema(submitSchema) : submitSchema;
  const server = new Server({ name: 'azhi', version: '0.1.0' }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      ...tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.input_schema as { type: 'object' } })),
      { name: SUBMIT_TOOL, description: 'Return the final result of this node. Call exactly once.', inputSchema: advertised as { type: 'object' } },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const s = load();
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    if (s.stopped) return text(`stopped: ${s.stopped.message}`, true);

    if (req.params.name === SUBMIT_TOOL) {
      let value = wrapped ? args.value : args;
      // Some models write the call's own markup inside a string argument; recover what they meant.
      if (!validate(value)) {
        const fixed = salvageLeakedParameters(value);
        if (fixed && validate(fixed)) value = fixed;
      }
      const missing = validate(value) ? missingReceipts(completesWith, s.calls.filter((c) => c.ok && c.write).map((c) => c.tool)) : [];
      if (missing.length) {
        s.repairs++;
        if (s.repairs > MAX_REPAIRS) s.stopped = { class: 'contract_violation', message: `output submitted without a receipt from ${missing.join(', ')}` };
        save(s);
        return text(JSON.stringify({ error: 'contract_violation', message: `call ${missing.join(', ')} successfully before submitting your result` }), true);
      }
      if (validate(value)) {
        s.output = value;
        save(s);
        return text('accepted');
      }
      s.repairs++;
      const failed = (validate.errors ?? []).map((e) => ({ path: e.instancePath || '/', message: e.message }));
      if (s.repairs > MAX_REPAIRS) s.stopped = { class: 'contract_violation', message: `output still invalid after ${MAX_REPAIRS} repair attempts: ${JSON.stringify(failed)}` };
      save(s);
      return text(JSON.stringify({ error: 'contract_violation', failed_fields: failed }), true);
    }

    const tool = tools.find((t) => t.name === req.params.name);
    s.toolCalls++;
    if (maxToolCalls !== undefined && s.toolCalls > maxToolCalls) {
      s.stopped = { class: 'budget_exceeded', message: `tool calls exceed the budget of ${maxToolCalls}` };
      save(s);
      return text(s.stopped.message, true);
    }
    if (!tool) {
      save(s);
      return text(JSON.stringify({ error: 'authorization', message: `tool ${req.params.name} is not allowed for this node` }), true);
    }
    try {
      const r = await api.post<{ output: unknown }>('/v1/gateway/call', { tool: tool.ref, args });
      s.calls.push({ tool: tool.ref, ok: true, ...(completesWith.includes(tool.ref) ? { write: true } : {}) });
      const result = JSON.stringify(r.output);
      const sig = sha256(canonicalJson({ tool: tool.ref, args, result }));
      s.repeats = { ...s.repeats, [sig]: (s.repeats?.[sig] ?? 0) + 1 };
      if (s.repeats[sig]! > MAX_NO_PROGRESS) s.stopped = { class: 'budget_exceeded', message: `no progress: the agent repeated the same call to ${tool.ref} with the same result ${MAX_NO_PROGRESS + 1} times` };
      save(s);
      return text(result, Boolean(s.stopped));
    } catch (err) {
      const body = (err as { body?: { error?: string; message?: string; details?: unknown } }).body;
      const message = JSON.stringify({ error: body?.error ?? 'transient', message: body?.message ?? (err as Error).message });
      const sig = sha256(canonicalJson({ tool: tool.ref, args, error: body?.error }));
      s.failures[sig] = (s.failures[sig] ?? 0) + 1;
      s.calls.push({ tool: tool.ref, ok: false });
      if (s.failures[sig]! > MAX_REPEATED_FAILURES) s.stopped = { class: 'contract_violation', message: `the agent repeated a failing call to ${tool.ref} after ${MAX_REPEATED_FAILURES} correction attempts: ${message}` };
      save(s);
      return text(message, true);
    }
  });

  await server.connect(new StdioServerTransport());
}

/**
 * The submit_output schema without its top-level `required` list and its `maxLength` limits, which are
 * stated in the field's description instead. Only what the model is shown: output is still validated
 * against the full schema. `oneOf` and `not` are kept as they are, since loosening inside them can reject more.
 */
export function looseSubmitSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const { required: _, ...rest } = schema;
  return dropMaxLength(rest) as Record<string, unknown>;
}

function dropMaxLength(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(dropMaxLength);
  if (!node || typeof node !== 'object') return node;
  const { maxLength, ...out } = node as Record<string, unknown>;
  if (typeof maxLength === 'number') out.description = [out.description, `At most ${maxLength} characters.`].filter(Boolean).join(' ');
  for (const k of ['items', 'prefixItems', 'additionalProperties', 'anyOf', 'allOf']) if (k in out) out[k] = dropMaxLength(out[k]);
  // In these the keys are names, not keywords: a field may itself be called maxLength.
  for (const k of ['properties', 'patternProperties', '$defs', 'definitions']) {
    if (out[k] && typeof out[k] === 'object') out[k] = Object.fromEntries(Object.entries(out[k] as object).map(([name, v]) => [name, dropMaxLength(v)]));
  }
  return out;
}

const LEAK = /<\/[\w-]+>\s*<parameter name="([\w-]+)">([\s\S]*?)(?:<\/parameter>|$)/g;

/**
 * A model sometimes ends a string argument with the markup of the call itself, e.g.
 * `...text.</summary>\n<parameter name="findings">[]</parameter>\n</invoke>`, so the next argument
 * is missing. This cuts the leaked markup off the string and sets each missing top-level argument
 * from its JSON value. Returns undefined when nothing leaked, so ordinary invalid output is untouched.
 */
export function salvageLeakedParameters(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  let changed = false;
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== 'string') continue;
    const first = v.search(/<\/[\w-]+>\s*<parameter name="/);
    if (first < 0) continue;
    const tail = v.slice(first);
    out[key] = v.slice(0, first).trimEnd();
    changed = true;
    for (const m of tail.matchAll(LEAK)) {
      if (m[1]! in out) continue;
      try {
        out[m[1]!] = JSON.parse(m[2]!.trim());
      } catch {
        out[m[1]!] = m[2]!.trim();
      }
    }
  }
  return changed ? out : undefined;
}
