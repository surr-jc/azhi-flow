import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { api, type WorkflowSummary } from '../api';
import { Link, useRoute } from '../router';
import { signVersion } from '../signing';
import { Badge, ErrorNote, Loading, PageHead, Panel } from '../ui';
import { WorkingRow } from '../components/WorkingRow';
import { Markdown } from '../components/Rich';
import { Icon } from '../icons';
import { ACCEPT, AttachChips, MAX_FILES, readFiles, ToolPicker, type Attached, type Pin } from '../components/Attachments';
import { BrandMark } from '../brand';
import { BUILDER_HANDOFF_KEY } from '../components/Assistant';
import { closeSignIn, McpStatusBadge, openSignInWindow, pointSignIn, useMcpConnection, type McpStatus } from '../components/McpSignIn';
import { loadChoice, ModelMenu, storeChoice, type Choice, type ProviderInfo } from '../components/ModelMenu';
import { WorkflowCanvas, type PlanNode } from '../components/WorkflowCanvas';

/**
 * The workflow builder chat (src/builder/builder.ts): describe a requirement, answer the
 * builder's questions, and get a package the server has already compiled against this
 * workspace. Saving stores it as an unsigned draft and opens it in the editor; publishing
 * still needs a signature. The conversation stays in this browser tab.
 * Page pattern: split pane. The conversation is the left pane; the compiled draft opens beside it.
 */
type Block =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, any> }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };
interface Message { role: 'user' | 'assistant'; content: Block[] }
interface ToolProposal {
  tool_use_id: string;
  ref: string;
  summary: string;
  spec: Record<string, any>;
  credential?: { name: string; set: boolean };
  exists: boolean;
}
interface McpProposal {
  tool_use_id: string;
  slug: string;
  name: string;
  summary: string;
  scope: 'global' | 'project';
  workflow?: string;
  definition: Record<string, any>;
  needs: Array<{ name: string; secret: boolean }>;
  source?: string;
  marketplace_id?: string;
  runs_code: boolean;
}
interface McpConnectionProposal { tool_use_id: string; summary: string; name: string; url: string; auth_kind: 'none' | 'oauth' }
interface Question { id: string; question: string; why?: string; options?: string[]; multiple?: boolean }
interface Proposal {
  tool_use_id: string;
  id: string;
  name?: string;
  summary: string;
  files: Record<string, string>;
  /** `inputParts`: for a step that uses a shared context, where each input key came from. */
  nodes: Array<PlanNode & { inputParts?: Array<{ key: string; source: string }> }>;
  warnings: Array<{ code: string; message: string; node?: string }>;
  missing: Array<{ kind: string; name: string; node: string }>;
  blockers: Array<{ code: string; message: string; node?: string }>;
  new_version_of?: string;
}
/** Tokens the provider reported; null when it did not say (never estimated). */
interface Usage { input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; cache_write_tokens: number | null; reasoning_tokens: number | null }
/** AI Credits at GitHub's published rates (Copilot only); null when the model has no known rate. */
interface Cost { credits: number; usd: number }
interface Turn { messages: Message[]; event: { kind: string; proposal?: Proposal | ToolProposal | McpProposal | McpConnectionProposal; proposals?: ToolProposal[] }; provider: string; model: string; usage: Usage; cost?: Cost | null; context_tokens?: number | null }
/** One answered turn: what it used and how long it took, kept by the index of its last message. `context_tokens` is what its last model call sent. */
interface TurnStat { usage: Usage; provider: string; model: string; ms: number; cost?: Cost | null; context_tokens?: number | null }
interface CopilotQuotaInfo { ok: boolean; reset_date?: string; quotas: Array<{ name: string; entitlement: number | null; remaining: number | null; used: number | null; percent_remaining: number | null; unlimited: boolean }> }
/** `registered`: the revision each confirmed tool proposal became, by its tool_use_id. */
interface Saved { messages: Message[]; proposals: Record<string, Proposal>; tools?: Record<string, ToolProposal>; registered?: Record<string, number>; mcps?: Record<string, McpProposal>; conns?: Record<string, McpConnectionProposal>; shown?: string; stats?: Record<number, TurnStat> }

const KEY = 'azhi-builder';
const CHOICE_KEY = 'azhi-builder-model';
// The server refuses a longer conversation (src/api/builder.ts), so the size meter counts toward these.
const MAX_MESSAGES = 400;
const MAX_BYTES = 2_000_000;
const MAX_TEXT = 20_000;
const USAGE_FIELDS = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'] as const;

/** Sums a field over turns; null when no turn reported it. */
function total(stats: TurnStat[], f: keyof Usage): number | null {
  const v = stats.map((s) => s.usage[f]).filter((n): n is number => typeof n === 'number');
  return v.length ? v.reduce((a, b) => a + b, 0) : null;
}
const compact = (n: number | null) => (n === null ? '—' : n >= 1_000_000 ? `${(n / 1e6).toFixed(1)}M` : n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const exact = (n: number | null) => (n === null ? 'not reported' : n.toLocaleString());
const seconds = (ms: number) => (ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);

const STARTERS = [
  'Every Monday, post a summary of last week’s failing CI runs to our team Slack channel.',
  'When I give it a GitHub issue, draft requirements and a design, and ask me to approve before anything is posted.',
  'Answer questions about our runbooks from a dataset, with citations.',
];
const LOOKUPS: Record<string, string> = {
  workspace_overview: 'Looked at this workspace’s tools, MCP servers, skills, datasets, secrets and examples',
  find_integrations: 'Searched the marketplaces for',
  get_tool: 'Read tool',
  read_example: 'Read example',
  read_workflow: 'Read workflow',
  read_workflow_file: 'Read workflow file',
};

function load(): Saved {
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY) ?? 'null');
    if (v && Array.isArray(v.messages)) return v;
  } catch {
    /* storage blocked or corrupt: start fresh */
  }
  return { messages: [], proposals: {} };
}
function store(s: Saved) {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* the conversation lasts for this page only */
  }
}

