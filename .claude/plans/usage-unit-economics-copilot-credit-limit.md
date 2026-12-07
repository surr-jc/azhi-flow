# Feature: Usage and cost redesign (unit economics) + Copilot AI credit limit

The following plan should be complete, but validate documentation, codebase patterns and task sanity before
you start implementing. Pay attention to the names of existing utils, types and models; import from the right files.

Design source: canvas https://claude.ai/artifact/Nsm1FifvGgh3gWzhS34tRg, artboard `Efficiency.dc.html`
("C · Unit economics"). Its numbers are sample data; layout and copy are the reference.

## Feature Description

Rebuild `/ui/usage` around cost per run, not just total spend, and add a monthly limit in GitHub Copilot AI
credits next to the existing USD spend limits. The page answers three questions: what did we spend (as a
lower bound), which workflows got more expensive per run, and how much of the total we can trust (pricing
coverage). Copilot credits get their own section with a limit that refuses new Copilot runs once used up.

## User Story

As a workspace admin running agent workflows on several providers
I want to see cost per run, pricing coverage and Copilot AI credit use, and cap Copilot credits per month
So that I catch workflows that got more expensive and never overrun the Copilot allowance

## Problem Statement

`web/src/pages/Usage.tsx` shows totals and a per-day bar chart. It cannot show which workflow became more
expensive per run, which models are unpriced (why totals are lower bounds), or how close Copilot use is to a
monthly allowance. Spend limits exist only in USD, and Copilot turns are counted in AI credits
(`usage_records.credits`, migration 0006), so there is no way to cap Copilot use in its own unit.

## Solution Statement

1. `budgets` gains `unit` (`usd` | `copilot_credits`). Credit budgets sum `usage_records.credits`; run admission
   (`src/plan/run-plan.ts`) refuses a run with a Copilot agent step when a credit budget it falls under is used up.
2. `usageSummary` (`src/server/overview.ts`) gains totals, per-workflow per-run figures, a daily per-workflow
   cost-per-run series, unpriced turns by model and Copilot credits by workflow. Nothing unknown is guessed.
3. `Usage.tsx` is rebuilt to layout C; the existing `SpendLimits` panel stays (bottom of the page) and handles
   both units.

## Feature Metadata

**Feature Type**: Enhancement
**Estimated Complexity**: High
**Primary Systems Affected**: `migrations/`, `src/server/budgets.ts`, `src/server/overview.ts`, `src/api/mission.ts`,
`src/plan/run-plan.ts`, `src/server/alerts.ts`, `src/assistant/tools.ts`, `web/src/pages/Usage.tsx`, `web/src/styles.css`
**Dependencies**: none new

## Decisions I'll make / decisions for you

- **For you** (answer before starting; my recommendation first):
  1. **Credit limit vs `AZHI_COPILOT_CREDIT_POOL`.** The server already has an optional pool size
     (`src/config/settings.ts:55`, used by `poolPosition` in run details). Recommend: the credit *limit* is a
     separate budget row set from the UI; when the pool env var is set, the section shows it as a reference line
     ("Plan allowance 1,500") but it never refuses runs.
  2. **Input/output token cost split.** `usage_records` stores one `cost` per turn, not split by direction, so the
     design's "Cost" bar cannot be measured. Recommend: show the token *volume* split only and drop the cost bar
     (no estimate). Alternative: add `input_cost`/`output_cost` columns going forward (null for history).
  3. **"Warn at 80% / 90%" control.** USD limits warn at a fixed 80% (`src/server/alerts.ts:105`). Recommend:
     drop the control, keep the fixed 80% tick for both units. Alternative: a `warn_pct` column for all budgets.
  4. **"Declare pricing" action.** Pricing is declared in a workflow's agent profile (`pricing:` in the package),
     not in a UI. Recommend: the button becomes a link to the pricing docs, and the row lists the workflows whose
     profiles use that model, so the fix is a republish.
  5. **Where spend limits are managed.** Recommend: keep the full `SpendLimits` panel at the bottom of the page
     (`id="spend-limits"`) and make the summary line link to it, so the existing browser test keeps working.
