import { ApplicationFailure } from '@temporalio/common';
import type { ChildProcess } from 'node:child_process';
import type { BridgeTool } from '../agents/gateway-mcp.js';
import { cleanCopilotToken } from '../lib/copilot-token.js';
import { ErrorClass } from '../lib/errors.js';
import { killTree } from '../lib/process.js';
import type { WorkerCapabilities } from './capabilities.js';
import type { HarnessWorkspace } from './continuation.js';
import { runClaudeAgentSdk } from './harness-claude.js';
import { runCodex } from './harness-codex.js';
import { runOpencode } from './harness-opencode.js';
import type { ScriptWorkerOptions } from './script-activity.js';
import { dcpConfig } from './tools.js';

export interface HarnessInput {
  runId: string;
  workspaceId: string;
  nodeId: string;
  packageHash: string;
  /** Which harness runs the node; OpenCode when absent (older histories). */
  executor?: 'opencode' | 'claude-agent-sdk' | 'codex';
  provider?: 'anthropic' | 'openai' | 'github-copilot' | 'openai-chatgpt';
  runToken: string;
  /** Workspace secret holding the provider key; fetched with the run token, never put in history. */
  credential: string;
  providerUrl: string;
  /** With a custom Copilot endpoint: the models it serves (declared to OpenCode, which cannot list them). */
  endpointModels?: string[];
  model: string;
  system: string;
  prompt: string;
  tools: BridgeTool[];
  outputSchema: Record<string, unknown>;
  maxToolCalls?: number;
  /** Write tools the bridge requires a receipt from before it accepts the output. */
  completesWith?: string[];
  timeoutMs: number;
  /** The agent profile, read from the verified package for its harness section. Absent in older histories. */
  profile?: string;
  /** A checkout the harness works in (OpenCode only). A continuation is an artifact the worker fetches with the run token. */
  workspace?: HarnessWorkspace;
}

export interface HarnessResult {
  output?: unknown;
  error?: { class: string; message: string };
  usage: { input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; cache_write_tokens: number | null; reasoning_tokens: number | null };
  model_calls: number;
  /** OpenCode's own cost for the step in USD, summed over its messages from its model catalog's rates (OpenCode only). */
  reported_cost?: number | null;
  tool_calls: number;
  repairs: number;
  duration_ms: number;
  harness: { name: 'opencode' | 'claude-agent-sdk' | 'codex'; version: string };
}

/**
 * OpenCode's GitHub Copilot sign-in from the stored secret: the GitHub OAuth token from the Copilot
 * device flow, or OpenCode's own auth.json (or its github-copilot entry) pasted as is.
 */
export function copilotAuth(value: string): { type: 'oauth'; refresh: string; access: string; expires: number; enterpriseUrl?: string } & Record<string, unknown> {
  const v = value.trim();
  if (v.startsWith('{')) {
    try {
      const j = JSON.parse(v);
      const e = j['github-copilot'] ?? j['github-copilot-enterprise'] ?? j;
      if (typeof e?.refresh === 'string' && e.refresh) return { ...e, type: 'oauth', refresh: e.refresh, access: e.access ?? e.refresh, expires: typeof e.expires === 'number' ? e.expires : 0, ...(e.enterpriseUrl ? { enterpriseUrl: String(e.enterpriseUrl) } : {}) };
    } catch {
      // not JSON: a token
    }
    throw ApplicationFailure.create({ type: ErrorClass.authorization, message: 'the GitHub Copilot credential is JSON but has no github-copilot sign-in in it', nonRetryable: true });
  }
  const t = cleanCopilotToken(v);
  return { type: 'oauth', refresh: t, access: t, expires: 0 };
}

export function harnessActivities(o: ScriptWorkerOptions & { capabilities: WorkerCapabilities }) {
  return {
    async runHarness(input: HarnessInput): Promise<HarnessResult> {
      if (input.executor === 'claude-agent-sdk') return runClaudeAgentSdk(o, input);
      if (input.executor === 'codex') return runCodex(o, input);
      const oc = o.capabilities.runtimes.opencode;
      if (!oc) throw ApplicationFailure.create({ type: ErrorClass.unsupportedCapability, message: 'this worker has no OpenCode 2', nonRetryable: true });
      return runOpencode(o, input, oc);
    },
  };
}

export function serverUrl(proc: ChildProcess, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(ApplicationFailure.create({ type: ErrorClass.transient, message: `opencode serve did not start: ${out.slice(-300)}` })), timeoutMs);
    const scan = (b: Buffer) => {
      out += b.toString();
      const m = /https?:\/\/127\.0\.0\.1:\d+/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve(m[0]);
      }
    };
    proc.stdout!.on('data', scan);
    proc.stderr!.on('data', scan);
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(ApplicationFailure.create({ type: ErrorClass.transient, message: `opencode serve exited (${code}): ${out.slice(-300)}` }));
    });
  });
}

/** DCP's config with this worker's context limits; a bad AZHI_DCP_* setting fails the step for an operator to fix. */
export function workerDcpConfig(): ReturnType<typeof dcpConfig> {
  try {
    return dcpConfig();
  } catch (e) {
    throw ApplicationFailure.create({ type: ErrorClass.needsOperator, message: `worker setting: ${(e as Error).message}`, nonRetryable: true });
  }
}

/** How long OpenCode may take to start the bridge and each MCP server. */
export const MCP_CONNECT_MS = 120_000;

export async function stopProcess(proc: ChildProcess) {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((r) => proc.once('exit', r));
  try {
    killTree(proc.pid!, 'SIGTERM');
  } catch {
    return;
  }
  const t = setTimeout(() => {
    try {
      killTree(proc.pid!, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }, 3000);
  await exited;
  clearTimeout(t);
}