export function WorkflowBuilder() {
  const status = useQuery({ queryKey: ['builder'], queryFn: () => api<{ providers: ProviderInfo[]; default?: string }>('/v1/builder') });
  const [state, setState] = useState<Saved>(load);
  const [choice, setChoiceState] = useState<Choice>(() => loadChoice(CHOICE_KEY));
  const setChoice = (c: Choice) => {
    setChoiceState(c);
    storeChoice(CHOICE_KEY, c);
  };
  // The assistant's hand-off (from storage) and `?prompt=` (the Toolbox) pre-fill the composer; neither is sent until the person does.
  const route = useRoute();
  const [handoff] = useState(() => {
    try {
      return sessionStorage.getItem(BUILDER_HANDOFF_KEY);
    } catch {
      return null;
    }
  });
  const [draft, setDraft] = useState(() => handoff ?? route.search.get('prompt') ?? '');
  // A hand-off arriving on top of an earlier conversation asks whether to clear it first.
  const [askFresh, setAskFresh] = useState(() => Boolean(handoff) && state.messages.length > 0);
  // Cleared after mount (not while reading) so a repeated initialiser still sees it, and a reload does not refill it.
  useEffect(() => {
    try {
      sessionStorage.removeItem(BUILDER_HANDOFF_KEY);
    } catch {
      /* nothing to clear */
    }
  }, []);
  const log = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  useEffect(() => store(state), [state]);

  const ready = status.data?.providers.filter((p) => p.ready) ?? [];
  // A remembered provider that is no longer set up falls back to the server's default.
  const using = ready.some((p) => p.id === choice.provider) ? choice.provider : status.data?.default;
  const model = choice.provider === using ? choice.model : undefined;
  // Stop only ends the wait in this tab; the server may still finish the turn, and nothing is added to the conversation.
  const abort = useRef<AbortController | null>(null);
  // Files and pinned items wait here until the message is sent; they are not kept in the saved conversation except as the text the model read.
  const [files, setFiles] = useState<Attached[]>([]);
  // `?pin=` (a skill card's Use in chat) starts with that item pinned.
  const [pins, setPins] = useState<Pin[]>(() => {
    const id = route.search.get('pin');
    return id ? [{ id, name: route.search.get('name') ?? 'skill', kind: 'skill' }] : [];
  });
  const [picking, setPicking] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [savedAs, setSavedAs] = useState<Record<string, string>>({});
  const picker = useRef<HTMLInputElement>(null);
  const read = useMutation({
    mutationFn: (picked: File[]) => readFiles(picked.slice(0, Math.max(0, MAX_FILES - files.length))),
    onSuccess: (r) => setFiles((f) => [...f, ...r].slice(0, MAX_FILES)),
  });
  const addFiles = (list: FileList | File[] | null) => {
    const picked = list ? [...list] : [];
    if (picked.length && !read.isPending && files.length < MAX_FILES) read.mutate(picked);
  };
  const save = useMutation({
    mutationFn: async (f: Attached) => {
      // Never reuse a name: creating a dataset again would reset an existing dataset's trust and access.
      const taken = new Set((await api<Array<{ name: string }>>('/v1/datasets')).map((d) => d.name));
      const base = `chat-${f.name.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'file'}`;
      let name = base;
      for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
      await api('/v1/datasets', { method: 'POST', body: { name } });
      await api(`/v1/datasets/${encodeURIComponent(name)}/documents`, { method: 'POST', body: { documents: [{ path: `${name}.txt`, content: f.text }] } });
      return { id: f.id, name };
    },
    onSuccess: ({ id, name }) => setSavedAs((m) => ({ ...m, [id]: name })),
  });
  const usable = files.filter((f) => f.kind !== 'unsupported');
  const send = useMutation({
    mutationFn: async (text: string) => {
      const t0 = performance.now();
      abort.current = new AbortController();
      const attachments = usable.map(({ name, kind, text: t, truncated }) => ({ name, kind, text: t, truncated }));
      const r = await api<Turn>('/v1/builder/chat', { method: 'POST', body: { messages: state.messages, text, attachments, pinned: pins.map((p) => p.id), provider: using, model }, signal: abort.current.signal });
      return { r, ms: Math.round(performance.now() - t0) };
    },
    onSuccess: ({ r, ms }) => {
      setFiles([]);
      setPins([]);
      setState((s) => {
        const stats = { ...s.stats, [r.messages.length - 1]: { usage: r.usage, provider: r.provider, model: r.model, ms, cost: r.cost ?? null, context_tokens: r.context_tokens ?? null } };
        const proposals = { ...s.proposals };
        const tools = { ...s.tools };
        const mcps = { ...s.mcps };
        const conns = { ...s.conns };
        let shown = s.shown;
        if (r.event.kind === 'proposal' && r.event.proposal) {
          proposals[r.event.proposal.tool_use_id] = r.event.proposal as Proposal;
          shown = r.event.proposal.tool_use_id;
        }
        if (r.event.kind === 'tool_proposal' && r.event.proposal) {
          for (const t of (r.event.proposals ?? [r.event.proposal]) as ToolProposal[]) tools[t.tool_use_id] = t;
        }
        if (r.event.kind === 'mcp_proposal' && r.event.proposal) mcps[r.event.proposal.tool_use_id] = r.event.proposal as McpProposal;
        if (r.event.kind === 'mcp_connection_proposal' && r.event.proposal) conns[r.event.proposal.tool_use_id] = r.event.proposal as McpConnectionProposal;
        return { ...s, messages: r.messages, proposals, tools, mcps, conns, shown, stats };
      });
    },
    // A failed or stopped turn puts the typed message back, unless something new was typed meanwhile.
    onError: () => {
      const d = sent.current;
      if (d) setDraft((x) => x || d);
    },
  });
  // The composer clears on submit; this keeps what it held so a failed turn can restore it.
  const sent = useRef('');
  // Follow the newest message only while the reader is at the bottom; otherwise offer a jump so reading is not interrupted.
  const [away, setAway] = useState(false);
  const toBottom = () => {
    const el = log.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    setAway(false);
  };
  const onScroll = () => {
    const el = log.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 48) setAway(false);
  };
  useEffect(() => {
    const el = log.current;
    if (!el) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 160) toBottom();
    else setAway(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.messages.length, send.isPending]);

  const existing = useQuery({ queryKey: ['workflows'], queryFn: () => api<WorkflowSummary[]>('/v1/workflows/summary') });
  const [editSlug, setEditSlug] = useState('');
  const [editVersion, setEditVersion] = useState('');
  const editVersions = useQuery({
    queryKey: ['versions', editSlug],
    queryFn: () => api<Array<{ id: string; version: number; draft: boolean; signed: boolean }>>(`/v1/workflows/${encodeURIComponent(editSlug)}/versions`),
    enabled: Boolean(editSlug),
  });
  const submit = (text: string) => {
    const t = text.trim();
    if (!t || send.isPending) return;
    sent.current = text === draft ? draft : '';
    if (text === draft) setDraft('');
    send.mutate(t);
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit(draft);
    }
  };
  const [confirmReset, setConfirmReset] = useState(false);
  const reset = () => {
    send.reset();
    setConfirmReset(false);
    setState({ messages: [], proposals: {}, stats: {} });
  };
  const turns = useMemo(() => Object.values(state.stats ?? {}), [state.stats]);
  const bytes = useMemo(() => JSON.stringify(state.messages).length, [state.messages]);
  // Seconds the current turn has been running, so a long draft is visibly alive.
  const [waited, setWaited] = useState(0);
  useEffect(() => {
    if (!send.isPending) return setWaited(0);
    const t0 = Date.now();
    const id = window.setInterval(() => setWaited(Math.floor((Date.now() - t0) / 1000)), 1000);
    return () => window.clearInterval(id);
  }, [send.isPending]);

  // The open question card is the last ask_user call, while nobody has answered it yet.
  const lastAsk = useMemo(() => {
    const m = state.messages;
    const lastAssistant = [...m].reverse().find((x) => x.role === 'assistant' && x.content.some((b) => b.type === 'tool_use' && b.name === 'ask_user'));
    if (!lastAssistant) return undefined;
    const i = m.indexOf(lastAssistant);
    const answered = m.slice(i + 1).some((x) => x.role === 'user' && x.content.some((b) => b.type === 'text'));
    return answered ? undefined : (lastAssistant.content.find((b) => b.type === 'tool_use' && b.name === 'ask_user') as Extract<Block, { type: 'tool_use' }>).id;
  }, [state.messages]);

  // Tools the builder proposed and nobody registered yet: the newest proposal for each ref.
  const unregistered = useMemo(() => {
    const byRef = new Map<string, ToolProposal>();
    for (const t of Object.values(state.tools ?? {})) byRef.set(t.ref, t);
    return [...byRef.values()].filter((t) => state.registered?.[t.tool_use_id] === undefined);
  }, [state.tools, state.registered]);
  const markRegistered = (id: string, revision: number) => setState((s) => ({ ...s, registered: { ...s.registered, [id]: revision } }));
  // After a turn ends with tools still waiting, ask once in a dialog; "Not now" leaves the bar below to reopen it.
  const [asking, setAsking] = useState(false);
  const offered = useRef(new Set(unregistered.map((t) => t.tool_use_id)));
  useEffect(() => {
    if (send.isPending) return;
    const fresh = unregistered.filter((t) => !offered.current.has(t.tool_use_id));
    if (!fresh.length) return;
    fresh.forEach((t) => offered.current.add(t.tool_use_id));
    setAsking(true);
  }, [unregistered, send.isPending]);

  const shown = state.shown ? state.proposals[state.shown] : undefined;
  const latest = Object.values(state.proposals).at(-1);
  if (status.error) return <ErrorNote error={status.error} />;
  if (!status.data) return <Loading variant="page" />;
  return (
    <>
      <PageHead
        title="Build a workflow with chat"
        sub="The builder asks a few questions, drafts a workflow and checks it with the compiler. Publishing still needs your signature."
        actions={
          state.messages.length ? (
            confirmReset ? (
              <span className="row" role="group" aria-label="Confirm start over">
                <span className="small">Discard this conversation and its drafts?</span>
                <button type="button" className="danger" onClick={reset}>Discard conversation</button>
                <button type="button" onClick={() => setConfirmReset(false)}>Keep it</button>
              </span>
            ) : (
              <button type="button" onClick={() => setConfirmReset(true)}>Start over</button>
            )
          ) : undefined
        }
      />
      {!ready.length ? (
        <Panel>
          <p>The builder uses this workspace’s model provider, and none is set up yet.</p>
          <ul>{status.data.providers.map((p) => <li key={p.id}>{p.label}: {p.reason}</li>)}</ul>
          <p><Link to="/ui/secrets" className="button">Open secrets</Link></p>
        </Panel>
      ) : (
        <div className={`builder ${shown ? 'with-draft' : ''}`}>
          <section className="panel chat" aria-label="Conversation">
            <div className="sr-only" role="status">{send.isPending ? 'The builder is working' : send.isSuccess ? 'The builder replied' : ''}</div>
            <div className="chat-log" ref={log} onScroll={onScroll} tabIndex={0} aria-label="Conversation messages">
              {!state.messages.length && !send.isPending ? (
                <div className="chat-empty">
                  <p className="muted">What should the workflow do? A sentence or two is enough. Pick an example to edit, or write your own below.</p>
                  <div className="starters">
                    {STARTERS.map((s) => <button key={s} type="button" onClick={() => { setDraft(s); composer.current?.focus(); }} disabled={send.isPending}>{s}</button>)}
                  </div>
                  {existing.data?.length ? (
                    <div className="edit-existing">
                      <label htmlFor="edit-existing">Or change an existing workflow</label>
                      <div className="row">
                        <select id="edit-existing" value={editSlug} onChange={(e) => { setEditSlug(e.target.value); setEditVersion(''); }}>
                          <option value="">Choose a workflow…</option>
                          {existing.data.map((w) => <option key={w.slug} value={w.slug}>{w.latest?.name ? `${w.latest.name} (${w.slug})` : w.slug}</option>)}
                        </select>
                        <select aria-label="Version to start from" value={editVersion} disabled={!editSlug} onChange={(e) => setEditVersion(e.target.value)}>
                          <option value="">Latest version</option>
                          {(editVersions.data ?? []).map((v) => <option key={v.id} value={v.version}>{`v${v.version}${v.draft ? ' (draft)' : v.signed ? ' (signed)' : ''}`}</option>)}
                        </select>
                        <button type="button" disabled={!editSlug || send.isPending} onClick={() => submit(`I want to change the existing workflow ${editSlug}${editVersion ? `, starting from version ${editVersion}` : ' (its latest version)'}. Read it first${editVersion ? ` with version ${editVersion}` : ''}, then ask me what to change.`)}>Edit workflow</button>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}
              {state.messages.map((m, i) => (
                <MessageView key={i} m={m} proposals={state.proposals} tools={state.tools ?? {}} registered={state.registered ?? {}} onRegistered={markRegistered} mcps={state.mcps ?? {}} conns={state.conns ?? {}} openAsk={lastAsk} busy={send.isPending} onAnswer={submit} onShow={(id) => setState((s) => ({ ...s, shown: id }))} shown={state.shown} stat={state.stats?.[i]} />
              ))}
              {/* Shown the moment the message is sent; the saved conversation only gains it when the server replies. */}
              {send.isPending && send.variables ? <div className="bubble user">{splitUser(send.variables).say}</div> : null}
              <WorkingRow pending={send.isPending}>
                <span>Reading the workspace, drafting and checking with the compiler…</span>
                <span className="mono">{waited}s</span>
                <button type="button" className="small-btn" title="Stops waiting in this tab. The server may still finish the turn." onClick={() => abort.current?.abort()}>Stop</button>
              </WorkingRow>
              {send.error && (send.error as Error).name === 'AbortError' ? <div className="chat-note muted small">Stopped. Nothing was added to the conversation; send it again to retry.</div> : <ErrorNote error={send.error} />}
            </div>
            {away ? <button type="button" className="jump" onClick={toBottom}>New message ↓</button> : null}
            {unregistered.length > 0 && !asking ? (
              <div className="draft-bar warn">
                <span><strong>{unregistered.length} tool{unregistered.length === 1 ? '' : 's'}</strong> <span className="muted small">to register before the builder can draft with {unregistered.length === 1 ? 'it' : 'them'}</span></span>
                <button type="button" onClick={() => setAsking(true)}>Register…</button>
              </div>
            ) : null}
            {asking && unregistered.length ? (
              <RegisterDialog
                tools={unregistered}
                busy={send.isPending}
                onRegistered={markRegistered}
                onClose={() => setAsking(false)}
                onContinue={(text) => { setAsking(false); submit(text); }}
              />
            ) : null}
            {askFresh ? <FreshDialog onClear={() => { reset(); setAskFresh(false); composer.current?.focus(); }} onClose={() => setAskFresh(false)} /> : null}
            {picking ? <ToolPicker picked={pins} onDone={setPins} onClose={() => setPicking(false)} /> : null}
            {latest && state.shown !== latest.tool_use_id ? (
              <div className="draft-bar">
                <span><strong>{latest.name ?? latest.id}</strong> <Badge tone={latest.blockers.length ? 'bad' : 'ok'}>{latest.blockers.length ? 'blocked' : 'compiles'}</Badge> <span className="muted small">{latest.nodes.length} step{latest.nodes.length === 1 ? '' : 's'}</span></span>
                <button type="button" onClick={() => setState((s) => ({ ...s, shown: latest.tool_use_id }))}>View draft</button>
              </div>
            ) : null}
            <form className="composer" onSubmit={(e: FormEvent) => { e.preventDefault(); submit(draft); }}>
              <AttachChips files={files} pins={pins} onRemoveFile={(id) => setFiles((f) => f.filter((x) => x.id !== id))} onRemovePin={(id) => setPins((p) => p.filter((x) => x.id !== id))} onSave={(f) => save.mutate(f)} saved={savedAs} />
              {read.isPending ? <div className="muted small" role="status">Reading the files…</div> : null}
              <ErrorNote error={read.error ?? save.error} />
              {usable.length && !send.isPending ? (
                <div className="chips suggest" aria-label="Attachment suggestions">
                  <button type="button" className="chip-btn" onClick={() => submit('Read the attached files and draft a workflow from them. Ask me about anything that is unclear or cut off.')}><Icon name="report" size={13} />Draft from my attachments</button>
                </div>
              ) : null}
              {state.messages.length > 1 && !send.isPending ? (
                <div className="chips suggest" aria-label="Suggestions">
                  <button type="button" className="chip-btn" onClick={() => submit('Use your recommendations for anything open and draft it now.')}><Icon name="play" size={13} />Draft it</button>
                  {latest ? <button type="button" className="chip-btn" onClick={() => submit('Explain what this draft does and what I still need to set up.')}><Icon name="chat" size={13} />Explain the draft</button> : null}
                  {latest ? <button type="button" className="chip-btn" onClick={() => submit('Check this draft for gaps: failure paths with no handling, approvals with no timeout, and steps that could act twice. Suggest fixes; do not change it yet.')}><Icon name="search" size={13} />Check for gaps</button> : null}
                </div>
              ) : null}
              <div
                className={`composer-box ${dragging ? 'drop' : ''}`}
                onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(true); } }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); }}
              >
                <textarea
                  ref={composer}
                  rows={2}
                  aria-label="Message"
                  aria-describedby="composer-meta"
                  maxLength={MAX_TEXT}
                  placeholder={lastAsk ? 'Answer above, or type here…' : state.messages.length ? 'Ask for a change, or say “draft it”…' : 'Describe the workflow you need…'}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={onKey}
                  onPaste={(e) => { if (e.clipboardData.files.length) { e.preventDefault(); addFiles(e.clipboardData.files); } }}
                />
                <div className="composer-foot">
                  <div className="model-ctx">
                    <ModelMenu
                      providers={status.data.providers}
                      provider={using}
                      model={model}
                      onChange={setChoice}
                      modelsUrl="/v1/builder/models"
                      purpose="building workflows"
                    />
                    <ContextMenu turns={turns} provider={using} model={model ?? status.data.providers.find((p) => p.id === using)?.model} messages={state.messages.length} bytes={bytes} pending={send.isPending} />
                  </div>
                  <div className="row attach-actions">
                    <input ref={picker} type="file" multiple hidden accept={ACCEPT} onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />
                    <button type="button" className="small-btn attach-btn" disabled={send.isPending || read.isPending || files.length >= MAX_FILES} title={`Attach up to ${MAX_FILES} files (text, CSV, JSON, YAML, SQL, code, PDF, DOCX, XLSX; 10 MB each)`} onClick={() => picker.current?.click()}><Icon name="plus" size={13} />Attach files</button>
                    <button type="button" className="small-btn attach-btn" disabled={send.isPending} title="Tell the builder which tools, MCP servers, skills or datasets to use" onClick={() => setPicking(true)}><Icon name="tool" size={13} />Tools{pins.length ? ` (${pins.length})` : ''}</button>
                  </div>
                  <button type="submit" className="primary composer-send" disabled={!draft.trim() || send.isPending} aria-busy={send.isPending}><Icon name="notify" size={14} />Send</button>
                </div>
              </div>
              <div id="composer-meta" className="composer-meta muted">
                <span><kbd>Enter</kbd> sends · <kbd>Shift</kbd>+<kbd>Enter</kbd> adds a line</span>
                {draft.length > MAX_TEXT * 0.8 ? <span className={draft.length >= MAX_TEXT ? 'bad-text' : ''}>{draft.length.toLocaleString()} / {MAX_TEXT.toLocaleString()}</span> : null}
              </div>
            </form>
          </section>
          {shown ? <DraftPanel p={shown} onClose={() => setState((s) => ({ ...s, shown: undefined }))} /> : null}
        </div>
      )}
    </>
  );
}

