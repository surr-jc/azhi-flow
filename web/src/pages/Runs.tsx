import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { api, atLeast, TERMINAL, type Overview, type RunRow, type RunStats, type WorkflowSummary } from '../api';
import { useMe } from '../App';
import { Icon } from '../icons';
import { Link, useRoute } from '../router';
import { ago, ErrorNote, Loading, money, num, PageHead, stateTone, useConfirm, when } from '../ui';

/** Shown only when something is waiting on the signed-in person, so an idle system stays quiet. */
function NeedsYou({ o }: { o: Overview }) {
  if (!o.approvals.mine) return null;
  return (
    <div className="needs-you" role="status">
      <span><b>{num(o.approvals.mine)}</b> approval{o.approvals.mine === 1 ? ' is' : 's are'} waiting for you</span>
      <Link to="/ui/approvals" className="button">Review approvals</Link>
    </div>
  );
}

/** State tabs; each groups the run states it covers. Counts come from /v1/runs/stats for the same filters. */
const TABS: Array<{ key: string; label: string; states: string[] | null; tone?: string }> = [
  { key: '', label: 'All', states: null },
  { key: 'running', label: 'Running', states: ['running', 'queued', 'cancelling'], tone: 'run' },
  { key: 'waiting', label: 'Waiting', states: ['waiting'], tone: 'warn' },
  { key: 'failed', label: 'Failed', states: ['failed', 'delivery_failed', 'expired'], tone: 'bad' },
  { key: 'succeeded', label: 'Succeeded', states: ['succeeded'] },
  { key: 'cancelled', label: 'Cancelled', states: ['cancelled'] },
];
const RANGES: Record<string, { label: string; days?: number }> = { '': { label: 'Any time' }, '24h': { label: 'Last 24 hours', days: 1 }, '7d': { label: 'Last 7 days', days: 7 }, '30d': { label: 'Last 30 days', days: 30 } };
const TRIGGER_ICON: Record<string, string> = { schedule: 'clock', manual: 'person', api: 'flow', slack: 'chat', event: 'notify', test: 'check', subworkflow: 'subworkflow' };
const PER = [25, 50, 100];

