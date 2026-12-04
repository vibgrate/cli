// VENDORED from @vibgrate/core-open (packages/vibgrate-core-open) by
// scripts/vendor-core-open.mjs. Do not edit here — change the source package
// and re-run the vendor script. Apache-2.0.
/**
 * CVSS v4.0 base score.
 *
 * OSV advisories often carry both a v3.1 vector and a v4.0 vector. The v4
 * score is not a field on the vector; it comes from the FIRST macrovector
 * tables (the same tables the reference calculator uses). Threat and
 * environmental metrics that a base vector omits take the spec defaults
 * (E:A, CR/IR/AR:H). A vector that is not CVSS:4.0 is `missing` or `invalid`
 * and is not scored as zero.
 */
import type { CvssParseResult } from './cvss.js';
import { CVSS_VECTOR_PARSE_FAILED } from './cvss.js';
import { redactSecrets } from '../utils/redact.js';
import { WARNING_CODES } from '../warnings.js';
import { CVSS4_LOOKUP, CVSS4_MAX_COMPOSED, CVSS4_MAX_SEVERITY } from './cvss4-tables.js';

const BASE_METRICS = ['AV', 'AC', 'AT', 'PR', 'UI', 'VC', 'VI', 'VA', 'SC', 'SI', 'SA'] as const;

const ALLOWED: Record<string, readonly string[]> = {
  AV: ['N', 'A', 'L', 'P'],
  AC: ['L', 'H'],
  AT: ['N', 'P'],
  PR: ['N', 'L', 'H'],
  UI: ['N', 'P', 'A'],
  VC: ['H', 'L', 'N'],
  VI: ['H', 'L', 'N'],
  VA: ['H', 'L', 'N'],
  SC: ['H', 'L', 'N'],
  SI: ['S', 'H', 'L', 'N'],
  SA: ['S', 'H', 'L', 'N'],
};

const AV_LEVELS: Record<string, number> = { N: 0, A: 0.1, L: 0.2, P: 0.3 };
const PR_LEVELS: Record<string, number> = { N: 0, L: 0.1, H: 0.2 };
const UI_LEVELS: Record<string, number> = { N: 0, P: 0.1, A: 0.2 };
const AC_LEVELS: Record<string, number> = { L: 0, H: 0.1 };
const AT_LEVELS: Record<string, number> = { N: 0, P: 0.1 };
const CIA_LEVELS: Record<string, number> = { H: 0, L: 0.1, N: 0.2 };
const SUB_LEVELS: Record<string, number> = { S: 0, H: 0.1, L: 0.2, N: 0.3 };
const REQ_LEVELS: Record<string, number> = { H: 0, M: 0.1, L: 0.2 };

type Metrics = Record<string, string>;

function invalid(reason: string): CvssParseResult {
  const message = redactSecrets(
    `CVSS vector failed to parse (${CVSS_VECTOR_PARSE_FAILED}): ${reason}. Replace it with a CVSS:4.0 base vector, or omit the vector.`,
  );
  return {
    status: 'invalid',
    diagnostic: { code: CVSS_VECTOR_PARSE_FAILED, warnCode: WARNING_CODES.CVSS_UNPARSEABLE, message },
  };
}

function readMetrics(vector: string): Metrics | CvssParseResult {
  const parts = vector.trim().split('/');
  if (!/^CVSS:4\.0$/i.test(parts[0] ?? '')) {
    if (!vector.trim()) return { status: 'missing' };
    if (/^CVSS:4/i.test(parts[0] ?? '')) return invalid(`${(parts[0] ?? '').toUpperCase()} is not a CVSS:4.0 base vector`);
    return { status: 'missing' };
  }
  const metrics: Metrics = { E: 'X', CR: 'X', IR: 'X', AR: 'X' };
  for (const part of parts.slice(1)) {
    const split = part.indexOf(':');
    if (split <= 0) return invalid(`"${part}" is not a metric:value pair`);
    const key = part.slice(0, split).toUpperCase();
    const value = part.slice(split + 1).toUpperCase();
    metrics[key] = value;
  }
  for (const key of BASE_METRICS) {
    const value = metrics[key];
    const allowed = ALLOWED[key]!;
    if (!value) return invalid(`${key} is missing`);
    if (!allowed.includes(value)) return invalid(`${key} is "${value}" (expected ${allowed.join(', ')})`);
  }
  return metrics;
}

