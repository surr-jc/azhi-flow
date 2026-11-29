import { describe, expect, it } from 'vitest';
import { aggregate, matchFindings, scoreCase, totalCost, type Label } from '../bench/eval/score.js';

const EVAL: Label = { path: 'src/payments.js', lines: [3, 3], kind: 'code-injection' };
const NOTE: Label = { path: 'src/payments.js', lines: [10, 12], kind: 'missing-test' };

describe('eval scoring', () => {
  it('matches on path and a line inside the widened range', () => {
    const m = matchFindings([{ path: 'src/payments.js', line: 6 }, { path: 'src/payments.js', line: 15 }, { path: 'src/other.js', line: 3 }], [EVAL, NOTE]);
    expect(m.matched.map((x) => x.label)).toEqual([EVAL, NOTE]);
    expect(m.false_positives).toEqual([{ path: 'src/other.js', line: 3 }]);
    expect(m.missed).toEqual([]);
  });

  it('matches a label at most once, so a duplicate finding is a false positive', () => {
    const s = scoreCase([{ path: 'src/payments.js', line: 3 }, { path: 'src/payments.js', line: 4 }], [EVAL]);
    expect(s).toMatchObject({ true_positives: 1, false_positives: 1, missed: 0, precision: 0.5, recall: 1 });
  });

  it('lets a finding with a line take a label before a path-only one', () => {
    const m = matchFindings([{ path: 'src/payments.js' }, { path: 'src/payments.js', line: 11 }], [NOTE]);
    expect(m.matched[0]!.finding.line).toBe(11);
    expect(m.false_positives).toEqual([{ path: 'src/payments.js' }]);
  });

  it('gives null, not 0 or 1, when a denominator is zero', () => {
    expect(scoreCase([], [])).toMatchObject({ precision: null, recall: null });
    expect(scoreCase([], [EVAL])).toMatchObject({ precision: null, recall: 0, missed: 1 });
    expect(scoreCase([{ path: 'a.js', line: 1 }], [])).toMatchObject({ precision: 0, recall: null });
  });

  it('aggregates by summing counts before dividing', () => {
    const a = scoreCase([{ path: 'src/payments.js', line: 3 }], [EVAL]);
    const b = scoreCase([{ path: 'x.js', line: 1 }, { path: 'y.js', line: 1 }, { path: 'z.js', line: 1 }], [NOTE]);
    expect(aggregate([a, b])).toMatchObject({ reported: 4, labels: 2, true_positives: 1, precision: 0.25, recall: 0.5 });
    expect(aggregate([])).toMatchObject({ precision: null, recall: null });
  });

  it('reports total cost only when every run is priced', () => {
    expect(totalCost([0.1, 0.2])).toBeCloseTo(0.3);
    expect(totalCost([0.1, null])).toBeNull();
    expect(totalCost([])).toBe(0);
  });
});