/**
 * Session meter above the conversation: tokens the provider reported for every turn so far, the
 * last turn, and how close the conversation is to the size the server accepts. Input counts every
 * lookup round of a turn (each re-sends the context), so it grows faster than the text you see.
 * The window size comes from the provider's model list and the cost from GitHub's published Copilot
 * rates; where either is unknown it says so and is never guessed.
 */
function ContextMenu({ turns, provider, model, messages, bytes, pending }: { turns: TurnStat[]; provider?: string; model?: string; messages: number; bytes: number; pending: boolean }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); };
  }, [open]);
  const last = turns[turns.length - 1];
  const sum = (f: keyof Usage) => total(turns, f);
  const all = USAGE_FIELDS.map((f) => sum(f));
  const grand = all.every((n) => n === null) ? null : (sum('input_tokens') ?? 0) + (sum('output_tokens') ?? 0);
  const lastTokens = last ? (last.usage.input_tokens ?? 0) + (last.usage.output_tokens ?? 0) : null;
  // The model's real window (Copilot's own model list) against what the last call sent; the server's size limits are the fallback.
  const lastModel = last?.model ?? model;
  const catalog = useQuery({ queryKey: ['builder-models', provider], queryFn: () => api<{ models: Array<{ id: string; context_window?: number }> }>(`/v1/builder/models?provider=${encodeURIComponent(provider!)}`), enabled: open && Boolean(provider), staleTime: 600_000, retry: false });
  const windowSize = catalog.data?.models.find((m) => m.id === lastModel)?.context_window ?? null;
  const used = last?.context_tokens ?? null;
  const quota = useQuery({ queryKey: ['copilot-quota'], queryFn: () => api<CopilotQuotaInfo>('/v1/copilot/quota'), enabled: open && provider === 'opencode', staleTime: 60_000, retry: false });
  const credits = quota.data?.ok ? quota.data.quotas.find((q) => !q.unlimited && q.entitlement !== null) : undefined;
  const costs = turns.map((t) => t.cost);
  const known = costs.filter((c): c is Cost => Boolean(c));
  const spent = known.length ? { credits: known.reduce((a, c) => a + c.credits, 0), usd: known.reduce((a, c) => a + c.usd, 0), partial: known.length < costs.length } : null;
  const tokenFill = windowSize && used !== null ? used / windowSize : null;
  const fill = tokenFill ?? Math.max(messages / MAX_MESSAGES, bytes / MAX_BYTES);
  const full = fill >= 0.8;
  const pct = messages ? Math.max(1, Math.round(fill * 100)) : 0;
  const turnsLabel = turns.length ? `${turns.length} turn${turns.length === 1 ? '' : 's'}` : pending ? 'first turn running' : 'no turns yet';
  const cells: Array<{ label: string; value: number | null; hint: string }> = [
    { label: 'Input', value: sum('input_tokens'), hint: 'Tokens sent to the model across all turns, including each lookup round' },
    { label: 'Output', value: sum('output_tokens'), hint: 'Tokens the model wrote across all turns' },
    { label: 'Cached', value: sum('cache_read_tokens'), hint: 'Input tokens served from the provider’s prompt cache' },
  ];
  return (
    <div className="ctx-wrap" ref={wrap}>
      <button type="button" className={`ctx-btn${full ? ' warn' : ''}`} aria-label={`Context: ${messages ? `${pct}% full` : 'empty'}`} aria-expanded={open} aria-haspopup="dialog" title="Context window" onClick={() => setOpen((o) => !o)}>
        <svg className="ctx-ring" width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
          <circle className="ctx-track" cx="10" cy="10" r="8" />
          <circle className="ctx-fill" cx="10" cy="10" r="8" pathLength="100" strokeDasharray="100" strokeDashoffset={100 - Math.min(100, pct)} />
        </svg>
      </button>
      {open ? (
        <div className="ctx-pop" role="dialog" aria-label="Context window">
          <div className="ctx-head">
            <span className="ctx-title">Context window</span>
            <span className={full ? 'warn-text' : 'muted'}>{messages ? `${pct}% full` : 'empty'}{full ? ' · start over soon' : ''}</span>
          </div>
          <div className="ctx-meter" aria-hidden="true"><span style={{ width: `${Math.min(100, pct)}%` }} /></div>
          {tokenFill !== null ? <div className="muted small" title={`${exact(used)} of ${exact(windowSize)} tokens; the model's window as ${provider === 'opencode' ? 'Copilot' : 'the provider'} lists it`}>{compact(used)} of {compact(windowSize)} tokens · {compact(Math.max(0, windowSize! - used!))} left</div> : null}
          <div className="muted small">{messages} of {MAX_MESSAGES} messages · {(bytes / 1000).toFixed(0)} of {(MAX_BYTES / 1000).toFixed(0)} KB</div>
          <div className="usage-main">
            <div className="usage-total">
              <span className="usage-label">Session tokens</span>
              <strong className="usage-value" title={exact(grand)}>{compact(grand)}</strong>
              <span className="muted small">{turnsLabel}</span>
            </div>
            <dl className="usage-cells">
              {cells.map((c) => (
                <div key={c.label} title={`${c.hint}. ${exact(c.value)}`}>
                  <dt>{c.label}</dt>
                  <dd>{compact(c.value)}</dd>
                </div>
              ))}
              <div title={spent ? `${spent.credits.toFixed(2)} AI Credits at GitHub's published rates for each model${spent.partial ? '; turns on a model without a known rate are not counted' : ''}` : 'No price is known for this provider or model, so none is guessed'}>
                <dt>Cost</dt>
                <dd className={spent ? undefined : 'muted'}>{spent ? `${spent.partial ? '≥ ' : ''}$${spent.usd < 0.01 ? spent.usd.toFixed(4) : spent.usd.toFixed(2)}` : 'unavailable'}</dd>
              </div>
            </dl>
            {credits ? (
              <div className="muted small" title={`Your Copilot allowance from GitHub${quota.data?.reset_date ? `; resets ${String(quota.data.reset_date).slice(0, 10)}` : ''}`}>
                Copilot {credits.name.replace(/_/g, ' ')}: {credits.remaining !== null ? `${compact(credits.remaining)} left of ${compact(credits.entitlement)}` : `${compact(credits.used)} of ${compact(credits.entitlement)} used`}{quota.data?.reset_date ? ` · resets ${String(quota.data.reset_date).slice(0, 10)}` : ''}
              </div>
            ) : null}
          </div>
          <div className="usage-foot muted small">
            <span className="mono" title="Provider and model used for the next turn">{provider ?? '—'}{model ? ` · ${model}` : ''}</span>
            {last ? <span title={`Input ${exact(last.usage.input_tokens)}, output ${exact(last.usage.output_tokens)}`}>Last turn {compact(lastTokens)} tokens · {seconds(last.ms)}</span> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Compact per-turn line under the builder's reply. */
function TurnMeta({ s }: { s: TurnStat }) {
  const cached = s.usage.cache_read_tokens;
  return (
    <div className="turn-meta muted" title={`Input ${exact(s.usage.input_tokens)}, output ${exact(s.usage.output_tokens)}, cached ${exact(cached)}`}>
      {compact(s.usage.input_tokens)} in · {compact(s.usage.output_tokens)} out{cached ? ` · ${compact(cached)} cached` : ''} · {seconds(s.ms)} · <span className="mono">{s.model}</span>
    </div>
  );
}

/**
 * A sent message carries attached file text and pinned items after what the person typed (see
 * src/builder/attachments.ts and pinnedNote in builder.ts). The bubble shows the words and chips, not the file text.
 */
function splitUser(text: string): { say: string; files: string[]; pinned: string[] } {
  const cut = [text.indexOf('\n\nThe person pinned these workspace items'), text.indexOf('\n\nThe person attached ')].filter((i) => i >= 0);
  if (!cut.length) return { say: text, files: [], pinned: [] };
  const rest = text.slice(Math.min(...cut));
  const pinnedBlock = rest.match(/pinned these workspace items[^\n]*\n((?:- [^\n]*\n?)+)/)?.[1] ?? '';
  return {
    say: text.slice(0, Math.min(...cut)),
    files: [...rest.matchAll(/<attachment name="([^"]*)"/g)].map((m) => m[1]!),
    pinned: pinnedBlock.split('\n').filter(Boolean).map((l) => l.replace(/^- /, '').replace(/ \(.*$/, '')),
  };
}

function MessageView({ m, proposals, tools, registered, onRegistered, mcps, conns, openAsk, busy, onAnswer, onShow, shown, stat }: {
  m: Message;
  stat?: TurnStat;
  proposals: Record<string, Proposal>;
  tools: Record<string, ToolProposal>;
  registered: Record<string, number>;
  onRegistered: (id: string, revision: number) => void;
  mcps: Record<string, McpProposal>;
  conns: Record<string, McpConnectionProposal>;
  openAsk?: string;
  busy: boolean;
  onAnswer: (text: string) => void;
  onShow: (id: string) => void;
  shown?: string;
}) {
  if (m.role === 'user') {
    const text = m.content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('\n\n');
    const { say, files, pinned } = splitUser(text);
    return text ? (
      <div className="bubble user">
        {say}
        {files.length || pinned.length ? (
          <ul className="attach-chips" aria-label="Attached">
            {files.map((n, i) => <li key={`f${i}`} className="attach-chip"><Icon name="report" size={13} /><span className="attach-name">{n}</span></li>)}
            {pinned.map((n, i) => <li key={`p${i}`} className="attach-chip"><Icon name="tool" size={13} /><span className="attach-name">{n}</span></li>)}
          </ul>
        ) : null}
      </div>
    ) : null;
  }
  // Consecutive lookup notes collapse into one run log so a long turn reads as its replies, not its tool calls.
  const items: Array<{ note: boolean; node: ReactNode; retry?: boolean }> = [];
  const push = (note: boolean, node: ReactNode, retry?: boolean) => items.push({ note, node, retry });
  const grouped = () => {
    const out: ReactNode[] = [];
    for (let i = 0; i < items.length; ) {
      if (!items[i]!.note) { out.push(items[i]!.node); i++; continue; }
      let j = i;
      while (j < items.length && items[j]!.note) j++;
      const run = items.slice(i, j);
      const retries = run.filter((r) => r.retry).length;
      out.push(
        <details key={`l${i}`} className="run-log">
          <summary>
            <Icon name="chev" size={14} className="run-chev" />
            <strong>{run.length === 1 ? '1 step' : `${run.length} steps`}</strong>
            <span className="muted">{retries ? `· ${retries} fixed after the compiler` : '· workspace lookups'}</span>
          </summary>
          <ol className="run-steps">
            {run.map((r, k) => (
              <li key={k} className={r.retry ? 'retry' : ''}>
                <span className="run-dot" aria-hidden="true"><Icon name={r.retry ? 'undo' : 'check'} size={11} /></span>
                {r.node}
              </li>
            ))}
          </ol>
        </details>,
      );
      i = j;
    }
    return out;
  };
  m.content.forEach((b, i) => {
        if (b.type === 'text') return void (b.text.trim() ? push(false, <div key={i} className="reply"><Markdown className="bubble assistant" text={b.text} /><CopyButton text={b.text} /></div>) : null);
        if (b.type !== 'tool_use') return;
        if (b.name === 'ask_user') return void push(false, <Questions key={i} intro={b.input.intro} questions={b.input.questions ?? []} open={b.id === openAsk} busy={busy} onAnswer={onAnswer} />);
        if (b.name === 'propose_tool') {
          const t = tools[b.id];
          return void (t ? push(false, <ToolCard key={i} t={t} registered={registered[b.id]} onRegistered={(rev) => onRegistered(b.id, rev)} busy={busy} onAnswer={onAnswer} />) : push(true, <span key={i}>Drafted a tool spec the server sent back; fixing it</span>, true));
        }
        if (b.name === 'propose_mcp_server') {
          const t = mcps[b.id];
          return void (t ? push(false, <McpCard key={i} t={t} busy={busy} onAnswer={onAnswer} />) : push(true, <span key={i}>Drafted an MCP server the server sent back; fixing it</span>, true));
        }
        if (b.name === 'propose_mcp_connection') {
          const t = conns[b.id];
          return void (t ? push(false, <McpConnectionCard key={i} t={t} busy={busy} onAnswer={onAnswer} />) : push(true, <span key={i}>Drafted an MCP connection the server sent back; fixing it</span>, true));
        }
        if (b.name === 'propose_workflow') {
          const p = proposals[b.id];
          if (!p) return void push(true, <span key={i}>Drafted a version the compiler sent back; fixing it</span>, true);
          const on = shown === b.id;
          return void push(false, (
            <button key={i} type="button" className={`draft-tile ${on ? 'on' : ''}`} onClick={() => onShow(b.id)} aria-pressed={on}>
              <span className="draft-tile-icon" aria-hidden="true"><Icon name="check" size={18} /></span>
              <span className="draft-tile-text">
                <strong>{p.name ?? p.id}</strong>
                <span className="muted small">
                  Compiles · {p.nodes.length} step{p.nodes.length === 1 ? '' : 's'} · {Object.keys(p.files).length} files
                  {p.missing.length ? <> · <span className="warn-text">{p.missing.length} to set up</span></> : null}
                </span>
              </span>
              <span className="draft-tile-go">{on ? 'Reviewing' : 'Review'}<Icon name="chev" size={14} /></span>
            </button>
          ));
        }
        const label = LOOKUPS[b.name];
        const what = b.input.ref ?? b.input.id ?? b.input.slug;
        if (label) push(true, <span key={i}>{label}{what ? <> <code>{String(what)}</code></> : null}</span>);
  });
  const body = grouped();
  if (!body.length && !stat) return null;
  return (
    <div className="agent-turn">
      <span className="agent-av" aria-hidden="true"><BrandMark size={28} /></span>
      <div className="agent-body">
        {body}
        {stat ? <TurnMeta s={stat} /> : null}
      </div>
    </div>
  );
}

/** Copies one reply; says so for a moment, and says nothing when the clipboard is blocked. */
function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="small-btn copy"
      onClick={() => navigator.clipboard?.writeText(text).then(() => { setDone(true); window.setTimeout(() => setDone(false), 1500); }, () => undefined)}
    >
      {done ? 'Copied' : 'Copy'}
    </button>
  );
}

type Registered = { ref: string; revision: number; changed: boolean };
const registerTool = (t: ToolProposal) => api<Registered>('/v1/builder/register-tool', { method: 'POST', body: { tool: t.spec } });
const continueText = (done: Registered[]) => `I registered ${done.map((r) => `${r.ref} (revision ${r.revision})`).join(', ')}. Continue.`;

/** One proposed tool: what it runs and which secret it needs. */
function ToolFacts({ t }: { t: ToolProposal }) {
  const tr = t.spec.transport ?? {};
  return (
    <>
      <strong className="mono">{t.ref}</strong> <Badge tone="ok">{t.spec.effect}</Badge> {t.exists ? <Badge tone="warn">new revision</Badge> : null}
      <div className="muted small">{tr.kind === 'mcp-stdio' ? `MCP: ${(tr.command ?? []).join(' ')} → ${tr.tool}` : tr.kind === 'mcp-streamable-http' ? `MCP connection ${tr.connection} → ${tr.tool}` : `${tr.method} ${tr.url}`}</div>
      {t.credential ? <div className="muted small">Secret <code>{t.credential.name}</code>: {t.credential.set ? 'set' : 'not set yet (Secrets page)'}</div> : null}
    </>
  );
}

/** A tool the builder proposes: an admin confirms to register it (a new revision when it exists), then continues the chat. */
function ToolCard({ t, registered, onRegistered, busy, onAnswer }: { t: ToolProposal; registered?: number; onRegistered: (revision: number) => void; busy: boolean; onAnswer: (text: string) => void }) {
  const qc = useQueryClient();
  const reg = useMutation({
    mutationFn: () => registerTool(t),
    onSuccess: (r) => {
      onRegistered(r.revision);
      void qc.invalidateQueries({ queryKey: ['tools'] });
    },
  });
  const revision = reg.data?.revision ?? registered;
  return (
    <div className="draft-card">
      <div>
        <ToolFacts t={t} />
        {revision !== undefined ? <div className="ok-note" role="status">{reg.data && !reg.data.changed ? `Already registered (revision ${revision}).` : `Registered revision ${revision}.`}</div> : null}
        {reg.error ? <ErrorNote error={reg.error} /> : null}
      </div>
      {revision !== undefined
        ? <button type="button" className="primary" disabled={busy} onClick={() => onAnswer(continueText([{ ref: t.ref, revision, changed: true }]))}>Continue</button>
        : <button type="button" className="primary" disabled={reg.isPending} onClick={() => reg.mutate()}>Register tool</button>}
    </div>
  );
}

/**
 * Asks to register the tools the builder is waiting on, without scrolling back to their cards.
 * Registering adds them to the workspace catalog (admin only); it publishes nothing, and nothing
 * checks the command or URL works until a run calls the tool.
 */
function RegisterDialog({ tools, busy, onRegistered, onClose, onContinue }: { tools: ToolProposal[]; busy: boolean; onRegistered: (id: string, revision: number) => void; onClose: () => void; onContinue: (text: string) => void }) {
  const qc = useQueryClient();
  const ref = useRef<HTMLDialogElement>(null);
  const primary = useRef<HTMLButtonElement>(null);
  // showModal focuses the first button; the confirming one is the likely answer.
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    primary.current?.focus();
  }, []);
  // One at a time, so a refused spec stops the rest and those already registered stay registered.
  // They are recorded only at the end: recording one empties the waiting list, which closes this dialog.
  const reg = useMutation({
    mutationFn: async () => {
      const done: Array<[ToolProposal, Registered]> = [];
      try {
        for (const t of tools) done.push([t, await registerTool(t)]);
      } catch (e) {
        done.forEach(([t, r]) => onRegistered(t.tool_use_id, r.revision));
        throw e;
      }
      return done;
    },
    onSuccess: (done) => {
      done.forEach(([t, r]) => onRegistered(t.tool_use_id, r.revision));
      onContinue(continueText(done.map(([, r]) => r)));
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: ['tools'] }),
  });
  const n = tools.length;
  return (
    <dialog ref={ref} className="dialog" aria-labelledby="register-title" onClose={onClose}>
      <h2 id="register-title">Register {n === 1 ? 'this tool' : `${n} tools`} to continue</h2>
      <p className="muted small">The builder cannot compile a workflow that uses an unregistered tool. Registering adds {n === 1 ? 'it' : 'them'} to this workspace (admins only) and publishes nothing. Azhi does not check that the command or URL works; a run that calls {n === 1 ? 'it' : 'one'} fails if it does not.</p>
      <ul className="dialog-list">
        {tools.map((t) => <li key={t.tool_use_id} className="draft-card"><div><ToolFacts t={t} />{t.summary ? <div className="small">{t.summary}</div> : null}</div></li>)}
      </ul>
      <ErrorNote error={reg.error} />
      <div className="row dialog-actions">
        <button type="button" onClick={() => ref.current?.close()} disabled={reg.isPending}>Not now</button>
        <button ref={primary} type="button" className="primary" disabled={reg.isPending || busy} aria-busy={reg.isPending} onClick={() => reg.mutate()}>{reg.isPending ? 'Registering…' : 'Register and continue'}</button>
      </div>
    </dialog>
  );
}

