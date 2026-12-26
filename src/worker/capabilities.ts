import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dcpPlugin, opencodeBinary, ripgrepBinary, ripgrepVersion } from './tools.js';

export interface WorkerCapabilities {
  platform: NodeJS.Platform;
  arch: string;
  runtimes: { python?: { version: string; via: 'uv' | 'python3' | 'python' | 'py' }; bun?: { version: string }; opencode?: { version: string; path: string }; ripgrep?: { version: string; path: string }; dcp?: { version: string; path: string; dir?: string }; 'claude-agent-sdk'?: { version: string }; codex?: { version: string; path: string }; git?: { version: string } };
  limits: { memory: boolean; time: boolean };
  executors: string[];
  /** Behaviours this worker build has that a step can require (a worker without the field predates them all). */
  features?: WorkerFeature[];
}

/**
 * `workspace_continuation`: a workspace can start from an earlier step's change (`workspace.from`).
 * `workspace_merge`: a workspace can merge a second ref into the checked-out one (`workspace.merge_ref`).
 * `workspace_local`: a workspace can be a git worktree of a local folder (`workspace.local`). Only a worker
 * started with local folders allowed has it; it is never on by default.
 * `opencode_2`: the worker has OpenCode 2. Workers from before 1.x was removed may have only 1.x.
 */
export type WorkerFeature = 'workspace_continuation' | 'workspace_merge' | 'workspace_local' | 'opencode_2';
export const WORKER_FEATURES: WorkerFeature[] = ['workspace_continuation', 'workspace_merge'];

function tryRun(cmd: string, args: string[]): string | undefined {
  try {
    // Probing must never trigger a Python download. Node starts a Windows .cmd or .bat only through the shell
    // (the arguments here are fixed, never user text).
    const shell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
    return execFileSync(shell ? `"${cmd}"` : cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000, env: { ...process.env, UV_PYTHON_DOWNLOADS: 'never' }, shell, windowsHide: true }).trim();
  } catch {
    return undefined;
  }
}

/** Probes what this host can run. Advertised to the server and used by the run plan. */
export function detectCapabilities(pythonVersion = process.env.AZHI_PYTHON_VERSION ?? '3.12'): WorkerCapabilities {
  const uv = tryRun('uv', ['--version']);
  let python: WorkerCapabilities['runtimes']['python'];
  if (uv) {
    const v = tryRun('uv', ['run', '--no-project', '--python', pythonVersion, 'python', '-c', 'import platform;print(platform.python_version())']);
    if (v) python = { version: v, via: 'uv' };
  }
  // Windows installs Python as `python` or the `py` launcher, not `python3`.
  const plain = process.platform === 'win32' ? (['python', 'py'] as const) : ([] as const);
  for (const via of ['python3', ...plain] as const) {
    if (python) break;
    const v = tryRun(via, [...(via === 'py' ? ['-3'] : []), '-c', 'import platform;print(platform.python_version())']);
    if (v) python = { version: v, via };
  }
  const bun = tryRun('bun', ['--version']);
  // Agent steps with a workspace clone with git.
  const git = tryRun('git', ['--version'])?.replace(/^git version\s+/, '');
  const ocPath = opencodeBinary();
  const ocVersion = ocPath ? opencodeVersion(tryRun(ocPath, ['--version'])) : undefined;
  // Only OpenCode 2 works with the adapter; an older program (say, from AZHI_OPENCODE_BIN) counts as missing.
  const oc = ocVersion?.startsWith('2.') ? ocVersion : undefined;
  const rgPath = oc ? ripgrepBinary() : undefined;
  const rg = rgPath ? ripgrepVersion(rgPath) : undefined;
  const dcp = oc ? dcpPlugin() : undefined;
  const sdk = claudeAgentSdkVersion();
  // Experimental: see the codex entry in src/executors/capabilities.ts. Off unless asked for.
  const codexPath = process.env.AZHI_EXPERIMENTAL_CODEX === '1' ? codexBinary() : undefined;
  const codex = codexPath ? tryRun(codexPath, ['--version'])?.replace(/^codex(-cli)?\s+/i, '') : undefined;
  return {
    platform: process.platform,
    arch: process.arch,
    runtimes: {
      ...(python ? { python } : {}),
      ...(bun ? { bun: { version: bun } } : {}),
      ...(oc && ocPath ? { opencode: { version: oc, path: ocPath } } : {}),
      ...(rg && rgPath ? { ripgrep: { version: rg, path: rgPath } } : {}),
      ...(dcp ? { dcp } : {}),
      ...(sdk ? { 'claude-agent-sdk': { version: sdk } } : {}),
      ...(codex && codexPath ? { codex: { version: codex, path: codexPath } } : {}),
      ...(git ? { git: { version: git } } : {}),
    },
    limits: { memory: process.platform === 'linux' && Boolean(tryRun('prlimit', ['--version'])), time: true },
    executors: ['script', ...(oc ? ['opencode'] : []), ...(sdk ? ['claude-agent-sdk'] : []), ...(codex ? ['codex'] : [])],
    features: [...WORKER_FEATURES, ...(oc ? ['opencode_2' as const] : [])],
  };
}

/** The version from `opencode --version`, which prints `opencode v2.6.7` (1.x printed the bare number). */
export function opencodeVersion(out: string | undefined): string | undefined {
  return out ? (/(\d+\.\d+\.\d+\S*)/.exec(out)?.[1] ?? out) : undefined;
}

/**
 * The installed Claude Agent SDK, when it and its native runtime for this platform are present
 * (it is an optional dependency). `AZHI_CLAUDE_CODE_BIN` points at another Claude Code binary.
 */
export function claudeAgentSdkVersion(): string | undefined {
  try {
    const modules = (name: string) => fileURLToPath(new URL(`../../node_modules/${name}`, import.meta.url));
    const version = (JSON.parse(readFileSync(modules('@anthropic-ai/claude-agent-sdk/package.json'), 'utf8')) as { version: string }).version;
    if (process.env.AZHI_CLAUDE_CODE_BIN) return existsSync(process.env.AZHI_CLAUDE_CODE_BIN) ? version : undefined;
    const os = process.platform;
    const native = [`${os}-${process.arch}`, `${os}-${process.arch}-musl`].some((n) => existsSync(modules(`@anthropic-ai/claude-agent-sdk-${n}`)));
    return native ? version : undefined;
  } catch {
    return undefined;
  }
}

/** AZHI_CODEX_BIN, the pinned copy in node_modules, or `codex` on PATH. */
export function codexBinary(): string | undefined {
  if (process.env.AZHI_CODEX_BIN) return process.env.AZHI_CODEX_BIN;
  const win = process.platform === 'win32';
  const pinned = fileURLToPath(new URL(`../../node_modules/.bin/codex${win ? '.cmd' : ''}`, import.meta.url));
  if (existsSync(pinned)) return pinned;
  return tryRun(win ? 'where' : 'which', ['codex'])?.split(/\r?\n/)[0] || undefined;
}
