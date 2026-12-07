import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, atLeast, type WorkflowSummary } from '../api';
import { useMe } from '../App';
import { ago, Badge, ErrorNote, Loading, money, num, PageHead, Panel, Table, useConfirm, when } from '../ui';

/** credits: GitHub Copilot AI Credits (null without Copilot turns). */
interface Row { turns: number; unpriced: number; cost: number; input_tokens: number | null; output_tokens: number | null; credits: number | null }
interface WorkflowRow extends Row { workflow: string; runs: number; cost_per_run: number | null; turns_per_run: number | null; priced_pct: number | null; prev_cost_per_run: number | null }
interface Totals extends Row { complete: boolean; runs: number; cost_per_run: number | null; cost_per_mtok: number | null; previous: { cost_per_run: number | null; cost_per_mtok: number | null } }
interface UsageSummary {
  days: number;
  by_day: Array<Row & { day: string }>;
  by_workflow: WorkflowRow[];
  totals: Totals;
  cost_per_run_series: Array<{ workflow: string; day: string; cost: number; runs: number }>;
  unpriced_models: Array<{ provider: string; model: string; turns: number; workflows: string[] }>;
  copilot: { credits_month: number | null; runs_month: number; by_workflow: Array<{ workflow: string; credits: number }>; days_elapsed: number; days_in_month: number; pool: number | null } | null;
}

const credits1 = (n: number) => num(Math.round(n * 10) / 10);
const change = (now: number | null, before: number | null) => (now === null || before === null || before === 0 ? null : Math.round(((now - before) / before) * 100));
const signed = (pct: number) => `${pct > 0 ? '+' : pct < 0 ? '−' : ''}${Math.abs(pct)}%`;

export function Usage() {
  const [days, setDays] = useState(30);
  const q = useQuery({ queryKey: ['usage', days], queryFn: () => api<UsageSummary>(`/v1/usage/summary?days=${days}`), refetchInterval: 30_000 });
  const budgets = useQuery({ queryKey: ['budgets'], queryFn: () => api<Budget[]>('/v1/budgets'), refetchInterval: 30_000 });
  return (
    <>
      <PageHead
        title="Usage and cost"
        sub="Not just how much, but how much per run, and how much of the total we can trust. Turns without declared pricing count as unknown, never as zero, so a total with unpriced turns is a lower bound."
        actions={
          <select aria-label="Period" value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {[7, 14, 30, 90].map((d) => <option key={d} value={d}>Last {d} days</option>)}
          </select>
        }
      />
      <ErrorNote error={q.error} />
      {!q.data ? <Loading /> : <UsageBody data={q.data} budgets={budgets.data ?? []} />}
      <SpendLimits />
    </>
  );
}

function UsageBody({ data, budgets }: { data: UsageSummary; budgets: Budget[] }) {
  const live = useQuery({ queryKey: ['copilot-org'], queryFn: () => api<OrgCredits>('/v1/copilot/org-credits'), refetchInterval: 60_000, retry: false });
  const t = data.totals;
  const copilot = data.by_workflow.some((w) => w.credits !== null);
  const perRun = change(t.cost_per_run, t.previous.cost_per_run);
  const perToken = change(t.cost_per_mtok, t.previous.cost_per_mtok);
  const pricedPct = t.turns ? Math.round(((t.turns - t.unpriced) / t.turns) * 1000) / 10 : null;
  const unpricedPct = t.turns ? Math.round((t.unpriced / t.turns) * 1000) / 10 : null;
  return (
    <>
      <div className="stats gv-stats">
        <div className="stat"><span className="stat-label">Spend</span><span className="stat-value">{money(t.cost, 'USD', t.complete)}</span><span className="stat-hint">{t.unpriced ? `lower bound · ${unpricedPct}% of turns unpriced` : `last ${data.days} days`}</span></div>
        <div className="stat"><span className="stat-label">Cost per run</span><span className="stat-value">{t.cost_per_run === null ? '—' : money(t.cost_per_run, 'USD', t.complete)}</span><span className="stat-hint">{perRun === null ? 'no earlier period to compare' : `${signed(perRun)} vs the period before`}</span></div>
        <div className="stat"><span className="stat-label">Cost per 1M tokens</span><span className="stat-value">{t.cost_per_mtok === null ? '—' : money(t.cost_per_mtok)}</span><span className="stat-hint">{t.cost_per_mtok === null ? 'no priced tokens' : perToken === null ? 'priced turns only' : `${signed(perToken)} vs the period before`}</span></div>
        <div className="stat"><span className="stat-label">Runs with agent steps</span><span className="stat-value">{num(t.runs)}</span><span className="stat-hint">{num(t.turns)} model turns</span></div>
      </div>
      <WorkflowEconomics data={data} copilot={copilot} />
      {data.copilot || live.data?.org_used != null || live.data?.pool != null || live.data?.account?.quotas.length ? <CopilotCredits c={data.copilot} live={live.data} budgets={budgets} /> : <CopilotSetup live={live.data} />}
      <div className="gv-pair">
        <PricingCoverage data={data} pricedPct={pricedPct} />
        <TokenSplit t={t} />
      </div>
      <LimitsSummary budgets={budgets} />
    </>
  );
}

