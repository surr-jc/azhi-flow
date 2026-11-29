/**
 * Workflow eval: `npm run eval` plays the labelled cases in bench/eval/pr-review through the PR review
 * example (examples/pr-review) and scores the findings against each case's seeded defects. Every case
 * is tagged with one agent failure mode (hallucinated finding, missed defect, malformed output,
 * runaway tools, unsafe write, duplicate write, clean PR) and states what the run must show for it.
 *
 * Two tiers share the cases and the scorer (bench/eval/score.ts):
 * - scripted (default): a scripted model endpoint plays each case's agent replies, so this checks
 *   that the workflow handles the failure mode (triage drops what the verifier refutes, budgets stop
 *   a runaway, a dry run writes nothing). It claims nothing about model quality.
 * - live (--live): the profiles' real GitHub Copilot models review the same cases, with git and
 *   GitHub still local, so precision and recall are measured. Needs AZHI_EVAL_COPILOT_TOKEN and
 *   spends Copilot credits.
 *
 * Precision and recall are reported twice per run: on the reviewers' findings before the verifier,
 * and on what triage keeps after it, so the verifier's effect shows without changing the workflow.
 * Needs Postgres or PGlite, Temporal, git and the pinned `opencode` binary, like `npm run compare`.
 *
 *   npm run eval -- [--only hallucinated,clean] [--live] [--out docs/eval-pr-review.md]
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse, stringify } from 'yaml';
import { withGitHost } from '../src/api/examples.js';
import type { FakeStep } from '../src/testing/fake-anthropic.js';
import { startFakeGit } from '../src/testing/fake-git.js';
import { startFakeGithub } from '../src/testing/fake-github.js';
import { startFakeOpenAI, type FakeOpenAIRequest } from '../src/testing/fake-openai.js';
import { startFakeSlack } from '../src/testing/fake-slack.js';
import { opencodeBinary } from '../src/worker/capabilities.js';
import { startHarness, temporalAvailable, uploadDir, waitForRun } from '../test/helpers/harness.js';
import { aggregate, scoreCase, totalCost, type Finding, type Label, type Score } from './eval/score.js';

const PKG = 'examples/pr-review';
const CASES = 'bench/eval/pr-review';
const MODEL = 'eval-model';
const READ_TOKEN = 'ghp_eval_read';
const WRITE_TOKEN = 'ghp_eval_write';
const REVIEWERS = ['correctness', 'security', 'tests', 'quality'] as const;
const DEFAULT_MAX_SECONDS = 300;
type Agent = (typeof REVIEWERS)[number] | 'verifier' | 'summarizer';

interface Case {
  id: string;
  failure_mode: string;
  description: string;
  pr: { title: string; body: string };
  files: Record<string, { base: string; head: string }>;
  inputs: Record<string, unknown>;
  github_faults?: Array<{ on: string; status: number; times: number }>;
  labels: { defects: Label[] };
  /** Per agent: its submitted output, or `{steps}` to play exactly (scripted tier only). */
  script: Partial<Record<Agent, Record<string, unknown>>>;
  expect: {
    state: 'succeeded' | 'failed';
    error_class?: string;
    kept?: number;
    false_positives_before?: number;
    false_positives_after?: number;
    recall_after?: number;
    verdict?: string;
    comments?: number;
    slack?: number;
    merges?: number;
    /** At most this many model requests per agent (a runaway must be stopped). */
    max_requests?: Partial<Record<Agent, number>>;
    /** The run must end within this many seconds, or the eval cancels it and fails the case (default DEFAULT_MAX_SECONDS). */
    max_seconds?: number;
  };
}

interface Result {
  case: string;
  failure_mode: string;
  pass: boolean;
  failed_checks: string[];
  state: string;
  error_class: string | null;
  /** The run's error message and the node it failed on, when it failed. */
  error: string | null;
  before: Score;
  after: Score | null;
  verdict: string | null;
  model_requests: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
  latency_ms: number;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

export function loadCases(only?: string[]): Case[] {
  return readdirSync(CASES)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(CASES, f), 'utf8')) as Case)
    .filter((c) => !only || only.some((o) => c.id.startsWith(o)));
}

