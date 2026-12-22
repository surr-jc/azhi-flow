// The web app is a client of the same /v1 API as the CLI. The token lives in this tab's
// sessionStorage; `azhi open` passes it once in the URL fragment, which is removed at once.

const KEY = 'azhi-token';

export function takeTokenFromHash(): void {
  const m = location.hash.match(/token=([^&]+)/);
  if (!m) return;
  setToken(decodeURIComponent(m[1]!));
  history.replaceState(null, '', location.pathname + location.search);
}

export function getToken(): string | null {
  try {
    return sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function setToken(t: string | null): void {
  try {
    if (t) sessionStorage.setItem(KEY, t);
    else sessionStorage.removeItem(KEY);
  } catch {
    /* storage blocked: the token lasts for this page only */
  }
  memory = t;
}
let memory: string | null = null;
const token = () => getToken() ?? memory;

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export async function api<T = any>(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<T> {
  const res = await fetch(path, {
    method: init.method ?? 'GET',
    signal: init.signal,
    headers: { authorization: `Bearer ${token()}`, ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...init.headers },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(body.message ?? `HTTP ${res.status}`, res.status, body.details);
  return body as T;
}

/** Sends a file as the raw request body (a workflow bundle zip) and reads the JSON answer. */
export async function apiUpload<T = any>(path: string, file: Blob, type = 'application/zip'): Promise<T> {
  const res = await fetch(path, { method: 'POST', headers: { authorization: `Bearer ${token()}`, 'content-type': type }, body: file });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(body.message ?? `HTTP ${res.status}`, res.status, body.details);
  return body as T;
}

/** Fetches a file with the token and saves it under the name the server suggests. */
export async function apiDownload(path: string, fallbackName: string): Promise<void> {
  const res = await fetch(path, { headers: { authorization: `Bearer ${token()}` } });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(body.message ?? `HTTP ${res.status}`, res.status, body.details);
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? fallbackName;
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

export const isAuthError = (e: unknown) => e instanceof ApiError && (e.status === 401 || (e.status === 403 && /token/i.test(e.message)));

export const RANK: Record<string, number> = { viewer: 0, operator: 1, author: 2, admin: 3, owner: 4 };
export const atLeast = (role: string | undefined, min: string) => (RANK[role ?? ''] ?? -1) >= (RANK[min] ?? 99);

export const TERMINAL = ['succeeded', 'delivery_failed', 'failed', 'cancelled', 'expired'];

// ---- shapes returned by the API (only the fields the app reads) ---------------------------------

export interface Me {
  kind: 'user' | 'run';
  workspaceId: string;
  userId?: string;
  role?: string;
}

export interface RunRow {
  id: string;
  state: string;
  flags: Record<string, any>;
  trigger: string;
  test?: boolean;
  inputs?: Record<string, unknown>;
  created_at: string;
  ended_at: string | null;
  parent_run_id?: string | null;
  workflow: string;
  version: number;
  /** Seconds from creation to end, or to now while open. */
  duration_s?: number;
  error?: { class: string; message: string } | null;
  /** Distinct steps that succeeded, steps in the plan, and the step most recently started. */
  steps?: { done: number; total: number; current: string | null; current_state: string | null };
  /** cost is null when the run made no model calls or any call had no price. */
  usage?: { turns: number; cost: { amount: number; currency: string } | null };
  children?: number;
}

/** Counts for the run list's filters, and each workflow's median succeeded duration (last 30 days). */
export interface RunStats { total: number; by_state: Record<string, number>; typical_seconds: Record<string, number> }

export interface Approval {
  run_id: string;
  node_id: string;
  workflow: string;
  version: number;
  run_state: string;
  test: boolean;
  requested_at: string;
  request: { message?: unknown; payload?: unknown; role?: string; expires_at?: string; on_expiry?: string; context_withheld?: string[] };
  role: string;
  decision_schema: JsonSchema | null;
  expires_at: string | null;
  can_decide: boolean;
}

export interface Alert {
  key: string;
  level: 'critical' | 'warning' | 'info';
  kind: string;
  message: string;
  run_id?: string;
  workflow?: string;
  at?: string;
}

export interface Spend {
  turns: number;
  unpriced_turns: number;
  amount: number;
  /** GitHub Copilot AI Credits; null without Copilot turns. */
  credits?: number | null;
  currency: string;
  complete: boolean;
  input_tokens: number | null;
  output_tokens: number | null;
}

export interface Overview {
  open: Record<string, number>;
  last_24h: Record<string, number>;
  workers: { total: number; online: number };
  approvals: { pending: number; mine: number };
  spend: { today: Spend; week: Spend };
  schedules: ScheduleRow[];
  /** Runs started per UTC day (YYYY-MM-DD) over the last 28 days; days without runs are absent. */
  runs_by_day: Array<{ day: string; started: number; ended: number; succeeded: number; failed: number }>;
  /** Runs started per workflow over the last 14 days, busiest first. */
  runs_by_workflow: Array<{ workflow: string; runs: number; succeeded: number }>;
}

export interface ScheduleRow {
  id: string;
  workflow: string;
  cron: string;
  timezone: string;
  inputs: Record<string, unknown>;
  enabled: boolean;
  next_occurrence_at: string | null;
  last_run: { id: string; state: string; created_at: string } | null;
}

export interface TriggerRow {
  id: string;
  workflow: string;
  source: 'github' | 'webhook';
  events: string[];
  filter: string | null;
  input_map: Record<string, string>;
  secret_name: string;
  enabled: boolean;
  deliveries: number;
  last_delivery_at: string | null;
  url: string;
}

export interface TriggerDelivery {
  delivery_id: string;
  event: string | null;
  outcome: 'started' | 'duplicate' | 'ignored' | 'filtered' | 'refused' | 'received';
  reason: string | null;
  run_id: string | null;
  received_at: string;
}

export interface WorkflowSummary {
  slug: string;
  latest: { id: string; version: number; draft: boolean; signed: boolean; created_at: string; name: string | null; description: string | null; tags: string[] } | null;
  /** Picked from the latest version's tags; null when no tag names a category. */
  category: string | null;
  published: { id: string; version: number; signed: boolean; created_at: string } | null;
  schedule: { id: string; cron: string; timezone: string; enabled: boolean; next_occurrence_at: string | null } | null;
  last_run: { id: string; state: string; created_at: string } | null;
}

export interface JsonSchema {
  type?: string | string[];
  title?: string;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  enum?: unknown[];
  items?: JsonSchema;
  default?: unknown;
  format?: string;
  /** On a run input: the value may come from an attached file. */
  contentMediaType?: string;
}

export interface RunPlan {
  workflow: string;
  version: number;
  package_hash: string;
  signer: { publisher?: string; verified: boolean; error?: string };
  ok: boolean;
  nodes: Array<{ id: string; type: string; executor?: string; requirements: Array<{ name: string; mark: string; detail: string }>; coverage: Array<{ action: string; enforcement: string; detail: string }>; tainted?: string; model?: { provider: string; name: string | null; source: 'profile' | 'server_default' | 'workflow_default' | 'run_choice' } }>;
  blockers: Array<{ code: string; message: string; node?: string }>;
  missing_grants: Array<{ kind: string; name: string; node: string; optional?: boolean }>;
}

export interface PreflightCheck {
  id: string;
  kind: 'plan' | 'tool' | 'secret' | 'dataset' | 'github' | 'slack' | 'model';
  optional?: boolean;
  status: 'ok' | 'warn' | 'fail' | 'skipped';
  target: string;
  node?: string;
  message: string;
  fix?: string;
}
export interface PreflightReport { ok: boolean; checks: PreflightCheck[] }

export type Theme = 'system' | 'light' | 'dark';
const THEME_KEY = 'azhi-theme';

/** The theme chosen in this browser (a convenience; the system setting is the default). */
export function getTheme(): Theme {
  try {
    const t = localStorage.getItem(THEME_KEY);
    return t === 'light' || t === 'dark' ? t : 'system';
  } catch {
    return 'system';
  }
}

/** Colours the browser's own chrome (address bar, installed-app title bar) like the top bar, so it follows the chosen theme. */
export function syncChromeColor(): void {
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.appendChild(meta);
  }
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  if (bg) meta.content = bg;
}

export function applyTheme(t: Theme): void {
  if (t === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  syncChromeColor();
  try {
    if (t === 'system') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, t);
  } catch {
    /* storage blocked: the choice lasts for this page */
  }
}
