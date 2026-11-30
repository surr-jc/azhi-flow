import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseProfile } from '../src/agents/profile.js';
import { HARNESS_CONTEXT_WARN_TOKENS, harnessContextSize } from '../src/plan/run-plan.js';

/** The run plan's estimate of an OpenCode step's harness size, read from a real package on disk. */
const PKG = 'examples/ai-sdlc-v2';
const read = async (p: string) => (existsSync(join(PKG, p)) ? readFileSync(join(PKG, p)) : undefined);
const len = (p: string) => readFileSync(join(PKG, p), 'utf8').length;

describe('harness context size', () => {
  it('counts the agent and command every turn and each skill body once', async () => {
    const oc = parseProfile(readFileSync(join(PKG, 'profiles/engineer@1.yaml'), 'utf8'), 'engineer@1').harness!.opencode!;
    const hc = await harnessContextSize(oc, read);
    const always = (oc.agent ? len(oc.agent) : 0) + (oc.command ? len(oc.command) : 0);
    const skills = (oc.skills ?? []).reduce((s, d) => s + len(`${d.replace(/\/$/, '')}/SKILL.md`), 0);
    expect(hc).toEqual({ always_chars: always, skill_chars: skills, skills: oc.skills!.length, est_tokens: Math.ceil((always + skills) / 4), over: Math.ceil((always + skills) / 4) > HARNESS_CONTEXT_WARN_TOKENS });
  });

  it('flags a large harness and counts a missing file as empty', async () => {
    const big = Buffer.alloc(HARNESS_CONTEXT_WARN_TOKENS * 4 + 4, 'a');
    expect((await harnessContextSize({ agent: 'a.md' }, async () => big)).over).toBe(true);
    expect(await harnessContextSize({ agent: 'gone.md', skills: ['gone/'] }, async () => undefined)).toEqual({ always_chars: 0, skill_chars: 0, skills: 1, est_tokens: 0, over: false });
  });
});