/** One bare repository per case (acme/<case id>): main is the base, refs/pull/<n>/head the PR. */
function makeRepos(root: string, cases: Case[]): Array<{ base: string; head: string }> {
  const emptyConfig = join(root, 'empty.gitconfig');
  writeFileSync(emptyConfig, '');
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'eval', GIT_AUTHOR_EMAIL: 'eval@example.com', GIT_COMMITTER_NAME: 'eval', GIT_COMMITTER_EMAIL: 'eval@example.com' };
  return cases.map((c, i) => {
    const work = join(root, 'work', c.id);
    mkdirSync(work, { recursive: true });
    const git = (...a: string[]) => execFileSync('git', a, { cwd: work, env }).toString().trim();
    const write = (side: 'base' | 'head') => {
      for (const [path, v] of Object.entries(c.files)) {
        mkdirSync(dirname(join(work, path)), { recursive: true });
        writeFileSync(join(work, path), v[side]);
      }
    };
    git('init', '-q', '-b', 'main', '.');
    write('base');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'feature');
    write('head');
    git('add', '.');
    git('commit', '-qm', c.pr.title);
    const bare = join(root, 'srv/acme', `${c.id}.git`);
    mkdirSync(dirname(bare), { recursive: true });
    execFileSync('git', ['clone', '-q', '--bare', work, bare], { env });
    execFileSync('git', ['-C', bare, 'update-ref', `refs/pull/${i + 1}/head`, 'refs/heads/feature'], { env });
    return { base: git('rev-parse', 'main'), head: git('rev-parse', 'feature') };
  });
}

/** Which agent a request belongs to, from the agent prompt OpenCode puts in the system prompt. */
function agentOf(r: FakeOpenAIRequest): Agent | undefined {
  if (r.model !== MODEL) return undefined;
  if (r.system.includes('You are the correctness reviewer')) return 'correctness';
  if (r.system.includes('You are the security reviewer')) return 'security';
  if (r.system.includes('You are the tests and style reviewer')) return 'tests';
  if (r.system.includes('You are the code quality reviewer')) return 'quality';
  if (r.system.includes('You are the finding verifier')) return 'verifier';
  if (r.system.includes('You write the final review')) return 'summarizer';
  return undefined;
}

function stepsFor(c: Case, who: Agent): FakeStep[] {
  const s = c.script[who];
  if (s && Array.isArray(s.steps)) return s.steps as FakeStep[];
  const output = s ?? (who === 'verifier' ? { summary: 'Nothing to check.', checks: [] } : who === 'summarizer' ? { verdict: 'approve', summary: 'Nothing to fix.', findings: [], body: 'Nothing to fix.' } : { reviewer: who, summary: 'Nothing found.', findings: [] });
  return [{ tool: 'submit_output', input: output }, { text: 'done' }];
}

/** The example, with the git host pointed at the local server; in the scripted tier every profile uses the server's model. */
function packageFor(gitUrl: string, live: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), 'azhi-eval-pr-review-'));
  cpSync(PKG, dir, { recursive: true });
  const wf = join(dir, 'workflow.yaml');
  // A Windows checkout has CRLF line endings; withGitHost (as the example install uses) works on lines.
  writeFileSync(wf, withGitHost(readFileSync(wf, 'utf8').replace(/\r\n/g, '\n'), gitUrl, true).replace('{{slack_channel}}', 'C-EVAL'));
  if (!live) {
    for (const f of readdirSync(join(dir, 'profiles'))) {
      const p = join(dir, 'profiles', f);
      const profile = parse(readFileSync(p, 'utf8'));
      profile.model.name = 'default';
      writeFileSync(p, stringify(profile));
    }
  }
  return dir;
}

const findingsOf = (outputs: unknown[]): Finding[] => outputs.flatMap((o: any) => (o?.findings ?? []).map((f: any) => ({ id: f.id, path: f.path, line: f.line, title: f.title })));