- **I'll make**: migration name `0019_budget_units.sql`; `unit` field on `BudgetStatus`; a `budgetAmount(b, n)`
  formatter in `budgets.ts` for all messages; response field names below; component names in `Usage.tsx`
  (`Kpis`, `WorkflowEconomics`, `CopilotCredits`, `PricingCoverage`, `TokenSplit`, `LimitsSummary`);
  projection = month-to-date credits / elapsed days × days in month, shown only after the 3rd day of the month;
  the Copilot section shows when any `credits` is non-null in the period or a credit budget exists; the
  credit form offers monthly only (API accepts `day` too, like USD).

## Blast radius: deep

A migration on `budgets`, a change to run admission (refuses runs), alert messages and a rebuilt page.

- deep: `npm run typecheck`, `npm run test:local`, `npm run build:web`, then `/try-it` on `/ui/usage`

## Evidence I will produce

- `test/budget-units.test.ts` output (credit budget status, admission refusal, alert text) → AC 1–4
- `test/usage-summary.test.ts` output (new fields, nulls) → AC 5–7
- `test/web.test.ts` "sets a spend limit…" still passing + new credit-limit browser case → AC 8–10
- Screenshots `.claude/work/usage-c/evidence/usage-{light,dark,375px}.png` and `copilot-section.png` → AC 8–11

---

## CONTEXT REFERENCES

### Relevant Codebase Files — READ BEFORE IMPLEMENTING

- `migrations/0003_operations.sql` (lines 7–17) — `budgets` table; unique `(workspace_id, workflow_id, period)` with `NULLS NOT DISTINCT`
- `migrations/0006_copilot_ai_credits.sql` — `usage_records.credits`; NULL for providers billed in money
- `src/db/migrate.ts` — migrations run in filename order, one transaction each, same SQL on Postgres and PGlite
- `src/server/budgets.ts` (whole file, 59 lines) — `BudgetStatus`, `budgetStatus`, `describeBudget`
- `src/api/mission.ts` (lines 81–85 usage summary; 188–217 budgets GET/PUT/DELETE, zod, `requireRole`, `audit`)
- `src/server/overview.ts` (lines 114–131) — `usageSummary`, the queries to extend
- `src/plan/run-plan.ts` (lines 41–52 `NodePlan.model`; 396–403 budget blockers; 493–496 where `np.model` is set)
- `src/server/alerts.ts` (lines 102–108 budget alerts; 120 filters `budget_exceeded`)
- `src/assistant/tools.ts` (line 306) — exposes `budgetStatus` to the assistant; check the shape it prints
- `src/server/runs.ts` (lines 375–446) — `summariseUsage`/`copilotUsage`: how credits are summed and rounded (`round(…, 3)`)
- `src/agents/copilot-pricing.ts` (lines 150–160) — `poolPosition`, `round`
- `src/config/settings.ts` (line 55) — `copilotCreditPool`
- `web/src/pages/Usage.tsx` (whole file) — current page, `DayBars`, `SpendLimits` (keep its form labels: the browser test uses `Limit in USD`, `Set limit`, `.gv-limit`)
- `web/src/pages/Overview.tsx` (lines 17, 98, 115–140) — also reads `/v1/usage/summary?days=28`; keep `by_day`/`by_workflow` backward compatible
- `web/src/ui.tsx` (lines 19–25 `money`, 35 `Table`, 49 `Panel`, 63 `PageHead`, 90 `Loading`, 103 `ErrorNote`, 119 `useConfirm`)
- `web/src/styles.css` (lines 4–22 tokens; search `.gv-limit`, `.meter`, `.stats`) — reuse classes and tokens, no new colours
- `test/operations.test.ts` (lines 1–70) — budget admission/alert test pattern (`startHarness`, `uploadDir`, `waitForRun`, `temporalAvailable`)
- `test/web.test.ts` (lines 243–266) — usage summary shape and spend-limit browser test