/** Effective metric: X on threat/requirements takes the spec worst case; a modified metric overwrites its base. */
function metric(metrics: Metrics, key: string): string {
  const modified = metrics[`M${key}`];
  if (modified && modified !== 'X') return modified;
  const selected = metrics[key];
  if (key === 'E' && (selected === 'X' || selected === undefined)) return 'A';
  if ((key === 'CR' || key === 'IR' || key === 'AR') && (selected === 'X' || selected === undefined)) return 'H';
  return selected ?? 'X';
}

function macroVector(metrics: Metrics): string {
  const av = metric(metrics, 'AV');
  const pr = metric(metrics, 'PR');
  const ui = metric(metrics, 'UI');
  let eq1: string;
  if (av === 'N' && pr === 'N' && ui === 'N') eq1 = '0';
  else if ((av === 'N' || pr === 'N' || ui === 'N') && av !== 'P') eq1 = '1';
  else eq1 = '2';

  const eq2 = metric(metrics, 'AC') === 'L' && metric(metrics, 'AT') === 'N' ? '0' : '1';

  const vc = metric(metrics, 'VC');
  const vi = metric(metrics, 'VI');
  const va = metric(metrics, 'VA');
  let eq3: string;
  if (vc === 'H' && vi === 'H') eq3 = '0';
  else if (vc === 'H' || vi === 'H' || va === 'H') eq3 = '1';
  else eq3 = '2';

  const msi = metric(metrics, 'MSI');
  const msa = metric(metrics, 'MSA');
  const sc = metric(metrics, 'SC');
  const si = metric(metrics, 'SI');
  const sa = metric(metrics, 'SA');
  let eq4: string;
  if (msi === 'S' || msa === 'S') eq4 = '0';
  else if (sc === 'H' || si === 'H' || sa === 'H') eq4 = '1';
  else eq4 = '2';

  const e = metric(metrics, 'E');
  const eq5 = e === 'A' ? '0' : e === 'P' ? '1' : '2';

  const cr = metric(metrics, 'CR');
  const ir = metric(metrics, 'IR');
  const ar = metric(metrics, 'AR');
  const eq6 =
    (cr === 'H' && vc === 'H') || (ir === 'H' && vi === 'H') || (ar === 'H' && va === 'H') ? '0' : '1';

  return eq1 + eq2 + eq3 + eq4 + eq5 + eq6;
}

function lookupScore(macro: string): number | undefined {
  const score = CVSS4_LOOKUP[macro];
  return typeof score === 'number' ? score : undefined;
}

function eqMaxes(macro: string, eq: number): string[] {
  const table = CVSS4_MAX_COMPOSED as unknown as Record<string, unknown>;
  const bucket = table[`eq${eq}`] as Record<string, unknown> | undefined;
  const cell = bucket?.[macro[eq - 1]!];
  if (eq === 3) {
    const nested = cell as Record<string, string[]> | undefined;
    return nested?.[macro[5]!] ?? [];
  }
  return Array.isArray(cell) ? (cell as string[]) : [];
}

function extractMetric(fragment: string, key: string): string {
  const at = fragment.indexOf(`${key}:`);
  if (at < 0) return '';
  const rest = fragment.slice(at + key.length + 1);
  const slash = rest.indexOf('/');
  return slash < 0 ? rest : rest.slice(0, slash);
}