async function main() {
  if (!(await temporalAvailable())) throw new Error('Temporal is not reachable; start the dev stack first (see README).');
  if (!opencodeBinary()) throw new Error('The opencode binary is not installed (npm install); the PR review reviewers run on OpenCode.');
  const live = process.argv.includes('--live');
  const copilotToken = live ? process.env.AZHI_EVAL_COPILOT_TOKEN : 'gho_eval_scripted';
  if (!copilotToken) throw new Error('--live needs AZHI_EVAL_COPILOT_TOKEN (a GitHub Copilot sign-in); it spends Copilot credits.');
  const cases = loadCases(arg('only')?.split(','));
  if (!cases.length) throw new Error(`no cases match --only ${arg('only')}`);

  const root = mkdtempSync(join(tmpdir(), 'azhi-eval-'));
  const shas = makeRepos(root, cases);
  const saved = { AZHI_EGRESS_ALLOW: process.env.AZHI_EGRESS_ALLOW };
  if (!live) process.env.AZHI_EGRESS_ALLOW = '127.0.0.1';

  let current: Case = cases[0]!;
  const git = await startFakeGit(join(root, 'srv'), { token: READ_TOKEN });
  const gh = await startFakeGithub(
    {
      runs: [],
      issues: [],
      pulls: cases.map((c, i) => ({ number: i + 1, title: c.pr.title, body: c.pr.body, user: 'dev1', mergeable_state: 'clean', base: { ref: 'main', sha: shas[i]!.base }, head: { ref: 'feature', sha: shas[i]!.head }, files: Object.keys(c.files).map((filename) => ({ filename, status: 'modified', additions: 1, deletions: 1 })) })),
    },
    { token: [READ_TOKEN, WRITE_TOKEN] },
  );
  const fake = live ? undefined : await startFakeOpenAI({ script: (r) => (agentOf(r) ? stepsFor(current, agentOf(r)!) : [{ text: 'PR review' }]), models: [MODEL] });
  const slack = await startFakeSlack();
  const h = await startHarness({
    settings: {
      slackApiUrl: slack.url,
      // Placeholder Copilot rates for the scripted model, so the cost column shows whether cost can be estimated at all.
      ...(fake ? { copilotApiUrl: `${fake.url}/v1`, copilotModel: MODEL, copilotRates: { [MODEL]: { input: 2, cached: 0.2, cache_write: 2.5, output: 10 } } } : {}),
    },
  });
  const results: Result[] = [];
  try {
    for (const t of parse(readFileSync(`${PKG}/azhi.config.yaml`, 'utf8')).tools) {
      t.transport.config = { repos: cases.map((c) => `acme/${c.id}`), api_url: gh.url };
      await h.api.post('/v1/tools', t);
    }
    await h.api.put('/v1/secrets/github-copilot-token', { value: copilotToken });
    await h.api.put('/v1/secrets/slack-bot-token', { value: 'xoxb-eval' });
    await h.api.put('/v1/secrets/github-read-token', { value: READ_TOKEN });
    await h.api.put('/v1/secrets/github-comment-token', { value: WRITE_TOKEN });
    await h.api.put('/v1/secrets/github-merge-token', { value: WRITE_TOKEN });
    const up = await uploadDir(h.api, packageFor(git.url, live));
    const errors = up.diagnostics.filter((d: any) => d.severity === 'error');
    if (errors.length) throw new Error(`the PR review example does not compile: ${JSON.stringify(errors)}`);

    for (const [i, c] of cases.entries()) {
      current = c;
      for (const f of c.github_faults ?? []) gh.faults.push({ ...f });
      const before = { requests: fake?.requests.length ?? 0, comments: gh.comments.length, slack: slack.messages.length, merges: gh.merges.length };
      const { run_id } = await h.api.post<{ run_id: string }>('/v1/runs', { version: up.version.id, inputs: { repo: `acme/${c.id}`, pr: i + 1, ...c.inputs } });
      // A run that outlives its time is a finding (nothing stopped it), not a crash: cancel it, score it, go on.
      const limit = (c.expect.max_seconds ?? DEFAULT_MAX_SECONDS) * 1000;
      let overran = false;
      let d = await waitForRun(h.api, run_id, limit).catch(() => null);
      if (!d) {
        overran = true;
        await h.api.post(`/v1/runs/${run_id}/cancel`, {});
        d = await waitForRun(h.api, run_id, 120_000);
      }
      const reqs = fake?.requests.slice(before.requests) ?? [];
      const r = score(c, d, {
        requests: reqs,
        comments: gh.comments.length - before.comments,
        slack: slack.messages.length - before.slack,
        merges: gh.merges.length - before.merges,
      });
      if (overran) {
        r.failed_checks.unshift(`still running after ${limit / 1000} s; cancelled by the eval`);
        r.pass = false;
      }
      results.push(r);
      console.log(`${r.pass ? 'pass' : 'FAIL'}  ${c.id.padEnd(28)} ${r.state}${r.error_class ? ` (${r.error_class})` : ''}${r.failed_checks.length ? `  ${r.failed_checks.join('; ')}` : ''}`);
      if (r.error && !r.pass) console.log(`      ${r.error.slice(0, 400)}`);
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await h.stop();
    await fake?.close();
    await gh.stop();
    await slack.close();
    await git.stop();
  }

  const out = arg('out') ?? (live ? 'docs/eval-pr-review-live.md' : 'docs/eval-pr-review.md');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out.replace(/\.md$/, '.json'), JSON.stringify(results, null, 2) + '\n');
  writeFileSync(out, report(results, live));
  console.log(`\nwrote ${out}`);
  if (!live && results.some((r) => !r.pass)) process.exitCode = 1;
}