const label = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).replaceAll('_', ' ');
const secs = (s: number) => (s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`);
const isOpen = (s: string) => !TERMINAL.includes(s);

/** A short window of the run's inputs around the searched text, so a match on inputs is visible. Plain text. */
function inputMatch(inputs: Record<string, unknown> | undefined, q: string) {
  if (!q || !inputs) return null;
  const text = JSON.stringify(inputs);
  const at = text.toLowerCase().indexOf(q.toLowerCase());
  if (at < 0) return null;
  return `${at > 24 ? '…' : ''}${text.slice(Math.max(0, at - 24), at + q.length + 32)}${at + q.length + 32 < text.length ? '…' : ''}`;
}

/** The one line under a run's name: how far it got, what it waits on, or why it failed. */
function RunNote({ r }: { r: RunRow }) {
  const st = r.steps;
  if (['running', 'cancelling'].includes(r.state) && st) {
    const pct = st.total ? Math.min(100, Math.round(((st.done + 0.5) / st.total) * 100)) : 0;
    return (
      <span className="rt-note rt-prog">
        {st.total ? <span className="rt-track" aria-hidden="true"><i style={{ width: `${pct}%` }} /></span> : null}
        {st.total ? `${st.done} of ${st.total} steps done` : 'Started'}{st.current ? ` · now ${st.current}` : ''}
      </span>
    );
  }
  if (r.state === 'waiting') {
    const why = r.flags?.waiting_reason?.reason;
    return <span className="rt-note warn">Waiting{why ? ` for ${String(why).replaceAll('_', ' ')}` : ''}{st?.current ? ` at ${st.current}` : ''}</span>;
  }
  if (r.state === 'queued') return <span className="rt-note">Queued for a worker</span>;
  if (r.error) {
    const at = st?.current_state === 'failed' && st.current ? ` at ${st.current}` : '';
    return <span className="rt-note bad" title={`${r.error.class}: ${r.error.message}`}>{r.error.class}{at}: {r.error.message}</span>;
  }
  return null;
}

/** Subworkflow runs of an expanded parent, from the parent's run detail. */
function ChildRows({ id, open }: { id: string; open: (id: string) => void }) {
  const d = useQuery({ queryKey: ['run', id], queryFn: () => api<{ children: Array<{ id: string; state: string; trigger: string; created_at: string; ended_at: string | null; workflow: string; version: number }> }>(`/v1/runs/${encodeURIComponent(id)}`) });
  if (!d.data) return <tr className="rt-child"><td colSpan={8} className="muted">{d.error ? 'Could not load subworkflow runs.' : <Loading variant="inline" label="Loading subworkflow runs…" />}</td></tr>;
  return (
    <>
      {d.data.children.map((c) => (
        <tr key={c.id} className="rt-row rt-child" tabIndex={0} onClick={() => open(c.id)} onKeyDown={(e) => e.key === 'Enter' && open(c.id)} aria-label={`${c.workflow} subworkflow run ${c.id}, ${label(c.state)}`}>
          <td><span className={`rt-state ${stateTone(c.state)}`}><span className="rt-dot" />{label(c.state)}</span></td>
          <td><span className="rt-name"><span className="rt-tree" aria-hidden="true">└</span>{c.workflow}<span className="rt-ver">v{c.version}</span></span></td>
          <td className="rt-md"><span className="rt-id">{c.id}</span></td>
          <td className="rt-md"><span className="rt-trig"><Icon name="subworkflow" size={14} />Subworkflow</span></td>
          <td><span title={when(c.created_at)}>{ago(c.created_at)}</span></td>
          <td className="r tnum">{c.ended_at ? secs(Math.round((new Date(c.ended_at).getTime() - new Date(c.created_at).getTime()) / 1000)) : '—'}</td>
          <td className="r rt-md" />
          <td />
        </tr>
      ))}
    </>
  );
}

export function Runs() {
  const { search, navigate } = useRoute();
  const tab = TABS.some((t) => t.key === search.get('state')) ? search.get('state')! : '';
  const workflow = search.get('workflow') ?? '';
  const text = search.get('q') ?? '';
  const range = RANGES[search.get('range') ?? ''] ? search.get('range') ?? '' : '';
  const from = search.get('from') ?? '';
  const to = search.get('to') ?? '';
  const sort = (['created', 'duration', 'cost'].includes(search.get('sort') ?? '') ? search.get('sort') : 'created') as 'created' | 'duration' | 'cost';
  const order = search.get('order') === 'asc' ? 'asc' : 'desc';
  const page = Math.max(0, Number(search.get('page') ?? 1) - 1 || 0);
  const [per, setPer] = useState(() => Number(localStorage.getItem('azhi.runs.per')) || PER[0]!);
  const [typed, setTyped] = useState(text);
  const [custom, setCustom] = useState(Boolean(from || to));
  const [copied, setCopied] = useState('');
  const searchBox = useRef<HTMLInputElement>(null);
  useEffect(() => setTyped(text), [text]);
  const me = useMe();
  const qc = useQueryClient();
  const [ask, dialog] = useConfirm();

  // '/' focuses search from anywhere on the page, unless the person is already typing.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !/INPUT|TEXTAREA|SELECT/.test(t.tagName) && !t.isContentEditable) { e.preventDefault(); searchBox.current?.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  // Dates are local days: from the start of `from` to the end of `to`. A preset range counts back from now.
  const filter = new URLSearchParams({ top_level: 'true' });
  if (workflow) filter.set('workflow', workflow);
  if (text) filter.set('q', text);
  if (from || to) {
    if (from) filter.set('since', new Date(`${from}T00:00:00`).toISOString());
    if (to) filter.set('before', new Date(new Date(`${to}T00:00:00`).getTime() + 86_400_000).toISOString());
  } else if (RANGES[range]?.days) {
    filter.set('since', new Date(Date.now() - RANGES[range]!.days! * 86_400_000).toISOString().replace(/\d\d\.\d{3}Z$/, '00.000Z'));
  }
  const states = TABS.find((t) => t.key === tab)!.states;
  const list = new URLSearchParams(filter);
  list.set('limit', String(per));
  list.set('offset', String(page * per));
  if (states) list.set('state', states.join(','));
  if (sort !== 'created') list.set('sort', sort);
  if (order !== 'desc') list.set('order', order);

  const o = useQuery({ queryKey: ['overview'], queryFn: () => api<Overview>('/v1/overview'), refetchInterval: 5_000 });
  const workflows = useQuery({ queryKey: ['workflows'], queryFn: () => api<WorkflowSummary[]>('/v1/workflows/summary') });
  const stats = useQuery({ queryKey: ['runs', 'stats', filter.toString()], queryFn: () => api<RunStats>(`/v1/runs/stats?${filter}`), refetchInterval: 5_000 });
  const runs = useQuery({ queryKey: ['runs', list.toString()], queryFn: () => api<RunRow[]>(`/v1/runs?${list}`), refetchInterval: 5_000, placeholderData: (prev) => prev });
  const stop = useMutation({
    mutationFn: (id: string) => api(`/v1/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['runs'] }),
  });
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const set = (changes: Record<string, string>, keepPage = false) => {
    const p = new URLSearchParams(search);
    for (const [k, v] of Object.entries(changes)) v ? p.set(k, v) : p.delete(k);
    if (!keepPage) p.delete('page');
    navigate(`/ui/runs${p.size ? `?${p}` : ''}`);
  };
  const count = (s: string[] | null) => (stats.data ? (s ? s.reduce((n, k) => n + (stats.data!.by_state[k] ?? 0), 0) : stats.data.total) : null);
  const total = count(states);
  const pages = total === null ? page + 1 : Math.max(1, Math.ceil(total / per));
  const rows = runs.data ?? [];
  const filtered = Boolean(workflow || text || range || from || to);
  const typical = stats.data?.typical_seconds ?? {};
  const canCancel = atLeast(me.data?.role, 'operator');
  const open = (id: string) => navigate(`/ui/runs/${encodeURIComponent(id)}`);
  // A click on a row opens the run, unless it landed on one of the row's own links or buttons.
  const rowClick = (e: MouseEvent, id: string) => { if (!(e.target as HTMLElement).closest('a, button')) open(id); };
  const clearAll = () => { setCustom(false); navigate(tab ? `/ui/runs?state=${tab}` : '/ui/runs'); };
  const sortBy = (k: typeof sort) => set({ sort: k === 'created' ? '' : k, order: sort === k && order === 'desc' ? 'asc' : '' });
  const copy = (e: MouseEvent, id: string) => {
    e.stopPropagation();
    void navigator.clipboard?.writeText(id).then(() => { setCopied(id); setTimeout(() => setCopied(''), 1500); });
  };
  const rowKey = (e: KeyboardEvent<HTMLTableRowElement>, id: string) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter') open(id);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      ((e.key === 'ArrowDown' ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling) as HTMLElement | null)?.focus();
    }
  };
  const SortHead = ({ k, children, className }: { k: typeof sort; children: string; className?: string }) => (
    <th className={className} aria-sort={sort === k ? (order === 'asc' ? 'ascending' : 'descending') : undefined}>
      <button type="button" className="rt-sort" onClick={() => sortBy(k)}>{children}<Icon name={sort === k && order === 'asc' ? 'up' : 'down'} size={12} /></button>
    </th>
  );

  return (
    <>
      {dialog}
      <PageHead title="Runs" sub="Every workflow run, newest first." actions={<><span className="rt-live"><i aria-hidden="true" />Live</span><Link to="/ui/workflows" className="button primary">Start a run</Link></>} />
      {o.data ? <NeedsYou o={o.data} /> : null}

      <div className="rt-tabs" role="tablist" aria-label="Filter by state">
        {TABS.map((t) => {
          const n = count(t.states);
          return (
            <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} className="rt-tab" onClick={() => set({ state: t.key })}>
              {t.label}<span className={`rt-n tnum${n && t.tone ? ` ${t.tone}` : ''}`}>{n === null ? '·' : num(n)}</span>
            </button>
          );
        })}
      </div>

      <div className="rt-toolbar">
        <form className="rt-search" role="search" onSubmit={(e) => { e.preventDefault(); set({ q: typed.trim() }); }}>
          <Icon name="search" size={16} />
          <input ref={searchBox} type="search" aria-label="Search runs" placeholder="Search inputs or run id" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
          <kbd aria-hidden="true">/</kbd>
        </form>
        <select aria-label="Workflow" className={workflow ? 'set' : ''} value={workflow} onChange={(e) => set({ workflow: e.target.value })}>
          <option value="">All workflows</option>
          {workflows.data?.map((w) => <option key={w.slug} value={w.slug}>{w.slug}</option>)}
        </select>
        <select aria-label="Time range" className={range || custom ? 'set' : ''} value={custom ? 'custom' : range} onChange={(e) => {
          if (e.target.value === 'custom') return setCustom(true);
          setCustom(false);
          set({ range: e.target.value, from: '', to: '' });
        }}>
          {Object.entries(RANGES).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
          <option value="custom">Custom dates…</option>
        </select>
        {custom ? (
          <span className="rt-dates">
            <label>From <input type="date" aria-label="From" value={from} max={to || undefined} onChange={(e) => set({ from: e.target.value, range: '' })} /></label>
            <label>To <input type="date" aria-label="To" value={to} min={from || undefined} onChange={(e) => set({ to: e.target.value, range: '' })} /></label>
          </span>
        ) : null}
      </div>
      {filtered ? (
        <div className="rt-chips">
          {workflow ? <span className="rt-chip">Workflow: {workflow}<button type="button" aria-label="Remove workflow filter" onClick={() => set({ workflow: '' })}><Icon name="close" size={12} /></button></span> : null}
          {text ? <span className="rt-chip">“{text}”<button type="button" aria-label="Clear search" onClick={() => set({ q: '' })}><Icon name="close" size={12} /></button></span> : null}
          {range ? <span className="rt-chip">{RANGES[range]!.label}<button type="button" aria-label="Reset time range" onClick={() => set({ range: '' })}><Icon name="close" size={12} /></button></span> : null}
          {from || to ? <span className="rt-chip">{from || '…'} to {to || 'now'}<button type="button" aria-label="Clear dates" onClick={() => { setCustom(false); set({ from: '', to: '' }); }}><Icon name="close" size={12} /></button></span> : null}
          <button type="button" className="linkish small" onClick={clearAll}>Clear all</button>
        </div>
      ) : null}
      <ErrorNote error={runs.error ?? stop.error} />

      <div className="rt-frame">
        <div className="table-wrap">
          <table className="rt-table">
            <colgroup><col className="rt-c-state" /><col /><col className="rt-c-id rt-md" /><col className="rt-c-trig rt-md" /><col className="rt-c-when" /><col className="rt-c-dur" /><col className="rt-c-cost rt-md" /><col className="rt-c-acts" /></colgroup>
            <thead>
              <tr>
                <th>State</th><th>Workflow</th><th className="rt-md">Run id</th><th className="rt-md">Trigger</th>
                <SortHead k="created">Started</SortHead><SortHead k="duration" className="r">Duration</SortHead><SortHead k="cost" className="r rt-md">Cost</SortHead>
                <th><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {!runs.data && !runs.error ? Array.from({ length: 6 }, (_, i) => (
                <tr key={i} className="rt-skel" aria-hidden="true"><td colSpan={8}><span /><span /></td></tr>
              )) : null}
              {runs.data && !rows.length ? (
                <tr className="rt-empty-row"><td colSpan={8}>
                  <div className="rt-empty">
                    <b>{filtered || tab ? 'No runs match these filters' : 'No runs yet'}</b>
                    <p className="muted">{filtered || tab ? 'Try another state, or widen the time range.' : 'Start a workflow from its page and the run shows up here.'}</p>
                    {filtered || tab ? <button type="button" onClick={() => { setCustom(false); navigate('/ui/runs'); }}>Clear all filters</button> : <Link to="/ui/workflows" className="button">Browse workflows</Link>}
                  </div>
                </td></tr>
              ) : null}
              {rows.map((r) => {
                const kids = r.children ?? 0;
                const shown = expanded.has(r.id);
                const usual = typical[r.workflow];
                const slow = !isOpen(r.state) && usual && r.duration_s !== undefined && r.duration_s > usual * 1.6;
                const match = inputMatch(r.inputs, text);
                const cost = r.usage?.cost;
                return [
                  <tr key={r.id} className="rt-row" tabIndex={0} onClick={(e) => rowClick(e, r.id)} onKeyDown={(e) => rowKey(e, r.id)} aria-label={`${r.workflow} run ${r.id}, ${label(r.state)}`}>
                    <td><span className={`rt-state ${stateTone(r.state)}${r.state === 'running' ? ' live' : ''}`}><span className="rt-dot" />{label(r.state)}</span></td>
                    <td>
                      <div className="rt-wf">
                        <span className="rt-name">
                          {kids ? (
                            <button type="button" className="rt-toggle" aria-expanded={shown} aria-label={`${shown ? 'Hide' : 'Show'} ${kids} subworkflow run${kids === 1 ? '' : 's'}`}
                              onClick={(e) => { e.stopPropagation(); setExpanded((s) => { const n = new Set(s); n.has(r.id) ? n.delete(r.id) : n.add(r.id); return n; }); }}>
                              <Icon name="chev" size={14} />
                            </button>
                          ) : null}
                          {r.workflow}<span className="rt-ver">v{r.version}</span>
                          {r.test ? <span className="rt-ver">test</span> : null}
                          {kids ? <span className="rt-kids">+{kids} sub</span> : null}
                        </span>
                        <RunNote r={r} />
                        {match ? <span className="rt-note rt-match">{match}</span> : null}
                      </div>
                    </td>
                    <td className="rt-md"><span className="rt-id">{r.id}</span></td>
                    <td className="rt-md"><span className="rt-trig"><Icon name={TRIGGER_ICON[r.trigger] ?? 'step'} size={14} />{label(r.trigger)}</span></td>
                    <td><span title={when(r.created_at)}>{ago(r.created_at)}</span></td>
                    <td className="r">
                      <span className={`tnum${isOpen(r.state) ? ' muted' : ''}`} title={isOpen(r.state) ? 'So far' : undefined}>{r.state === 'queued' || r.duration_s === undefined ? '—' : secs(r.duration_s)}</span>
                      {slow ? <span className="rt-slow" title={`Typical for ${r.workflow}: ${secs(usual)}`}>{(r.duration_s! / usual).toFixed(1)}× typical</span> : null}
                    </td>
                    <td className="r rt-md">
                      <span className="tnum" title={cost ? 'Estimated' : r.usage?.turns ? 'Some model calls have no price' : 'No model calls'}>
                        {cost ? money(cost.amount, cost.currency) : r.usage?.turns ? <span className="muted">Unavailable</span> : <span className="muted">—</span>}
                      </span>
                    </td>
                    <td className="r">
                      <div className="rt-acts">
                        <button type="button" className="rt-ib" aria-label="Copy run id" data-tip={copied === r.id ? 'Copied' : 'Copy run id'} onClick={(e) => copy(e, r.id)}><Icon name={copied === r.id ? 'check' : 'copy'} size={16} /></button>
                        {canCancel && isOpen(r.state) && r.state !== 'cancelling' ? (
                          <button type="button" className="rt-ib danger" aria-label={`Cancel ${r.id}`} data-tip="Cancel run" disabled={stop.isPending}
                            onClick={async (e) => { e.stopPropagation(); if (await ask({ title: `Cancel run ${r.id}?`, text: 'Steps that have not started will not run.', confirm: 'Cancel run' })) stop.mutate(r.id); }}>
                            <Icon name="close" size={16} />
                          </button>
                        ) : null}
                        <Link to={`/ui/runs/${encodeURIComponent(r.id)}`} className="rt-ib" aria-label={`Open run ${r.id}`} data-tip="Open run"><Icon name="chevron-right" size={16} /></Link>
                      </div>
                    </td>
                  </tr>,
                  shown ? <ChildRows key={`${r.id}-kids`} id={r.id} open={open} /> : null,
                ];
              })}
            </tbody>
          </table>
        </div>
        {rows.length ? (
          <div className="rt-foot">
            <span className="tnum">Showing {num(page * per + 1)}–{num(page * per + rows.length)}{total !== null ? ` of ${num(total)}` : ''}</span>
            <span className="rt-pager">
              <label>Rows <select value={per} onChange={(e) => { const n = Number(e.target.value); setPer(n); localStorage.setItem('azhi.runs.per', String(n)); set({}); }}>{PER.map((n) => <option key={n}>{n}</option>)}</select></label>
              <button type="button" disabled={page === 0} onClick={() => set({ page: page > 1 ? String(page) : '' }, true)}>Previous</button>
              <button type="button" disabled={page + 1 >= pages || rows.length < per} onClick={() => set({ page: String(page + 2) }, true)}>Next</button>
            </span>
          </div>
        ) : null}
      </div>
    </>
  );
}