function level(table: Record<string, number>, value: string): number {
  return table[value] ?? 0;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function scoreMetrics(metrics: Metrics): number | null {
  const noImpact = ['VC', 'VI', 'VA', 'SC', 'SI', 'SA'].every((key) => metric(metrics, key) === 'N');
  if (noImpact) return 0;

  const macro = macroVector(metrics);
  const value = lookupScore(macro);
  if (value === undefined) return null;

  const eq = macro.split('').map((digit) => Number(digit));
  const next = (index: number, delta: number): string => {
    const copy = [...eq];
    copy[index] = (copy[index] ?? 0) + delta;
    return copy.join('');
  };

  const eq3 = eq[2]!;
  const eq6 = eq[5]!;
  let scoreEq3: number | undefined;
  if (eq3 === 0 && eq6 === 0) {
    const left = lookupScore(next(5, 1));
    const right = lookupScore(next(2, 1));
    scoreEq3 = left !== undefined && right !== undefined ? Math.max(left, right) : left ?? right;
  } else if (eq3 === 1 && eq6 === 0) {
    scoreEq3 = lookupScore(next(5, 1));
  } else if (eq3 === 0 && eq6 === 1) {
    scoreEq3 = lookupScore(next(2, 1));
  } else if (eq3 === 1 && eq6 === 1) {
    scoreEq3 = lookupScore(next(2, 1));
  } else {
    const copy = [...eq];
    copy[2] = eq3 + 1;
    copy[5] = eq6 + 1;
    scoreEq3 = lookupScore(copy.join(''));
  }

  const distances = [
    { lower: lookupScore(next(0, 1)), depth: CVSS4_MAX_SEVERITY.eq1[String(eq[0]) as '0'], current: 0 },
    { lower: lookupScore(next(1, 1)), depth: CVSS4_MAX_SEVERITY.eq2[String(eq[1]) as '0'], current: 0 },
    { lower: scoreEq3, depth: (CVSS4_MAX_SEVERITY.eq3eq6[String(eq3) as '0'] as Record<string, number> | undefined)?.[String(eq6)], current: 0 },
    { lower: lookupScore(next(3, 1)), depth: CVSS4_MAX_SEVERITY.eq4[String(eq[3]) as '0'], current: 0 },
    { lower: lookupScore(next(4, 1)), depth: 1, current: 0 },
  ];

  const maxVectors: string[] = [];
  for (const a of eqMaxes(macro, 1)) {
    for (const b of eqMaxes(macro, 2)) {
      for (const c of eqMaxes(macro, 3)) {
        for (const d of eqMaxes(macro, 4)) {
          for (const e of eqMaxes(macro, 5)) maxVectors.push(a + b + c + d + e);
        }
      }
    }
  }

  let picked: string | undefined;
  for (const candidate of maxVectors) {
    const gaps = [
      level(AV_LEVELS, metric(metrics, 'AV')) - level(AV_LEVELS, extractMetric(candidate, 'AV')),
      level(PR_LEVELS, metric(metrics, 'PR')) - level(PR_LEVELS, extractMetric(candidate, 'PR')),
      level(UI_LEVELS, metric(metrics, 'UI')) - level(UI_LEVELS, extractMetric(candidate, 'UI')),
      level(AC_LEVELS, metric(metrics, 'AC')) - level(AC_LEVELS, extractMetric(candidate, 'AC')),
      level(AT_LEVELS, metric(metrics, 'AT')) - level(AT_LEVELS, extractMetric(candidate, 'AT')),
      level(CIA_LEVELS, metric(metrics, 'VC')) - level(CIA_LEVELS, extractMetric(candidate, 'VC')),
      level(CIA_LEVELS, metric(metrics, 'VI')) - level(CIA_LEVELS, extractMetric(candidate, 'VI')),
      level(CIA_LEVELS, metric(metrics, 'VA')) - level(CIA_LEVELS, extractMetric(candidate, 'VA')),
      level(SUB_LEVELS, metric(metrics, 'SC')) - level(SUB_LEVELS, extractMetric(candidate, 'SC')),
      level(SUB_LEVELS, metric(metrics, 'SI')) - level(SUB_LEVELS, extractMetric(candidate, 'SI')),
      level(SUB_LEVELS, metric(metrics, 'SA')) - level(SUB_LEVELS, extractMetric(candidate, 'SA')),
      level(REQ_LEVELS, metric(metrics, 'CR')) - level(REQ_LEVELS, extractMetric(candidate, 'CR')),
      level(REQ_LEVELS, metric(metrics, 'IR')) - level(REQ_LEVELS, extractMetric(candidate, 'IR')),
      level(REQ_LEVELS, metric(metrics, 'AR')) - level(REQ_LEVELS, extractMetric(candidate, 'AR')),
    ];
    if (gaps.some((gap) => gap < 0)) continue;
    picked = candidate;
    distances[0]!.current =
      level(AV_LEVELS, metric(metrics, 'AV')) - level(AV_LEVELS, extractMetric(picked, 'AV'))
      + (level(PR_LEVELS, metric(metrics, 'PR')) - level(PR_LEVELS, extractMetric(picked, 'PR')))
      + (level(UI_LEVELS, metric(metrics, 'UI')) - level(UI_LEVELS, extractMetric(picked, 'UI')));
    distances[1]!.current =
      level(AC_LEVELS, metric(metrics, 'AC')) - level(AC_LEVELS, extractMetric(picked, 'AC'))
      + (level(AT_LEVELS, metric(metrics, 'AT')) - level(AT_LEVELS, extractMetric(picked, 'AT')));
    distances[2]!.current =
      level(CIA_LEVELS, metric(metrics, 'VC')) - level(CIA_LEVELS, extractMetric(picked, 'VC'))
      + (level(CIA_LEVELS, metric(metrics, 'VI')) - level(CIA_LEVELS, extractMetric(picked, 'VI')))
      + (level(CIA_LEVELS, metric(metrics, 'VA')) - level(CIA_LEVELS, extractMetric(picked, 'VA')))
      + (level(REQ_LEVELS, metric(metrics, 'CR')) - level(REQ_LEVELS, extractMetric(picked, 'CR')))
      + (level(REQ_LEVELS, metric(metrics, 'IR')) - level(REQ_LEVELS, extractMetric(picked, 'IR')))
      + (level(REQ_LEVELS, metric(metrics, 'AR')) - level(REQ_LEVELS, extractMetric(picked, 'AR')));
    distances[3]!.current =
      level(SUB_LEVELS, metric(metrics, 'SC')) - level(SUB_LEVELS, extractMetric(picked, 'SC'))
      + (level(SUB_LEVELS, metric(metrics, 'SI')) - level(SUB_LEVELS, extractMetric(picked, 'SI')))
      + (level(SUB_LEVELS, metric(metrics, 'SA')) - level(SUB_LEVELS, extractMetric(picked, 'SA')));
    break;
  }

  let mean = 0;
  let n = 0;
  for (const row of distances) {
    if (row.lower === undefined || !row.depth) continue;
    const available = value - row.lower;
    if (Number.isNaN(available)) continue;
    n += 1;
    const proportion = row.current / (row.depth * 0.1);
    mean += available * proportion;
  }
  if (n > 0) mean /= n;
  return round1(Math.min(10, Math.max(0, value - mean)));
}

/** Score a CVSS:4.0 vector. Anything else is missing (not v4) or invalid (v4 that cannot be scored). */
export function parseCvssV4(vector: string | null | undefined): CvssParseResult {
  if (vector == null || typeof vector !== 'string' || !vector.trim()) return { status: 'missing' };
  if (!/^CVSS:4/i.test(vector.trim())) return { status: 'missing' };
  const metrics = readMetrics(vector);
  if ('status' in metrics) return metrics as CvssParseResult;
  const score = scoreMetrics(metrics);
  if (score === null) return invalid('the CVSS:4.0 macrovector has no score in the FIRST tables');
  return { status: 'parsed', score };
}