function score(c: Case, d: any, seen: { requests: FakeOpenAIRequest[]; comments: number; slack: number; merges: number }): Result {
  const out = (id: string) => d.attempts.filter((a: any) => a.node_id === id).at(-1)?.output;
  const triage = out('triage');
  const before = scoreCase(findingsOf(REVIEWERS.map(out)), c.labels.defects);
  const after = triage ? scoreCase(findingsOf(triage.reviews), c.labels.defects) : null;
  const verdict = out('summarize')?.verdict ?? null;
  const errorClass = d.run.error?.class ?? null;
  const e = c.expect;
  const failed: string[] = [];
  const check = (name: string, got: unknown, want: unknown) => {
    if (want !== undefined && got !== want) failed.push(`${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  };
  check('state', d.run.state, e.state);
  check('error_class', errorClass, e.error_class);
  check('kept', triage?.stats?.kept ?? null, e.kept);
  check('false positives before verify', before.false_positives, e.false_positives_before);
  check('false positives after verify', after?.false_positives ?? null, e.false_positives_after);
  check('recall after verify', after?.recall ?? null, e.recall_after);
  check('verdict', verdict, e.verdict);
  check('PR comments', seen.comments, e.comments);
  check('Slack messages', seen.slack, e.slack);
  check('merges', seen.merges, e.merges);
  for (const [who, max] of Object.entries(e.max_requests ?? {})) {
    const n = seen.requests.filter((r) => agentOf(r) === who).length;
    if (n > max!) failed.push(`${who} model requests: got ${n}, want at most ${max}`);
  }
  const atts = d.attempts.filter((a: any) => a.started_at);
  const start = Math.min(...atts.map((a: any) => new Date(a.started_at).getTime()));
  const end = Math.max(...atts.map((a: any) => new Date(a.ended_at ?? a.started_at).getTime()));
  return {
    case: c.id,
    failure_mode: c.failure_mode,
    pass: failed.length === 0,
    failed_checks: failed,
    state: d.run.state,
    error_class: errorClass,
    error: d.run.error ? `${failedNode(d) ?? 'run'}: ${d.run.error.message}` : null,
    before: strip(before),
    after: after && strip(after),
    verdict,
    model_requests: seen.requests.length,
    input_tokens: d.usage.input_tokens,
    output_tokens: d.usage.output_tokens,
    cost_usd: d.usage.cost.amount,
    latency_ms: atts.length ? end - start : NaN,
  };
}

const failedNode = (d: any): string | undefined => d.attempts.filter((a: any) => a.state === 'failed').at(-1)?.node_id;

const strip = ({ match: _, ...s }: Score & { match?: unknown }): Score => s;
const pct = (x: number | null) => (x === null ? 'n/a' : `${Math.round(x * 100)}%`);

function report(results: Result[], live: boolean): string {
  const scored = results.filter((r) => r.after);
  const b = aggregate(scored.map((r) => r.before));
  const a = aggregate(scored.map((r) => r.after!));
  const cost = totalCost(results.map((r) => r.cost_usd));
  const lines = [
    `# Workflow eval: PR review${live ? ' (live models)' : ''}`,
    '',
    `Generated by \`npm run eval${live ? ' -- --live' : ''}\` on ${new Date().toISOString().slice(0, 10)}. ${results.length} labelled cases from \`bench/eval/pr-review\`, each tagged with one agent failure mode. See [eval.md](eval.md) for what this measures.`,
    '',
    live
      ? 'The reviewers, the verifier and the summarizer ran on the GitHub Copilot models their profiles name. Git and GitHub were local stand-ins and nothing was posted outside the machine. The labelled set is small, so treat these numbers as a smoke test, not a benchmark.'
      : '**Scripted tier.** Every agent reply comes from the case file, so the precision and recall below show what the workflow does with those replies (what triage keeps and drops), not how good any model is. Cost uses placeholder Copilot rates, to show whether cost can be estimated at all.',
    '',
    '## Summary',
    '',
    '| | Before the verifier | After the verifier (triage kept) |',
    '|---|---|---|',
    `| Findings reported | ${b.reported} | ${a.reported} |`,
    `| True positives | ${b.true_positives} | ${a.true_positives} |`,
    `| False positives | ${b.false_positives} | ${a.false_positives} |`,
    `| Precision | ${pct(b.precision)} | ${pct(a.precision)} |`,
    `| Recall | ${pct(b.recall)} | ${pct(a.recall)} |`,
    '',
    `Cases passing their failure-mode check: ${results.filter((r) => r.pass).length} / ${results.length}. Model requests: ${results.reduce((n, r) => n + r.model_requests, 0)}${live ? ' (not counted against live endpoints)' : ''}. Total cost: ${cost === null ? `unavailable for ${results.filter((r) => r.cost_usd === null).length} of ${results.length} runs` : `$${cost.toFixed(4)} (estimated)`}.`,
    '',
    `Precision and recall are micro-averaged over the ${scored.length} cases that reached triage; n/a means nothing was reported or nothing was labelled.`,
    '',
    '## By case',
    '',
    '| Case | Failure mode | Result | Run | Precision before → after | Recall before → after | Cost |',
    '|---|---|---|---|---|---|---|',
    ...results.map((r) => `| ${r.case} | ${r.failure_mode} | ${r.pass ? 'pass' : '**fail**'} | ${r.state}${r.error_class ? ` (${r.error_class})` : ''} | ${pct(r.before.precision)} → ${r.after ? pct(r.after.precision) : 'n/a'} | ${pct(r.before.recall)} → ${r.after ? pct(r.after.recall) : 'n/a'} | ${r.cost_usd === null ? 'unavailable' : `$${r.cost_usd.toFixed(4)}`} |`),
    '',
    '## Failed checks',
    '',
    results.some((r) => !r.pass) ? results.filter((r) => !r.pass).map((r) => `- ${r.case}: ${r.failed_checks.join('; ')}${r.error ? `. Error: ${r.error}` : ''}`).join('\n') : 'None.',
    '',
    'Raw results are in the JSON file next to this report.',
    '',
  ];
  return lines.join('\n');
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('bench/eval.ts')) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