/** Workflows sorted by how much their cost per run changed; unknown changes go last. */
function WorkflowEconomics({ data, copilot }: { data: UsageSummary; copilot: boolean }) {
  const rows = data.by_workflow
    .map((w) => ({ w, pct: change(w.cost_per_run, w.prev_cost_per_run) }))
    .sort((a, b) => (a.pct === null ? 1 : b.pct === null ? -1 : b.pct - a.pct));
  return (
    <Panel title="Workflows by cost per run">
      <Table head={['Workflow', `Cost per run, ${data.days} days`, 'Per run', 'Change', 'Turns per run', 'Priced', ...(copilot ? ['Copilot credits'] : []), 'Spend']} empty="No model usage in this period.">
        {rows.map(({ w, pct }) => (
          <tr key={w.workflow}>
            <td>{w.workflow}<span className="muted small"> · {w.runs} {w.runs === 1 ? 'run' : 'runs'}</span></td>
            <td><Spark series={data.cost_per_run_series.filter((r) => r.workflow === w.workflow)} days={data.days} label={w.workflow} /></td>
            <td>{w.cost_per_run === null ? '—' : money(w.cost_per_run, 'USD', w.unpriced === 0)}</td>
            <td>{pct === null ? <span className="muted">—</span> : <Badge tone={`s ${pct > 0 ? 'bad' : pct < 0 ? 'ok' : 'idle'}`}>{signed(pct)}</Badge>}</td>
            <td>{w.turns_per_run === null ? '—' : (Math.round(w.turns_per_run * 10) / 10).toString()}</td>
            <td>
              {w.priced_pct === null ? '—' : (
                <span className="gv-priced" title={`${w.priced_pct}% of turns priced${w.unpriced ? `, ${w.unpriced} unpriced` : ''}`}>
                  <span className={`meter gv-meter ${w.priced_pct < 100 ? 'partial' : ''}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={w.priced_pct} aria-label={`${w.priced_pct}% of turns priced`}><span className={w.priced_pct < 100 ? 'warn' : ''} style={{ width: `${w.priced_pct}%` }} /></span>
                  <span className="muted small">{w.priced_pct}%</span>
                </span>
              )}
            </td>
            {copilot ? <td>{w.credits === null ? '—' : credits1(w.credits)}</td> : null}
            <td>{money(w.cost, 'USD', w.unpriced === 0)}</td>
          </tr>
        ))}
      </Table>
    </Panel>
  );
}

/** One workflow's cost per run, a bar per day with runs; days without runs stay empty rather than zero. */
function Spark({ series, days, label }: { series: UsageSummary['cost_per_run_series']; days: number; label: string }) {
  const n = Math.min(days, 30);
  const byDay = new Map(series.map((r) => [r.day, r.runs ? r.cost / r.runs : null]));
  const list = Array.from({ length: n }, (_, i) => byDay.get(new Date(Date.now() - (n - 1 - i) * 86400_000).toISOString().slice(0, 10)) ?? null);
  const max = Math.max(...list.map((v) => v ?? 0), 0);
  const last = [...list].reverse().find((v) => v !== null) ?? null;
  const W = 160, H = 28, gap = 2, bw = (W - gap * (n - 1)) / n;
  return (
    <svg className="gv-spark" viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label={last === null ? `${label}: no runs in the last ${n} days` : `${label} cost per run over the last ${n} days, latest ${money(last)}`}>
      {list.map((v, i) => (v === null || !max ? null : <rect key={i} x={i * (bw + gap)} y={H - Math.max(2, (v / max) * H)} width={bw} height={Math.max(2, (v / max) * H)} rx={1} className={i >= n - 7 ? 'recent' : ''} />))}
    </svg>
  );
}

/** The organization's Copilot AI credits as GitHub reports them (GET /v1/copilot/org-credits). */
interface OrgCredits {
  org: string | null; org_source: 'setting' | 'sign_in' | null; login: string | null; plan: string | null;
  seats: number | null; per_seat: number | null; pool: number | null; org_used: number | null; azhi_used: number | null;
  account: { plan: string | null; reset_date: string | null; quotas: Array<{ name: string; entitlement: number | null; used: number | null; remaining: number | null }> } | null;
  month: string; fetched_at: string; problems: string[];
}

/**
 * Copilot AI credits this month. The pool and the billed use are live from GitHub, read with the Copilot sign-in
 * Azhi Flow runs with; Azhi Flow's share is what GitHub billed to that account. The per-workflow split is Azhi
 * Flow's own measurement from its runs. The optional cap is a credit limit that refuses Azhi Flow's Copilot runs.
 */
function CopilotCredits({ c, live, budgets }: { c: UsageSummary['copilot']; live: OrgCredits | undefined; budgets: Budget[] }) {
  const me = useMe();
  const admin = atLeast(me.data?.role, 'admin');
  const cap = budgets.find((b) => b.unit === 'copilot_credits' && b.workflow === null && b.period === 'month');
  // The organization's figures need an organization admin; without them, the sign-in's own allowance (the figure the
  // run page shows) is what GitHub gives live, so the meter follows that instead.
  const acct = live?.org_used == null ? live?.account?.quotas.find((q) => q.used !== null) ?? null : null;
  const unit = acct ? acct.name.replace(/_/g, ' ') : 'credits';
  const who = acct ? live?.login ?? 'the Copilot sign-in' : live?.org ?? 'the organization';
  const pool = acct ? acct.entitlement : live?.pool ?? c?.pool ?? null;
  const poolLive = live?.pool !== null && live?.pool !== undefined;
  const used = acct ? acct.used : live?.org_used ?? null;
  const billed = live?.azhi_used ?? acct?.used ?? null;
  const days = c ?? daysOfMonth();
  const projected = used !== null && days.days_elapsed >= 3 ? (used / days.days_elapsed) * days.days_in_month : null;
  const pct = pool && used !== null ? Math.round((used / pool) * 100) : null;
  const tone = pct === null ? '' : pct >= 100 ? 'bad' : pct >= 80 ? 'warn' : '';
  const measured = c?.credits_month ?? null;
  const top = c?.by_workflow[0]?.credits ?? 0;
  return (
    <Panel title="GitHub Copilot AI credits" action={<LiveNote live={live} />}>
      <p className="muted small gv-lede">
        The pool and the credits used are read live from GitHub with Azhi Flow's Copilot sign-in. The organization's pool is shared by everyone with a seat, so most of it may be used outside Azhi Flow.
      </p>
      {acct ? <p className="small gv-cap">GitHub gives organization totals only to an organization admin, so this shows the allowance of Azhi Flow's Copilot sign-in, live from GitHub, as the run page does.</p> : null}
      {live?.problems.length ? <ul className={`gv-problems small${acct ? ' muted' : ''}`}>{live.problems.map((m) => <li key={m}>{m}</li>)}</ul> : null}
      <div className="gv-credit">
        <div className="gv-credit-main">
          <p className="gv-credit-figure">
            <strong>{used === null ? '—' : credits1(used)}</strong>{' '}
            <span className="muted">{pool ? `of ${credits1(pool)} ${unit} used by ${who} this month${pct !== null ? ` (${pct}%)` : ''}` : `${unit} used by ${who} this month`}</span>
          </p>
          {pool && used !== null ? (
            <div className={`meter gv-meter gv-credit-meter ${tone}`} role="meter" aria-valuemin={0} aria-valuemax={pool} aria-valuenow={Math.min(used, pool)} aria-label={`${credits1(used)} of ${credits1(pool)} ${acct ? unit : 'pooled Copilot AI credits'} used${projected !== null ? `, projected ${credits1(projected)} by the end of the month` : ''}`}>
              {projected !== null ? <span className="projection" style={{ width: `${Math.min(100, (projected / pool) * 100)}%` }} /> : null}
              <span className={tone} style={{ width: `${Math.min(100, pct ?? 0)}%` }} />
              <i className="tick" aria-hidden="true" />
            </div>
          ) : null}
          <p className="muted small">
            {acct ? `Allowance: ${credits1(pool ?? 0)} ${unit}${live?.account?.plan ? ` on the ${live.account.plan} plan` : ''}${acct.remaining !== null ? `, ${credits1(acct.remaining)} left` : ''}${live?.account?.reset_date ? `, resets ${new Date(live.account.reset_date).toLocaleDateString()}` : ''}. From GitHub.` : poolLive ? `Pool: ${live!.seats} ${live!.plan ?? ''} seats × ${credits1(live!.per_seat!)} credits, from GitHub.` : c?.pool ? `Pool: ${credits1(c.pool)} credits as configured on the server (GitHub did not give the seats).` : 'The pool is unknown until GitHub gives the seats.'}
          </p>
          <div className="stats gv-credit-tiles">
            <div className="stat">
              <span className="stat-label">Azhi Flow, billed by GitHub</span>
              <span className="stat-value">{billed === null ? '—' : credits1(billed)}</span>
              <span className="stat-hint">{live?.login ? `account ${live.login}${pool && billed !== null ? ` · ${Math.round((billed / pool) * 1000) / 10}% of the ${acct ? 'allowance' : 'pool'}` : ''}` : 'account unknown'}</span>
            </div>
            <div className="stat">
              <span className="stat-label">Projected by month end</span>
              <span className="stat-value">{projected === null ? '—' : credits1(projected)}</span>
              <span className="stat-hint">{projected === null ? 'needs three days of data' : pool && projected > pool ? `passes the ${acct ? 'allowance' : 'pool'}` : `${acct ? 'this sign-in' : 'organization'}, at the current pace`}</span>
            </div>
            <div className="stat">
              <span className="stat-label">Credits per Azhi Flow run</span>
              <span className="stat-value">{measured === null || !c?.runs_month ? '—' : credits1(measured / c.runs_month)}</span>
              <span className="stat-hint">{c?.runs_month ? `measured over ${c.runs_month} Copilot ${c.runs_month === 1 ? 'run' : 'runs'}` : 'no Copilot runs yet'}</span>
            </div>
          </div>
        </div>
        <div className="gv-credit-side">
          <h3 className="gv-form-title">Azhi Flow credits by workflow</h3>
          <p className="muted small">Measured by Azhi Flow from each run's tokens{measured !== null ? `: ${credits1(measured)} this month` : ''}.</p>
          {!c || c.by_workflow.length === 0 ? <p className="muted small">No Copilot credits measured this month.</p> : (
            <ul className="gv-bars">
              {c.by_workflow.map((w) => (
                <li key={w.workflow}><span>{w.workflow}</span><span className="meter gv-meter"><span style={{ width: `${top ? (w.credits / top) * 100 : 0}%` }} /></span><span className="num">{credits1(w.credits)}</span></li>
              ))}
            </ul>
          )}
          <p className="small gv-cap">
            {cap ? <>Azhi Flow cap: <strong>{credits1(cap.spent)}</strong> <span className="muted">of {credits1(cap.limit)} measured credits ({cap.used_pct}%)</span></> : <span className="muted">No Azhi Flow cap: its Copilot runs are never refused on credits.</span>}
          </p>
          {admin ? <CreditLimitForm hasCap={Boolean(cap)} /> : null}
          {admin ? <CopilotOrgForm live={live} /> : null}
        </div>
      </div>
    </Panel>
  );
}

const daysOfMonth = () => {
  const d = new Date();
  return { days_elapsed: d.getUTCDate(), days_in_month: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate() };
};

function LiveNote({ live }: { live: OrgCredits | undefined }) {
  if (!live) return <span className="muted small">asking GitHub…</span>;
  return <span className="muted small" title={when(live.fetched_at)}>{live.org ? `live from GitHub · ${live.org} · ${ago(live.fetched_at)}` : 'GitHub organization not set'}</span>;
}

/**
 * Before any Copilot use, and while GitHub gives no figures, admins still get the controls: which organization's pool
 * to read, and an optional cap. Others see nothing until there is something to show.
 */
function CopilotSetup({ live }: { live: OrgCredits | undefined }) {
  const me = useMe();
  if (!atLeast(me.data?.role, 'admin')) return null;
  return (
    <Panel title="GitHub Copilot AI credits" action={<LiveNote live={live} />}>
      <p className="muted small gv-lede">No Copilot use yet. Azhi Flow reads the organization's pool and credits used live from GitHub with its Copilot sign-in, and can cap its own Copilot use.</p>
      {live?.problems.length ? <ul className="gv-problems small">{live.problems.map((m) => <li key={m}>{m}</li>)}</ul> : null}
      <CreditLimitForm hasCap={false} />
      <CopilotOrgForm live={live} />
    </Panel>
  );
}

/** Azhi Flow's optional monthly cap in credits (admin). Saving refreshes the usage summary so the full section appears. */
function CreditLimitForm({ hasCap }: { hasCap: boolean }) {
  const qc = useQueryClient();
  const [value, setValue] = useState('');
  const save = useMutation({
    mutationFn: () => api('/v1/budgets', { method: 'PUT', body: { workflow: null, period: 'month', unit: 'copilot_credits', limit: Number(value) } }),
    onSuccess: () => {
      setValue('');
      for (const key of ['budgets', 'alerts', 'plan', 'usage']) void qc.invalidateQueries({ queryKey: [key] });
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate();
  };
  return (
    <form onSubmit={submit} className="gv-form">
      <div className="gv-form-row">
        <label className="lbl"><span>Azhi Flow cap in credits (optional)</span><input type="number" min="1" step="1" placeholder="2000" value={value} onChange={(e) => setValue(e.target.value)} required /></label>
        <button type="submit" className="primary" disabled={save.isPending || !value}>{hasCap ? 'Change cap' : 'Set cap'}</button>
      </div>
      <ErrorNote error={save.error} />
    </form>
  );
}

/** Which organization's pool to read when the Copilot sign-in does not settle it (admin, audited). */
function CopilotOrgForm({ live }: { live: OrgCredits | undefined }) {
  const qc = useQueryClient();
  const [org, setOrg] = useState('');
  const save = useMutation({
    mutationFn: () => api<OrgCredits>('/v1/settings/copilot-billing', { method: 'PUT', body: { org: org.trim() || null } }),
    onSuccess: (r) => {
      setOrg('');
      qc.setQueryData(['copilot-org'], r);
    },
  });
  if (live?.org_source === 'sign_in' && !live.problems.length) return null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate();
  };
  return (
    <form onSubmit={submit} className="gv-form">
      <div className="gv-form-row">
        <label className="lbl"><span>GitHub organization</span><input value={org} onChange={(e) => setOrg(e.target.value)} placeholder={live?.org ?? 'my-org'} autoComplete="off" spellCheck={false} /></label>
        <button type="submit" disabled={save.isPending}>{org.trim() ? 'Read this organization' : live?.org_source === 'setting' ? 'Use the sign-in' : 'Read this organization'}</button>
      </div>
      <ErrorNote error={save.error} />
    </form>
  );
}

/** Why totals are lower bounds: which models have no declared price, and who uses them. */
function PricingCoverage({ data, pricedPct }: { data: UsageSummary; pricedPct: number | null }) {
  return (
    <Panel title="Pricing coverage" action={pricedPct === null ? undefined : <span className={`small ${pricedPct < 100 ? 'warn-text' : 'muted'}`}>{pricedPct}% of turns priced</span>}>
      {data.unpriced_models.length === 0 ? (
        <p className="muted">{data.totals.turns ? 'Every model turn in this period has a price, so spend is complete.' : 'No model usage in this period.'}</p>
      ) : (
        <>
          <p className="muted small gv-lede">Turns on these models have no declared price, so spend is a lower bound. Declare a <code>pricing</code> block in the agent profile and republish (see <code>docs/model-defaults.md</code>).</p>
          <ul className="gv-unpriced">
            {data.unpriced_models.map((m) => (
              <li key={`${m.provider}/${m.model}`}>
                <strong>{m.provider} / {m.model}</strong>
                <span className="muted small">{m.turns} {m.turns === 1 ? 'turn' : 'turns'} · {m.workflows.join(', ')}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </Panel>
  );
}

/** Token volume only: cost is recorded per turn, not per direction, so no cost split is shown or guessed. */
function TokenSplit({ t }: { t: Totals }) {
  const total = t.input_tokens === null || t.output_tokens === null ? null : t.input_tokens + t.output_tokens;
  const out = total ? Math.round((t.output_tokens! / total) * 100) : null;
  return (
    <Panel title="Where tokens go">
      {total === null || out === null ? <p className="muted">{t.turns ? 'Token counts are unavailable for this period.' : 'No model usage in this period.'}</p> : (
        <>
          <div className="gv-split" role="img" aria-label={`${100 - out}% input tokens, ${out}% output tokens`}>
            <span className="in" style={{ width: `${100 - out}%` }} /><span className="out" style={{ width: `${out}%` }} />
          </div>
          <p className="small"><span className="gv-key in" />Input {num(t.input_tokens)} <span className="gv-key out" />Output {num(t.output_tokens)}</p>
          <p className="muted small">Output tokens are {out}% of volume. Models usually charge more per output token, so long replies cost more than their share suggests.</p>
        </>
      )}
    </Panel>
  );
}

/** One line over the full list below, so the limits stay one click away without repeating them. */
function LimitsSummary({ budgets }: { budgets: Budget[] }) {
  const used = budgets.filter((b) => b.exceeded).length;
  const near = budgets.filter((b) => !b.exceeded && b.used_pct >= 80).length;
  const ok = budgets.length - used - near;
  return (
    <p className="gv-limits-line small">
      {budgets.length === 0 ? <span className="muted">No spend limits set.</span> : (
        <span>Spend limits: {used ? <Badge tone="s bad">{used} used up</Badge> : null} {near ? <Badge tone="s warn">{near} nearly used</Badge> : null} {ok ? <span className="muted">{ok} on track</span> : null}</span>
      )}{' '}
      <a href="#spend-limits">Manage limits</a>
    </p>
  );
}

interface Budget { id: string; workflow: string | null; period: 'day' | 'month'; unit: 'usd' | 'copilot_credits'; limit: number; currency: string; spent: number; unpriced_turns: number; used_pct: number; exceeded: boolean; resets_at: string }

/** Limits hold back new runs of workflows with agent nodes once used up (Copilot credit limits: runs with a Copilot step); test runs still work. */
const amount = (b: Budget, n: number) => (b.unit === 'copilot_credits' ? `${credits1(n)} AI credits` : money(n, b.currency));
function SpendLimits() {
  const me = useMe();
  const qc = useQueryClient();
  const [ask, dialog] = useConfirm();
  const q = useQuery({ queryKey: ['budgets'], queryFn: () => api<Budget[]>('/v1/budgets'), refetchInterval: 30_000 });
  const workflows = useQuery({ queryKey: ['workflows'], queryFn: () => api<WorkflowSummary[]>('/v1/workflows/summary') });
  const [workflow, setWorkflow] = useState('');
  const [period, setPeriod] = useState<'day' | 'month'>('month');
  const [limit, setLimit] = useState('');
  const done = () => {
    void qc.invalidateQueries({ queryKey: ['budgets'] });
    void qc.invalidateQueries({ queryKey: ['alerts'] });
    void qc.invalidateQueries({ queryKey: ['plan'] });
    void qc.invalidateQueries({ queryKey: ['usage'] });
  };
  const save = useMutation({ mutationFn: () => api('/v1/budgets', { method: 'PUT', body: { workflow: workflow || null, period, limit: Number(limit) } }), onSuccess: () => { setLimit(''); done(); } });
  const remove = useMutation({ mutationFn: (id: string) => api(`/v1/budgets/${encodeURIComponent(id)}`, { method: 'DELETE' }), onSuccess: done });
  const admin = atLeast(me.data?.role, 'admin');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate();
  };
  return (
    <div id="spend-limits"><Panel title="Spend limits">
      {dialog}
      <p className="muted small gv-lede">When a limit is used up, new runs of workflows with agent steps are refused (scheduled ones too; a Copilot credit limit refuses only runs with a Copilot step) until the period resets at midnight UTC or the start of the month. Test runs still work. Unpriced turns are not counted, so spend is a lower bound.</p>
      <ErrorNote error={q.error ?? remove.error} />
      {!q.data ? <Loading /> : q.data.length === 0 ? (
        <div className="empty"><p className="empty-title">No spend limits set.</p><p className="muted">{admin ? 'Add one below to stop runaway agent spend.' : 'An admin can add one to stop runaway agent spend.'}</p></div>
      ) : (
        <ul className="gv-limits">
          {q.data.map((b) => {
            const pct = Math.min(b.used_pct, 100);
            const tone = b.exceeded ? 'bad' : b.used_pct >= 80 ? 'warn' : '';
            return (
              <li key={b.id} className={`gv-limit ${tone}`}>
                <div className="gv-limit-top">
                  <div>
                    <strong>{b.workflow ?? 'Whole workspace'}</strong>
                    <span className="muted small"> · {b.period === 'day' ? 'Daily' : 'Monthly'}{b.unit === 'copilot_credits' ? ' · Copilot credits' : ''}</span>
                  </div>
                  {b.exceeded ? <Badge tone="s bad">used up</Badge> : b.used_pct >= 80 ? <Badge tone="s warn">nearly used</Badge> : null}
                </div>
                <div className="meter gv-meter" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={`${b.used_pct}% used`}>
                  <span className={tone} style={{ width: `${pct}%` }} />
                </div>
                <div className="gv-limit-foot">
                  <span><strong>{amount(b, b.spent)}</strong> <span className="muted">of {amount(b, b.limit)} ({b.used_pct}%)</span></span>
                  <span className="muted small" title={when(b.resets_at)}>resets {ago(b.resets_at)}</span>
                  {admin ? <button className="small" disabled={remove.isPending} onClick={async () => (await ask({ title: `Remove the ${b.period === 'day' ? 'daily' : 'monthly'} ${b.unit === 'copilot_credits' ? 'Copilot credit' : 'spend'} limit for ${b.workflow ?? 'the whole workspace'}?`, text: 'Runs are no longer refused when spend passes it.', confirm: 'Remove limit' })) && remove.mutate(b.id)}>Remove</button> : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {admin ? (
        <form onSubmit={submit} className="gv-form">
          <h3 className="gv-form-title">Add or update a limit</h3>
          <div className="gv-form-row">
            <label className="lbl"><span>Applies to</span>
              <select value={workflow} onChange={(e) => setWorkflow(e.target.value)}>
                <option value="">Whole workspace</option>
                {workflows.data?.map((w) => <option key={w.slug} value={w.slug}>{w.slug}</option>)}
              </select>
            </label>
            <label className="lbl"><span>Period</span>
              <select value={period} onChange={(e) => setPeriod(e.target.value as 'day' | 'month')}>
                <option value="day">Per day</option>
                <option value="month">Per month</option>
              </select>
            </label>
            <label className="lbl"><span>Limit in USD</span><input type="number" min="0.01" step="0.01" placeholder="50.00" value={limit} onChange={(e) => setLimit(e.target.value)} required /></label>
            <button type="submit" className="primary" disabled={save.isPending || !limit}>Set limit</button>
          </div>
        </form>
      ) : null}
      <ErrorNote error={save.error} />
    </Panel></div>
  );
}