/** Asked when the assistant hands a new request to a builder that still holds an earlier conversation. */
function FreshDialog({ onClear, onClose }: { onClear: () => void; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const primary = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    primary.current?.focus();
  }, []);
  return (
    <dialog ref={ref} className="dialog" aria-labelledby="fresh-title" onClose={onClose}>
      <h2 id="fresh-title">Start a new conversation?</h2>
      <p className="muted small">The assistant sent a new request, and the builder still holds an earlier conversation. Clearing it discards that conversation and its drafts; published and saved workflows are not affected. The new request stays in the composer either way.</p>
      <div className="row dialog-actions">
        <button type="button" onClick={() => ref.current?.close()}>Keep the conversation</button>
        <button ref={primary} type="button" className="danger" onClick={onClear}>Clear and start anew</button>
      </div>
    </dialog>
  );
}

/** An MCP server the builder proposes, like `opencode mcp add`: confirming adds it to the library, then offers to use it in the workflow. */
function McpCard({ t, busy, onAnswer }: { t: McpProposal; busy: boolean; onAnswer: (text: string) => void }) {
  const qc = useQueryClient();
  const add = useMutation({
    // A server fetched from a marketplace is sent by id, so the server fetches the definition again.
    mutationFn: () => api<{ slug: string; status: string }>('/v1/builder/register-mcp', { method: 'POST', body: { server: { slug: t.slug, name: t.name, description: '', scope: t.scope, ...(t.workflow ? { workflow: t.workflow } : {}), ...(t.marketplace_id ? { marketplace_id: t.marketplace_id } : { definition: t.definition }) } } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['portable-assets'] }),
  });
  const d = t.definition;
  return (
    <div className="draft-card">
      <div>
        <strong className="mono">{t.slug}</strong> <Badge tone="ok">{t.scope === 'project' ? `project · ${t.workflow}` : 'global'}</Badge> {t.runs_code ? <Badge tone="warn">runs on a worker</Badge> : null}
        <div className="muted small">{d.transport === 'remote' ? `Hosted: ${d.url}` : `Runs: ${(d.command ?? []).join(' ')}`}{t.source ? ` · from ${t.source}` : ''}</div>
        {t.needs.length ? <div className="muted small">Set <code>{t.needs.map((n) => n.name).join(', ')}</code> where the harness runs. Values are never stored in Azhi.</div> : null}
        {add.data ? <div className="ok-note" role="status">Added to the library ({add.data.status}).</div> : null}
        {add.error ? <ErrorNote error={add.error} /> : null}
      </div>
      {add.data
        ? <button type="button" className="primary" disabled={busy} onClick={() => onAnswer(`I added the MCP server ${t.slug}. Use it in the workflow.`)}>Use in this workflow</button>
        : <button type="button" className="primary" disabled={add.isPending} onClick={() => add.mutate()}>{t.runs_code ? 'Add (admin)' : 'Add MCP server'}</button>}
    </div>
  );
}

