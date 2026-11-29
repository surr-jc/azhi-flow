import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { missingReceipts } from '../src/agents/limits.js';
import { compile } from '../src/compiler/compile.js';
import { untrustedEventInputs } from '../src/compiler/taint.js';
import { loadDefinitionText } from '../src/definition/load.js';
import { packageFromFiles } from '../src/definition/package.js';
import { staticCatalog, type ToolSpec } from '../src/gateway/types.js';
import { failureModeCoverage } from '../src/plan/failure-modes.js';
import { startHarness, temporalAvailable, uploadDir, waitForRun, type Harness } from './helpers/harness.js';

/**
 * Conformance for docs/failure-modes.md: each mode the platform enforces has a fault fixture that is caught and a
 * control that passes.
 */
const tool = (id: string, effect: ToolSpec['effect']): ToolSpec => ({
  id,
  version: 1,
  description: id,
  effect,
  transport: { kind: 'builtin', name: 'fixture' },
  input_schema: { type: 'object' },
  output_schema: { type: 'object' },
});
const catalog = staticCatalog([tool('ci.list-runs', 'read'), tool('jira.create', 'write-dedupable')]);
const files = new Map([['profiles/analyst@1.yaml', Buffer.from('instructions: analyse\n')]]);

function build(text: string) {
  const loaded = loadDefinitionText(text);
  if (!loaded.definition) throw new Error(JSON.stringify(loaded.diagnostics));
  return compile(loaded.definition, { catalog, pkg: packageFromFiles('workflow.yaml', new Map([...files, ['workflow.yaml', Buffer.from(text)]])) });
}
const errors = (r: ReturnType<typeof build>) => r.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);

/** An agent that files a ticket from a run input a GitHub trigger maps; `title` is typed by `inputType`. */
const triggered = (inputType: string, agentExtra = '') => `schema_version: "2.0"
id: t
trigger:
  events:
    - source: github
      on: [pull_request.opened]
      inputs: {title: event.pull_request.title}
inputs:
  type: object
  properties: {title: ${inputType}}
nodes:
  - id: file
    type: agent
    profile: analyst@1
    input: {ref: inputs.title}
    tools: [jira.create@1]
    output_schema: {type: object}
${agentExtra}`;

describe('mode 3: untrusted text treated as a command', () => {
  it('fault: an agent reading a trigger-mapped string may not write ungated', () => {
    const r = build(triggered('{type: string}'));
    expect(errors(r)).toContain('tainted_write_ungated');
  });

  it('control: a trigger-mapped number or enum is not a taint source', () => {
    expect(build(triggered('{type: integer}')).ok).toBe(true);
    expect(build(triggered('{type: string, enum: [a, b]}')).ok).toBe(true);
  });

  it('lists only the event-mapped inputs the schema does not narrow', () => {
    const def = {
      trigger: { events: [{ inputs: { title: 'event.a', number: 'event.b', kind: 'event.c', free: 'event.d' } }] },
      inputs: { properties: { title: { type: 'string' }, number: { type: 'integer' }, kind: { type: 'string', enum: ['x'] } } },
    };
    expect([...untrustedEventInputs(def)].sort()).toEqual(['free', 'title']);
  });
});

describe('mode 6: false "done"', () => {
  const agent = (extra: string, tools = '[jira.create@1]') => `schema_version: "2.0"
id: t
nodes:
  - id: file
    type: agent
    profile: analyst@1
    tools: ${tools}
    output_schema: {type: object}
${extra}`;

  it('completes_with must name a write tool from the step', () => {
    expect(errors(build(agent('    completes_with: [ci.list-runs@1]', '[jira.create@1, ci.list-runs@1]')))).toContain('invalid_completes_with');
    expect(errors(build(agent('    completes_with: [other.tool@1]')))).toContain('invalid_completes_with');
    expect(build(agent('    completes_with: [jira.create@1]')).ok).toBe(true);
  });

  it('a receipt is missing until the named write has succeeded', () => {
    expect(missingReceipts(['jira.create@1'], [])).toEqual(['jira.create@1']);
    expect(missingReceipts(['jira.create@1'], ['jira.create@1'])).toEqual([]);
    expect(missingReceipts(undefined, undefined)).toEqual([]);
  });

  it('coverage is partial without completes_with and enforced with it', () => {
    const mode = (text: string) => failureModeCoverage(build(text).plan!).find((m) => m.mode === 'false_done')!.status;
    expect(mode(agent(''))).toBe('partial');
    expect(mode(agent('    completes_with: [jira.create@1]'))).toBe('enforced');
  });
});

describe('failure-mode coverage', () => {
  it('labels all seven modes and never claims what it cannot see', () => {
    const r = build(triggered('{type: integer}', '    budget: {max_tool_calls: 5}\n    completes_with: [jira.create@1]'));
    const cov = Object.fromEntries(failureModeCoverage(r.plan!).map((m) => [m.mode, m.status]));
    expect(cov).toEqual({
      contract: 'enforced',
      evidence: 'unobservable',
      injection: 'enforced',
      permission: 'partial',
      duplicate_write: 'enforced',
      false_done: 'enforced',
      no_progress: 'enforced',
    });
  });

  it('a workflow with no agents or writes has nothing to cover', () => {
    const r = build(`schema_version: "2.0"
id: t
nodes:
  - id: fetch
    type: tool
    tool: ci.list-runs@1
`);
    const cov = failureModeCoverage(r.plan!);
    expect(cov.filter((m) => m.status !== 'not_applicable').map((m) => m.mode)).toEqual(['contract']);
  });
});

const up = await temporalAvailable();

/** A copy of the agent fixture with its profile script (and optionally the workflow) replaced. */
function variant(script: unknown[], edit: (wf: string) => string = (w) => w): string {
  const dir = mkdtempSync(join(tmpdir(), 'azhi-modes-'));
  cpSync('test/fixtures/agent', dir, { recursive: true });
  const profile = join(dir, 'profiles/analyst@1.yaml');
  writeFileSync(profile, JSON.stringify({ ...parse(readFileSync(profile, 'utf8')), script }));
  writeFileSync(join(dir, 'workflow.yaml'), edit(readFileSync(join(dir, 'workflow.yaml'), 'utf8')));
  return dir;
}

describe.skipIf(!up)('runtime modes (model agent)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness({ worker: false });
    for (const t of parse(readFileSync('examples/ci-digest/azhi.config.yaml', 'utf8')).tools) await h.api.post('/v1/tools', t);
  });
  afterAll(async () => h?.stop());

  const run = async (dir: string) => {
    const v = (await uploadDir(h.api, dir)).version.id;
    const { run_id } = await h.api.post<{ run_id: string }>('/v1/runs', { version: v, inputs: {} });
    return waitForRun(h.api, run_id);
  };
  const done = { output: { summary: '1 of 4 runs failed (r3).', failed: 1 } };

  it('mode 7 fault: the same call with the same result a third time stops the step', async () => {
    const d = await run(variant([{ tool: 'ci.list-runs@1', args: { team: 'payments' } }], (w) => w.replace('max_tool_calls: 3', 'max_tool_calls: 10')));
    expect(d.run.state).toBe('failed');
    expect(d.run.error.class).toBe('budget_exceeded');
    expect(d.run.error.message).toMatch(/no progress/);
  });

  it('mode 7 control: the same call twice, then an answer, succeeds', async () => {
    const call = { tool: 'ci.list-runs@1', args: { team: 'payments' } };
    const d = await run(variant([call, call, done]));
    expect(d.run.state).toBe('succeeded');
  });
});
