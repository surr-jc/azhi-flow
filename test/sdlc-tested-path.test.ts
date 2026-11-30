import { describe, expect, it } from 'vitest';
import { compile } from '../src/compiler/compile.js';
import { loadDefinitionText } from '../src/definition/load.js';
import { packageFromDirectory } from '../src/definition/package.js';

/**
 * The usual path of a delivery workflow (the base branch passes its tests, the review approves the first build) must
 * reach the release. A step that only reads another path's step through has() still depends on it, and the engine
 * skips a step when anything it depends on was skipped. This walks the engine's skip rule over the compiled plan.
 */
const ROUTES: Record<string, string> = { dor_gate: 'ready', preflight_gate: 'ok', build_mode: 'tested', lite_gate_1: 'ok', ship_gate: 'ship' };

function walk(dir: string) {
  const pkg = packageFromDirectory(dir);
  const def = loadDefinitionText(pkg.readText(pkg.manifest.workflow)!).definition!;
  const nodes = compile(def, { pkg }).plan!.nodes;
  const ran = new Map<string, boolean>();
  const taken = new Map<string, string>();
  // Inputs this run does not give: a Jira ticket and a Confluence page.
  const off = new Set(['jira_issue', 'confluence_page']);
  while (ran.size < nodes.length) {
    const node = nodes.find((n) => !ran.has(n.id) && n.deps.every((d) => ran.has(d)))!;
    const routedOut = node.route && taken.get(node.route.condition) !== node.route.route;
    const blocked = (d: string) => ran.get(d) === false;
    const skip = off.has(node.id) || routedOut || (node.def.merge === 'any' ? node.deps.length > 0 && node.deps.every(blocked) : node.deps.some(blocked));
    ran.set(node.id, !skip);
    const routes = (node.def as { routes?: Record<string, string[]> }).routes;
    if (!skip && routes) {
      const want = ROUTES[node.id] ?? Object.keys(routes)[0]!;
      expect(Object.keys(routes), `${node.id} routes`).toContain(want);
      taken.set(node.id, want);
    }
  }
  return ran;
}

describe.each(['ai-sdlc-v2', 'sdlc-universal', 'sdlc-lean'])('%s on a repository whose tests pass', (example) => {
  it('builds, reviews and reaches the release', () => {
    const ran = walk(`examples/${example}`);
    for (const id of ['plan', 'design_review', 'build', 'change_1', 'lite_review_1', 'finalize', 'release_approval', 'push_branch', 'open_pr']) {
      expect(ran.get(id), id).toBe(true);
    }
  });
});