/** A hosted MCP server the builder proposes to connect to the gateway: an admin's click creates it and opens sign-in. */
function McpConnectionCard({ t, busy, onAnswer }: { t: McpConnectionProposal; busy: boolean; onAnswer: (text: string) => void }) {
  const qc = useQueryClient();
  const win = useRef<Window | null>(null);
  const [link, setLink] = useState<string>();
  const create = useMutation({
    mutationFn: () => api<McpStatus & { authorization_url?: string }>('/v1/mcp/connections', { method: 'POST', body: { name: t.name, url: t.url, auth_kind: t.auth_kind } }),
    onSuccess: (r) => {
      if (r.authorization_url && !pointSignIn(win.current, r.authorization_url)) setLink(r.authorization_url);
      void qc.invalidateQueries({ queryKey: ['mcp-connections'] });
    },
    onError: () => closeSignIn(win.current),
  });
  const live = useMcpConnection(create.data?.id);
  const now = live.data ?? create.data;
  return (
    <div className="draft-card">
      <div>
        <strong className="mono">{t.name}</strong> <Badge tone="ok">{t.auth_kind === 'oauth' ? 'OAuth' : 'no sign-in'}</Badge> {now ? <McpStatusBadge c={now} /> : null}
        <div className="muted small">{t.url}</div>
        {now?.status === 'authorizing' ? <div className="muted small">Approve access in the sign-in window.{link ? <> Did not open? <a href={link} target="_blank" rel="noreferrer">Continue sign-in</a>.</> : null}</div> : null}
        {now?.status === 'ready' ? <div className="ok-note" role="status">Connected. <Link to="/ui/tools">Discover its tools on the Tools page</Link> to use them in a workflow.</div> : null}
        {now && (now.status === 'error' || now.status === 'disconnected') ? <div className="error">{now.last_error ?? 'Sign-in did not finish.'} Reconnect it from the Connections page.</div> : null}
        <ErrorNote error={create.error} />
      </div>
      {now?.status === 'ready'
        ? <button type="button" className="primary" disabled={busy} onClick={() => onAnswer(`I connected the MCP server ${t.name} to the gateway. Continue.`)}>Continue</button>
        : <button type="button" className="primary" disabled={create.isPending || Boolean(create.data)} onClick={() => { win.current = t.auth_kind === 'oauth' ? openSignInWindow() : null; create.mutate(); }}>{t.auth_kind === 'oauth' ? 'Connect and sign in (admin)' : 'Connect (admin)'}</button>}
    </div>
  );
}

