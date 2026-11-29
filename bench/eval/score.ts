/**
 * Scoring for the workflow eval (`npm run eval`): matches a workflow's findings to a case's labelled
 * defects and turns the matches into precision and recall. Pure functions, no I/O.
 *
 * A finding matches a label when the paths are equal and its line falls inside the label's range,
 * widened by LINE_SLACK on each side; a finding without a line matches on the path alone. Each label
 * is matched at most once, so two findings on one defect count one hit and one false positive.
 * A ratio whose denominator is zero is null, never 0 or 1: "no findings" says nothing about precision.
 */

export const LINE_SLACK = 3;

export interface Label {
  path: string;
  lines: [number, number];
  kind: string;
}

export interface Finding {
  path: string;
  line?: number | null;
  id?: string;
  title?: string;
}

export interface Match {
  matched: Array<{ finding: Finding; label: Label }>;
  false_positives: Finding[];
  missed: Label[];
}

export interface Score {
  reported: number;
  labels: number;
  true_positives: number;
  false_positives: number;
  missed: number;
  precision: number | null;
  recall: number | null;
}

const hits = (f: Finding, l: Label) => f.path === l.path && (f.line == null || (f.line >= l.lines[0] - LINE_SLACK && f.line <= l.lines[1] + LINE_SLACK));

export function matchFindings(findings: Finding[], labels: Label[]): Match {
  const free = new Set(labels.map((_, i) => i));
  const matched: Match['matched'] = [];
  const false_positives: Finding[] = [];
  // Findings with a line are matched first, so a path-only finding cannot take a label a precise one needs.
  const ordered = [...findings].sort((a, b) => Number(a.line == null) - Number(b.line == null));
  for (const f of ordered) {
    const i = [...free].find((j) => hits(f, labels[j]!));
    if (i === undefined) false_positives.push(f);
    else {
      free.delete(i);
      matched.push({ finding: f, label: labels[i]! });
    }
  }
  return { matched, false_positives, missed: [...free].map((i) => labels[i]!) };
}

const ratio = (n: number, d: number) => (d === 0 ? null : n / d);

export function scoreCase(findings: Finding[], labels: Label[]): Score & { match: Match } {
  const match = matchFindings(findings, labels);
  const tp = match.matched.length;
  return {
    reported: findings.length,
    labels: labels.length,
    true_positives: tp,
    false_positives: match.false_positives.length,
    missed: match.missed.length,
    precision: ratio(tp, findings.length),
    recall: ratio(tp, labels.length),
    match,
  };
}

/** Micro-averaged totals over several scores (sums the counts, then divides). */
export function aggregate(scores: Score[]): Score {
  const sum = (k: keyof Score) => scores.reduce((n, s) => n + (s[k] as number), 0);
  const tp = sum('true_positives');
  return {
    reported: sum('reported'),
    labels: sum('labels'),
    true_positives: tp,
    false_positives: sum('false_positives'),
    missed: sum('missed'),
    precision: ratio(tp, sum('reported')),
    recall: ratio(tp, sum('labels')),
  };
}

/** Total cost, or null when any run's cost is unknown (a partial sum would read as the whole). */
export function totalCost(costs: Array<number | null>): number | null {
  return costs.some((c) => c === null) ? null : costs.reduce<number>((n, c) => n + c!, 0);
}
