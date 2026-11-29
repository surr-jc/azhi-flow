import type { AgentNode } from '../definition/types.js';
import type { ExecutionPlan, PlanNode } from '../compiler/plan.js';

/**
 * Failure-mode coverage: the seven ways an agent run fails while it looks green, and how far this workflow is
 * protected against each one (docs/failure-modes.md). Like policy coverage, it is read from the compiled plan and
 * says only what the platform enforces; what it cannot see is `unobservable`, never assumed.
 */
export type FailureMode = 'contract' | 'evidence' | 'injection' | 'permission' | 'duplicate_write' | 'false_done' | 'no_progress';
export type ModeStatus = 'enforced' | 'partial' | 'unobservable' | 'not_applicable';

export interface ModeCoverage {
  mode: FailureMode;
  name: string;
  status: ModeStatus;
  detail: string;
}

export function failureModeCoverage(plan: Pick<ExecutionPlan, 'nodes' | 'taint'>): ModeCoverage[] {
  const agents = plan.nodes.filter((n) => n.type === 'agent');
  const writes = plan.nodes.filter((n) => n.type === 'notify' || (n.tool !== undefined && n.tool.effect !== 'read'));
  const writingAgents = agents.filter((n) => n.agentTools?.some((t) => t.effect !== 'read'));
  const anyWrite = writes.length > 0 || writingAgents.length > 0;
  const def = (n: PlanNode) => n.def as AgentNode;
  const list = (ns: PlanNode[]) => ns.map((n) => n.id).join(', ');
  const out: ModeCoverage[] = [];

  out.push(
    agents.length || plan.nodes.some((n) => n.tool)
      ? { mode: 'contract', name: 'wrong tool contract', status: 'enforced', detail: 'tool arguments are validated by the gateway and agent output against its output_schema, with at most 2 repairs' }
      : { mode: 'contract', name: 'wrong tool contract', status: 'not_applicable', detail: 'no agent or tool steps' },
  );

  const grounded = agents.filter((n) => def(n).datasets?.length);
  out.push(
    !agents.length
      ? { mode: 'evidence', name: 'wrong or stale evidence', status: 'not_applicable', detail: 'no agent steps' }
      : grounded.length
        ? { mode: 'evidence', name: 'wrong or stale evidence', status: 'partial', detail: `${list(grounded)} may cite only the excerpts they were given, from pinned dataset revisions; extracted values are not checked against their source` }
        : { mode: 'evidence', name: 'wrong or stale evidence', status: 'unobservable', detail: 'nothing checks that values an agent reports match their source; use an eval set (docs/eval.md)' },
  );

  const tainted = Object.keys(plan.taint.tainted);
  out.push(
    !agents.length
      ? { mode: 'injection', name: 'untrusted text treated as a command', status: 'not_applicable', detail: 'no agent steps' }
      : {
          mode: 'injection',
          name: 'untrusted text treated as a command',
          status: 'enforced',
          detail: tainted.length
            ? `${tainted.length} tainted agent step(s) (${tainted.join(', ')}); every write they can reach is gated by an approval, a CEL guard or a safe-for-tainted tool (compile-time rule)`
            : 'no agent step reads untrusted data',
        },
  );

  out.push(
    !anyWrite
      ? { mode: 'permission', name: 'call crosses a permission boundary', status: 'not_applicable', detail: 'no writes' }
      : { mode: 'permission', name: 'call crosses a permission boundary', status: 'partial', detail: "the gateway allows only each step's declared tools under the run token; that an approval binds to the exact payload written is not yet proven by a conformance test" },
  );

  const outsideGateway = agents.filter((n) => def(n).workspace?.mode === 'write');
  out.push(
    !anyWrite && !outsideGateway.length
      ? { mode: 'duplicate_write', name: 'retry repeats a side effect', status: 'not_applicable', detail: 'no writes' }
      : outsideGateway.length
        ? { mode: 'duplicate_write', name: 'retry repeats a side effect', status: 'partial', detail: `gateway writes are exactly-once through the action ledger; ${list(outsideGateway)} change(s) a checkout outside the ledger` }
        : { mode: 'duplicate_write', name: 'retry repeats a side effect', status: 'enforced', detail: 'every write goes through the action ledger: one action ID across retries, reconciled after a crash' },
  );

  const ungatedDone = writingAgents.filter((n) => !def(n).completes_with?.length);
  out.push(
    !writingAgents.length
      ? anyWrite
        ? { mode: 'false_done', name: 'false "done"', status: 'enforced', detail: 'write steps finish only with a ledger receipt' }
        : { mode: 'false_done', name: 'false "done"', status: 'not_applicable', detail: 'no writes' }
      : ungatedDone.length
        ? { mode: 'false_done', name: 'false "done"', status: 'partial', detail: `${list(ungatedDone)} may finish without writing; set completes_with to require a receipt` }
        : { mode: 'false_done', name: 'false "done"', status: 'enforced', detail: 'agent steps with write tools finish only after a receipt from their completes_with tools' },
  );

  const unbudgeted = agents.filter((n) => def(n).budget?.max_tool_calls === undefined);
  out.push(
    !agents.length
      ? { mode: 'no_progress', name: 'loop with no progress', status: 'not_applicable', detail: 'no agent steps' }
      : {
          mode: 'no_progress',
          name: 'loop with no progress',
          status: unbudgeted.length ? 'partial' : 'enforced',
          detail: `a step stops after repeating a failing call, or the same call with the same result, more than twice${unbudgeted.length ? `; ${list(unbudgeted)} ha${unbudgeted.length === 1 ? 's' : 've'} no max_tool_calls, so a loop of changing calls ends only at the timeout` : '; every agent step has max_tool_calls'}`,
        },
  );
  return out;
}