/** One round of the builder's questions: options to pick, and a free answer for each. */
function Questions({ intro, questions, open, busy, onAnswer }: { intro?: string; questions: Question[]; open: boolean; busy: boolean; onAnswer: (text: string) => void }) {
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  const toggle = (q: Question, o: string) =>
    setPicked((p) => {
      const cur = p[q.id] ?? [];
      return { ...p, [q.id]: q.multiple ? (cur.includes(o) ? cur.filter((x) => x !== o) : [...cur, o]) : cur[0] === o ? [] : [o] };
    });
  const answerOf = (q: Question) => [...(picked[q.id] ?? []), ...(other[q.id]?.trim() ? [other[q.id]!.trim()] : [])].join('; ');
  const answered = questions.filter((q) => answerOf(q));
  const send = () => onAnswer(questions.map((q) => `${q.question}\n→ ${answerOf(q) || '(no preference, use your recommendation)'}`).join('\n\n'));
  // With focus on one question's options, its number keys pick an option (never while typing).
  const onKeys = (q: Question) => (e: KeyboardEvent<HTMLDivElement>) => {
    const n = Number(e.key);
    const o = q.options?.[n - 1];
    if (!o || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    toggle(q, o);
  };
  const Root = open ? 'div' : 'details';
  return (
    <Root className={`questions ${open ? '' : 'closed'}`}>
      {open ? null : <summary>The builder asked {questions.length} question{questions.length === 1 ? '' : 's'}</summary>}
      {intro ? <p className="q-intro">{intro}</p> : null}
      <ol>
        {questions.map((q, qi) => (
          <li key={q.id}>
            {open && questions.length > 1 ? <div className="q-count muted">Question {qi + 1} of {questions.length}</div> : null}
            <div className="q-text">{q.question}</div>
            {q.why ? <div className="muted small">{q.why}</div> : null}
            {open ? (
              <>
                {q.options?.length ? (
                  <div className="q-options" role={q.multiple ? 'group' : 'radiogroup'} aria-label={q.question} onKeyDown={onKeys(q)}>
                    {q.options.map((o, oi) => {
                      const on = (picked[q.id] ?? []).includes(o);
                      // The builder marks its pick "(recommended)" in the option text; it shows as a tag instead.
                      const rec = /\s*\(recommended\)\s*$/i.test(o);
                      return (
                        <button key={o} type="button" className={`option ${on ? 'on' : ''}`} role={q.multiple ? 'checkbox' : 'radio'} aria-checked={on} onClick={() => toggle(q, o)}>
                          <kbd className="option-key" aria-hidden="true">{oi + 1}</kbd>
                          <span className="option-text">{rec ? o.replace(/\s*\(recommended\)\s*$/i, '') : o}</span>
                          {rec ? <span className="option-rec">Recommended</span> : null}
                        </button>
                      );
                    })}
                  </div>
                ) : null}
                <input type="text" aria-label={`Your answer: ${q.question}`} placeholder={q.options?.length ? 'Or write your own…' : 'Your answer…'} value={other[q.id] ?? ''} onChange={(e) => setOther((x) => ({ ...x, [q.id]: e.target.value }))} />
              </>
            ) : null}
          </li>
        ))}
      </ol>
      {open ? (
        <div className="row">
          <button type="button" className="primary" disabled={busy || !answered.length} onClick={send}>Send answers</button>
          <button type="button" className="link" disabled={busy} onClick={() => onAnswer('Use your recommendations for anything open and draft it now.')}>Skip, just draft it</button>
          <span className="muted small">{answered.length} of {questions.length} answered</span>
        </div>
      ) : null}
    </Root>
  );
}

function DraftPanel({ p, onClose }: { p: Proposal; onClose: () => void }) {
  const { navigate } = useRoute();
  const qc = useQueryClient();
  const paths = Object.keys(p.files).sort((a, b) => (a === 'workflow.yaml' ? -1 : b === 'workflow.yaml' ? 1 : a.localeCompare(b)));
  const [file, setFile] = useState<string>('workflow.yaml');
  const [tab, setTab] = useState<'graph' | 'files'>('graph');
  // Which steps take keys from a shared context, from what the compiler recorded for each.
  const shared = p.nodes.flatMap((n) => (n.inputParts ?? []).filter((x) => x.source.startsWith('context:')).map((x) => ({ node: n.id, bundle: x.source.slice('context:'.length), key: x.key })));
  const save = useMutation({
    mutationFn: async () => {
      const r = await api<{ ok: boolean; errors?: string[]; version?: { id: string; workflow: string; version: number } }>('/v1/builder/save', { method: 'POST', body: { files: p.files, new_version_of: p.new_version_of } });
      // Workers run signed packages only; the workflow page offers signing again if this fails.
      if (r.ok && r.version) await signVersion(r.version.id).catch(() => undefined);
      return r;
    },
    onSuccess: (r) => {
      if (!r.ok || !r.version) return;
      void qc.invalidateQueries({ queryKey: ['workflows'] });
      void qc.invalidateQueries({ queryKey: ['versions', r.version.workflow] });
      navigate(`/ui/workflows/${encodeURIComponent(r.version.workflow)}/edit?from=${encodeURIComponent(r.version.id)}`);
    },
  });
  return (
    <section className="panel draft" aria-label="Draft workflow">
      <header className="panel-head draft-head">
        <div>
          <div className="draft-eyebrow">Review draft{p.new_version_of ? ` · new version of ${p.new_version_of}` : ''}</div>
          <h2>{p.name ?? p.id} <span className="muted small mono">{p.id}</span></h2>
        </div>
        <button type="button" className="link small" onClick={onClose}>Hide</button>
      </header>
      <ul className="draft-checks" aria-label="Checks">
        <li className={p.blockers.length ? 'bad' : 'ok'}><span className="run-dot" aria-hidden="true"><Icon name={p.blockers.length ? 'alert' : 'check'} size={11} /></span>{p.blockers.length ? `Blocked by ${p.blockers.length} problem${p.blockers.length === 1 ? '' : 's'}` : 'Compiles'} · {p.nodes.length} step{p.nodes.length === 1 ? '' : 's'} · {paths.length} file{paths.length === 1 ? '' : 's'}</li>
        <li className={p.missing.length ? 'warn' : 'ok'}><span className="run-dot" aria-hidden="true"><Icon name={p.missing.length ? 'alert' : 'check'} size={11} /></span>{p.missing.length ? `${p.missing.length} thing${p.missing.length === 1 ? '' : 's'} to set up before it can run` : 'Nothing to set up'}</li>
        <li className={p.warnings.length ? 'warn' : 'ok'}><span className="run-dot" aria-hidden="true"><Icon name={p.warnings.length ? 'alert' : 'check'} size={11} /></span>{p.warnings.length ? `${p.warnings.length} warning${p.warnings.length === 1 ? '' : 's'}` : 'No warnings'}</li>
        {shared.length ? <li className="ok"><span className="run-dot" aria-hidden="true"><Icon name="flow" size={11} /></span>Shared context: {[...new Set(shared.map((s) => s.bundle))].join(', ')}</li> : null}
      </ul>
      {p.summary ? <p className="draft-summary">{p.summary}</p> : null}
      {shared.length ? (
        <ul className="muted small draft-context" aria-label="Shared context">
          {[...new Set(shared.map((s) => s.node))].map((node) => <li key={node}>{node} takes {[...new Set(shared.filter((s) => s.node === node).map((s) => s.bundle))].map((b) => `${shared.filter((s) => s.node === node && s.bundle === b).map((s) => s.key).join(', ')} from ${b}`).join('; ')}</li>)}
        </ul>
      ) : null}
      {p.missing.length || p.blockers.length ? (
        <div className="draft-todo">
          <strong>Before it can run</strong>
          <ul>
            {p.missing.map((m, i) => <li key={`m${i}`}>Set up {m.kind} <code>{m.name}</code> (used by {m.node})</li>)}
            {p.blockers.map((b, i) => <li key={`b${i}`}>{b.node ? `${b.node}: ` : ''}{b.message}</li>)}
          </ul>
        </div>
      ) : null}
      {p.warnings.length ? (
        <ul className="muted small draft-warnings">{p.warnings.map((w, i) => <li key={i}>{w.node ? `${w.node}: ` : ''}{w.message}</li>)}</ul>
      ) : null}
      <div className="tabs seg-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'graph'} onClick={() => setTab('graph')}>Steps</button>
        <button type="button" role="tab" aria-selected={tab === 'files'} onClick={() => setTab('files')}>Files ({paths.length})</button>
      </div>
      {tab === 'graph' ? (
        <div className="draft-canvas"><WorkflowCanvas nodes={p.nodes} height={320} /></div>
      ) : (
        <>
          <div className="file-tabs">
            {paths.map((f) => <button key={f} type="button" className={`chip ${f === file ? 'on' : ''}`} onClick={() => setFile(f)}>{f}</button>)}
          </div>
          <pre className="code" aria-label={`Contents of ${file}`}>{p.files[file] ?? ''}</pre>
        </>
      )}
      <div className="row draft-actions">
        <button type="button" className="primary" disabled={save.isPending} onClick={() => save.mutate()}>{save.isPending ? 'Saving…' : p.new_version_of ? `Save as a new draft of ${p.new_version_of}` : 'Save draft and open the editor'}</button>
        <span className="muted small">Saved unsigned. Sign and publish from the workflow page when it is right.</span>
      </div>
      <ErrorNote error={save.error} />
      {save.data && !save.data.ok ? <div className="error" role="alert">Not saved: {save.data.errors?.join('; ')}</div> : null}
    </section>
  );
}