### New Files to Create

- `migrations/0019_budget_units.sql`
- `test/budget-units.test.ts`
- `test/usage-summary.test.ts`

### Relevant Documentation

- `docs/mission-control-plan.md` — operations: spend limits and alerts (update the spend-limit section)
- `docs/model-defaults.md` — profile `pricing` (the link target for "Declare pricing"; confirm the anchor)
- [PostgreSQL ALTER TABLE … DROP CONSTRAINT / ADD CONSTRAINT UNIQUE NULLS NOT DISTINCT](https://www.postgresql.org/docs/current/sql-altertable.html) — PG 15+ syntax, which PGlite supports

### Patterns to Follow

**Admin-only, audited mutation** (`src/api/mission.ts:191-207`): `requireRole(p, 'admin')`, zod parse, `audit(ctx, ws, user, 'budget.changed', {...})`, return the fresh `budgetStatus` row.

**Unknown is null, never zero**: SQL `SUM(...)` without `COALESCE` for token and credit sums (already the case).
Per-run cost is `null` only when there are no runs; with unpriced turns it stays a number plus `complete: false`,
which `money(amount, currency, complete)` renders as `≥`.

**Credits rounding**: `round(n, 3)` (`src/agents/copilot-pricing.ts:160`); the UI shows 1 decimal (`Usage.tsx`).

**UI**: `Panel`, `Table`, `money`, `num`, existing classes `stats`, `stat`, `meter`, `gv-limit*`; inline SVG charts with `role="img"` and an `aria-label` that states the values (see `DayBars`).

---

## IMPLEMENTATION PLAN

### Phase 1: Foundation — budget units
Migration, `BudgetStatus.unit`, unit-aware spend query and messages.

### Phase 2: Core — admission and summary
Credit budgets refuse Copilot runs; `usageSummary` gains the new fields.

### Phase 3: Integration — API and UI
PUT accepts `unit`; `Usage.tsx` rebuilt to layout C; docs.

### Phase 4: Testing & validation
New server tests, browser test, screenshots.

---

## STEP-BY-STEP TASKS

### CREATE migrations/0019_budget_units.sql

- **IMPLEMENT**:
  ```sql
  -- Spend limits in GitHub Copilot AI credits as well as money. A credit limit sums usage_records.credits.
  ALTER TABLE budgets ADD COLUMN unit text NOT NULL DEFAULT 'usd' CHECK (unit IN ('usd','copilot_credits'));
  ALTER TABLE budgets DROP CONSTRAINT budgets_workspace_id_workflow_id_period_key;
  ALTER TABLE budgets ADD CONSTRAINT budgets_scope_key UNIQUE NULLS NOT DISTINCT (workspace_id, workflow_id, period, unit);
  ```
- **GOTCHA**: confirm the generated constraint name first (`SELECT conname FROM pg_constraint WHERE conrelid='budgets'::regclass`) on PGlite; if it differs, use the real name. `limit_amount numeric(14,6)` already fits credits.
- **VALIDATE**: `npx vitest run test/operations.test.ts` (migrations run on harness start)

### UPDATE src/server/budgets.ts

- **IMPLEMENT**: add `unit: 'usd' | 'copilot_credits'` to `BudgetStatus`; select `b.unit`. Spend query by unit:
  `usd` keeps today's SQL; `copilot_credits` sums `COALESCE(SUM(u.credits),0)` and counts unpriced as
  `count(*) FILTER (WHERE u.provider='github-copilot' AND u.credits IS NULL)`. Round credits with `round(…, 3)`.
  Add `export const budgetAmount = (b: Pick<BudgetStatus,'unit'|'currency'>, n: number) => b.unit === 'usd' ? \`${b.currency} ${n.toFixed(2)}\` : \`${round(n, 1)} AI credits\``.
  `describeBudget` adds "Copilot credit" for credit budgets (e.g. "workspace monthly Copilot credit limit").
- **PATTERN**: existing per-budget query loop (lines 34–55)
- **IMPORTS**: `round` from `../agents/copilot-pricing.js`
- **VALIDATE**: `npm run typecheck`

### UPDATE src/plan/run-plan.ts (lines 396–403)

- **IMPLEMENT**: keep the agent-node gate. For each budget: `usd` → as today; `copilot_credits` → only when
  `nodes.some((n) => n.model?.provider === 'github-copilot')`. Message via `budgetAmount`:
  `${describeBudget(b)} of ${budgetAmount(b, b.limit)} is used up (${budgetAmount(b, b.spent)} used); it resets ${b.resets_at}`.
  Same code `budget_exceeded` so `alerts.ts:120` and test runs keep working.
- **GOTCHA**: `nodes` is the array built in the loop above (each `np` with `model`); check that parallel/loop
  bodies with Copilot agents also set `model` — if not, also scan `plan.nodes` defs for `executor: opencode` + Copilot profile via the same `np.model`.
- **VALIDATE**: `npx vitest run test/budget-units.test.ts`

### UPDATE src/server/alerts.ts (lines 102–108) and src/assistant/tools.ts (line 306)

- **IMPLEMENT**: replace hard-coded `${b.currency} ${…toFixed(2)}` with `budgetAmount(b, …)`; alert keys unchanged.
  In `tools.ts`, make sure the budget text it returns includes the unit.
- **VALIDATE**: `npm run typecheck`

### UPDATE src/api/mission.ts (lines 191–207)

- **IMPLEMENT**: zod adds `unit: z.enum(['usd','copilot_credits']).default('usd')`; INSERT includes `unit`;
  `ON CONFLICT (workspace_id, workflow_id, period, unit)`; audit data includes `unit`. Reject `currency` changes (none today).
- **GOTCHA**: existing clients omit `unit` → defaults to `usd`, so `test/web.test.ts:265` stays green.
- **VALIDATE**: `npx vitest run test/operations.test.ts`

### UPDATE src/server/overview.ts — usageSummary

- **IMPLEMENT**: keep `days`, `by_day`, `by_workflow` exactly (Overview reads them). Add:
  - `totals`: `{ cost, complete, turns, unpriced, runs, input_tokens, output_tokens, credits, cost_per_run, cost_per_mtok, previous: { cost_per_run, cost_per_mtok } }`
    — `runs` = distinct `run_id`; `cost_per_run = runs ? cost/runs : null`; `cost_per_mtok` = cost / priced tokens ×1e6 over priced turns only, `null` when no priced tokens; `previous` = same over the preceding `days` window.
  - `by_workflow[]` gains `cost_per_run`, `turns_per_run`, `priced_pct` (`turns ? round((turns-unpriced)/turns*100,1) : null`), `prev_cost_per_run` (null when no runs in the previous window).
  - `cost_per_run_series`: `[{ workflow, day, cost, runs }]` grouped by workflow and UTC day (client divides; days with no runs are absent, not zero).
  - `unpriced_models`: `[{ provider, model, turns, workflows: string[] }]` where `cost_label='unavailable'`.
  - `copilot`: `null` when no credits and no credit budget; else `{ credits_month, by_workflow: [{workflow, credits}], days_elapsed, days_in_month, pool: settings.copilotCreditPool ?? null, runs }` over the current UTC month (independent of `days`).
- **PATTERN**: `Promise.all` of parameterised queries (lines 115–130); joins `runs → workflow_versions → workflows`.
- **GOTCHA**: `count(DISTINCT u.run_id)` counts runs with at least one model turn — say so in the UI hint ("runs with agent steps"). Keep every `::float8` cast.
- **VALIDATE**: `npx vitest run test/usage-summary.test.ts`

### REFACTOR web/src/pages/Usage.tsx to layout C

- **IMPLEMENT** (top to bottom, matching the artboard):
  1. `PageHead` with the period `<select>` (7/14/30/90; default 30).
  2. `Kpis`: Spend (`money(totals.cost,'USD',totals.complete)`, hint "lower bound · N% unpriced"), Cost per run (+/-% vs previous, red up / green down), Cost per 1M tokens, Runs with agent steps (+ turns). `—` when null.
  3. `WorkflowEconomics` table: Workflow · cost-per-run sparkline (inline SVG, `role="img"`, last 7 days accent) · Per run · Change badge · Turns/run · Priced meter · Spend. Sorted by change desc, nulls last.
  4. `CopilotCredits` (only when `copilot !== null`): meter of month credits vs the workspace credit budget (if any; else vs `pool`; else no meter, just the number), lighter projection bar, 80% tick, three tiles (projected by month end, daily average, credits per run), credits by workflow bars, admin form "Monthly credits" + "Save credit limit" → `PUT /v1/budgets {workflow:null, period:'month', limit, unit:'copilot_credits'}`. Refusal text from the design.
  5. `PricingCoverage`: % of turns priced; one row per `unpriced_models` entry with workflows and a "How to declare pricing" link (docs).
  6. `TokenSplit`: volume bar input vs output (per decision 2) and the one-line hint.
  7. `LimitsSummary` line linking to `#spend-limits`, then the existing `SpendLimits` panel with `id="spend-limits"`; list shows credit budgets with `budgetAmount`-style text ("1,284.6 of 1,500 AI credits") and the form gains a Unit select only if decision 5 changes.
- **PATTERN**: `UsageBody`/`DayBars`/`SpendLimits` in the same file; `useMutation` + `invalidateQueries(['budgets','alerts','plan','usage'])`.
- **GOTCHA**: keep labels `Limit in USD`, `Set limit`, heading `Spend limits`, class `.gv-limit` (browser test). Delete `DayBars` only if nothing else imports it. No new colours: use tokens in `styles.css`; add classes there (prefix `gv-`) rather than inline styles. Works at 375px: tables in `overflow-x: auto`.
- **VALIDATE**: `npm run typecheck && npm run build:web`

### UPDATE docs/mission-control-plan.md

- **IMPLEMENT**: spend limits section: units, what a credit limit refuses (runs with a Copilot agent step), test runs exempt, relation to `AZHI_COPILOT_CREDIT_POOL`.
- **VALIDATE**: read it once

### CREATE test/budget-units.test.ts

- **IMPLEMENT** (mirror `test/operations.test.ts` harness): insert `usage_records` rows with `provider='github-copilot'`, `credits` set, for a run of the agent fixture; PUT a credit budget below the sum → `budgetStatus` shows `unit:'copilot_credits'`, `exceeded:true`; `/v1/run-plan` of a workflow whose agent uses a Copilot profile has `budget_exceeded`; a non-Copilot agent workflow is NOT blocked by the credit budget; a USD budget and a credit budget with the same scope coexist (unique key); alert message contains "AI credits"; non-admin PUT is refused.
- **GOTCHA**: needs a fixture whose agent profile is `github-copilot` + `executor: opencode` for the plan check (no worker run needed: run-plan only). Skip with `temporalAvailable()` like operations.
- **VALIDATE**: `npx vitest run test/budget-units.test.ts`

### CREATE test/usage-summary.test.ts

- **IMPLEMENT**: seed usage rows (priced, unpriced, Copilot) across two windows; assert `totals`, `cost_per_run`, `priced_pct`, `prev_cost_per_run`, `unpriced_models`, `copilot.by_workflow`; empty workspace → `cost_per_run: null`, `cost_per_mtok: null`, `copilot: null`; `by_day`/`by_workflow` keys unchanged.
- **VALIDATE**: `npx vitest run test/usage-summary.test.ts`

### UPDATE test/web.test.ts

- **IMPLEMENT**: keep the spend-limit case; add one: with seeded Copilot credits, `/ui/usage` shows heading "GitHub Copilot AI credits", fill "Monthly credits", click "Save credit limit", API shows a `copilot_credits` budget.
- **VALIDATE**: `npx vitest run test/web.test.ts`

---

## TESTING STRATEGY

### Unit / integration
Server tests above run on PGlite via `npm run test:local`; admission tests need Temporal like `operations.test.ts`.

### Edge cases
- No usage at all: KPIs show `—`, table empty state, no Copilot section, no projection.
- All turns unpriced: spend `≥ $0.00`, `cost_per_mtok: null`, coverage 0%.
- Workflow with runs only in the previous window: no current row (not a zero row).
- Credit budget exists but no credits this month: Copilot section shows 0 of limit.
- Month boundary: projection hidden on days 1–3; resets_at is next month UTC.
- USD and credit budget on the same scope; deleting one leaves the other.
- Copilot agent inside a loop/parallel body is still detected for admission.

### E2E (`/try-it`)
- Happy path: `/ui/usage` renders all sections with seeded data; save a credit limit; meter updates.
- Error path: limit `0` → form validation; non-admin sees no form.
- Screenshots: light, dark, 375px, Copilot section.

---

## VALIDATION COMMANDS

1. `npm run typecheck`
2. `npx vitest run test/budget-units.test.ts test/usage-summary.test.ts test/operations.test.ts test/web.test.ts`
3. `npm run test:local`
4. `npm run build:web`
5. `/try-it` on `/ui/usage` (screenshots to `.claude/work/usage-c/evidence/`)

---

## ACCEPTANCE CRITERIA

- [ ] 1. A budget has a unit; existing budgets read as `usd`; PUT without `unit` behaves as today
- [ ] 2. A credit budget's spent sums `usage_records.credits` for its scope and period
- [ ] 3. When a credit budget is used up, a run with a Copilot agent step is refused (`budget_exceeded`); runs without Copilot steps and test runs are not
- [ ] 4. Alerts and refusal messages name the unit ("AI credits" vs "USD")
- [ ] 5. `/v1/usage/summary` keeps `days`, `by_day`, `by_workflow` and adds `totals`, per-run fields, `cost_per_run_series`, `unpriced_models`, `copilot`
- [ ] 6. Every value that cannot be measured is `null`, never `0` (cost per run without runs, cost per 1M tokens without priced tokens, input/output cost split)
- [ ] 7. Overview page still renders its trends from the summary
- [ ] 8. `/ui/usage` matches artboard C: KPI strip, workflow economics table, Copilot section, pricing coverage, tokens, limits
- [ ] 9. The Copilot section appears only with Copilot credits in the period or a credit budget
- [ ] 10. An admin sets a monthly credit limit from the page; it is audited (`budget.changed` with `unit`)
- [ ] 11. Page works at 375 px and in dark mode
- [ ] 12. `npm run typecheck`, `npm run test:local`, `npm run build:web` pass

---

## COMPLETION CHECKLIST

- [ ] All tasks done in order, each validation passed
- [ ] Full suite passes; typecheck clean; web build passes
- [ ] `/try-it` screenshots saved under `.claude/work/usage-c/evidence/`
- [ ] Acceptance criteria all met
- [ ] Out-of-scope findings in `.claude/work/usage-c/follow-ups.md`

---

## NOTES

- Why one `budgets` table with a unit instead of a new table: periods, reset, alerts, admission and audit all
  stay shared; only the spend query and the message formatting differ.
- Credits are never converted to USD for limits: the USD rate (`AZHI_COPILOT_CREDIT_USD`) is a setting, and a
  limit that moves when a setting changes would surprise admins.
- The canvas's sample numbers must not leak into code or tests as defaults.

**Confidence**: 7/10 — the main risks are the constraint name in the migration on PGlite, detecting Copilot
steps inside loop/parallel bodies at admission, and the size of the `Usage.tsx` rewrite.
