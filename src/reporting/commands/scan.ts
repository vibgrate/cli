import * as path from 'node:path';
import { Command } from 'commander';
import chalk from 'chalk';
import {
  runCoreScan,
  refineArchitectureWithGraph,
  refineArchitectureWithAstRoles,
  pathExists,
  parseDsn,
  prepareCompressedUpload,
  fetchScanPreflight,
  fetchRiskySymbols,
  PROJECT_TYPE_TO_OSV_ECOSYSTEM,
  computeRepoFingerprint,
  detectVcs,
  resolveRepositoryName,
  parseExcludePatterns,
  loadConfig,
  findConfigFile,
} from '../../core-open/index.js';
import { compareCodeUnits } from '../../core-open/utils/code-unit.js';
import { writeScanSummary } from '../scan-summary.js';
import {
  compareDriftBudget,
  DRIFT_WORSENING_BASELINE_UNUSABLE,
  DRIFT_WORSENING_NO_BASELINE,
  evaluateConfigDriftBudget,
} from '../drift-budget-gate.js';
import { advisoriesForEpssGate, epssAdvisoryRow, evaluateEpssGate, parseEpssThreshold } from '../epss-gate.js';
import {
  ARCHITECTURE_NEEDS_GRAPH,
  ARCHITECTURE_NOT_CLASSIFIED,
  IAC_NEEDS_GRAPH,
  architectureGateSuite,
  configDriftBudgetAbsentCase,
  configDriftBudgetCases,
  driftBudgetFlagCase,
  driftWorseningFlagCase,
  epssGateCase,
  securityGateSuite,
  securityNotEvaluatedMessage,
  securityUnavailableMessage,
  writeScanJUnit,
  type JUnitSuite,
  type JUnitTestCase,
} from '../junit-report.js';
import type { ScanOptions, ScanArtifact } from '../../core-open/index.js';
import { analyzeReachability, collectPreflightDependencies } from '../reachability.js';
import type { VgGraph } from '../../schema.js';
import { inventory } from '../../engine/drift.js';
import { loadStandards, checkStandards } from '../../engine/standards.js';
import { loadAdvancedScanHook } from '../advanced-hook.js';
import { VERSION } from '../version.js';
import { resolveIngestHost } from './dsn.js';
import { dashHostForIngestHost } from '../regions.js';
import { resolveDsn } from '../credentials.js';
import { installId } from '../../engine/stats-share.js';
import { buildClaimUrl } from './push.js';
import { emitIngestIdLine, emitDriftScoreLine } from '../utils/ingest-id-output.js';
import { formatUploadHttpFailure, uploadScanArtifact } from '../utils/upload.js';
import { redactForDisplay } from '../../core-open/utils/redact.js';
import { buildGraph } from '../../engine/build.js';
import { withCoalescedWarningStderr } from '../../engine/coalesce-warnings.js';
import { assertLockfilesValid, LockfileSyntaxError } from '../../engine/lockfile-guard.js';
import { parseFailureWarningLines } from '../../engine/parse-warning.js';
import { writeArtifacts, resolveGraphPath } from '../../engine/artifacts.js';
import { readHaileSidecar } from '../../engine/haile/sidecar.js';
import { isUsableHaileSymbol } from '../../engine/haile/format.js';
import { writeSnapshot } from '../../engine/freshness.js';
import { detectAiAssistant, printAiContextPrompt } from '../ai-context-prompt.js';
import { resolveCliInvocation } from '../../util/cli-invocation.js';
import { CliError, ExitCode, usageError } from '../../util/exit.js';
import { assertSafeWalkRoot, UnsafeRootError } from '../../core-open/utils/root-safety.js';
import { loadPackageVersionManifest, PackageManifestError } from '../package-version-manifest.js';
import { runSecurityPacks, type SecurityRunResult } from '../../security/run-packs.js';
import { evaluateSecurityGate, lowestThreshold, parseFailOn } from '../../security/gate.js';
import { securityFindingRow, securityPacksLabel } from '../../core-open/formatters/text.js';

/** The security packs `--iac` requests from the Architecture module. */
const IAC_PACKS = ['iac-cis-v1'] as const;

/**
 * Whether `scan` should build the local code map after scoring drift.
 *
 * The code map is a *local artifact* — it writes `.vibgrate/graph.json`, the
 * graph report/html, and a freshness snapshot, and building it runs the
 * memory-heavy in-process TypeScript program. It is therefore skipped whenever
 * the caller has opted out of local artifacts:
 *
 * - `--no-graph`  (`opts.graph === false`) — explicit opt-out.
 * - `--max-privacy` — strongest privacy mode, which means "no local artifacts".
 * - `--no-local-artifacts` — "Do not write .vibgrate JSON artifacts to disk";
 *   graph.json is one of those artifacts, so building it violated the flag's
 *   contract *and* let the optional map build OOM-kill baseline scans (e.g. the
 *   migration `scan --push --no-local-artifacts` path), taking `--push` down
 *   with it even though drift and findings were already computed.
 */
export function shouldBuildCodeMap(opts: {
  graph?: boolean;
  maxPrivacy?: boolean;
  noLocalArtifacts?: boolean;
}): boolean {
  return opts.graph !== false && !opts.maxPrivacy && !opts.noLocalArtifacts;
}

function architectureGraphView(graph: VgGraph) {
  return {
    nodes: graph.nodes.map((n) => ({ id: n.id, file: n.file, kind: n.kind })),
    edges: graph.edges.map((e) => ({
      src: e.src,
      dst: e.dst,
      kind: e.kind,
      confidence: e.confidence,
      resolution: e.resolution,
    })),
  };
}

/**
 * Reachability hand-off: post the scan's dependency coordinates to the scan
 * symbols preflight, run the local graph query against the returned risky-symbol
 * manifest, and attach the verdicts to the artifact (uploaded with the push).
 * Best-effort — a failure here never fails or delays the scan.
 */
async function attachReachability(
  artifact: ScanArtifact,
  rootDir: string,
  opts: ScanOptions,
  graph: VgGraph,
): Promise<void> {
  try {
    const dsn = resolveDsn(opts.dsn);
    if (!dsn) return;
    const parsed = parseDsn(dsn);
    if (!parsed) return;
    const ingestHost = opts.region ? resolveIngestHost(opts.region) : parsed.host;

    const dependencies = collectPreflightDependencies(artifact.projects, PROJECT_TYPE_TO_OSV_ECOSYSTEM);
    if (dependencies.length === 0) return;

    const manifest = await fetchRiskySymbols(parsed, ingestHost, dependencies);
    if (manifest.status !== 'ok' || !manifest.advisories) return;

    artifact.reachability = await analyzeReachability({
      graph,
      rootDir,
      manifest: manifest.advisories,
      dependencies,
    });

    if (!opts.quiet && manifest.advisories.length > 0) {
      const tiers = artifact.reachability.findings.reduce<Record<string, number>>((acc, f) => {
        acc[f.tier] = (acc[f.tier] ?? 0) + 1;
        return acc;
      }, {});
      const parts = [
        tiers.reachable ? `${tiers.reachable} reachable` : null,
        tiers.potentially_reachable ? `${tiers.potentially_reachable} potentially reachable` : null,
        tiers.not_reached ? `${tiers.not_reached} not reached` : null,
        tiers.unknown ? `${tiers.unknown} unknown` : null,
      ].filter(Boolean);
      console.log(
        chalk.dim(
          `Reachability: ${manifest.advisories.length} advisor${manifest.advisories.length === 1 ? 'y' : 'ies'} checked against the code map — ${parts.join(', ')}`,
        ),
      );
    }
  } catch (e: unknown) {
    // Unknown ≠ safe: the server scores these findings at full weight. Surface
    // the reason only in strict-less informational form.
    if (!opts.quiet) {
      const msg = redactForDisplay(e instanceof Error ? e.message : String(e));
      console.log(chalk.dim(`Reachability check skipped: ${msg}`));
    }
  }
}

/** Auto-push scan artifact to Vibgrate API */
async function autoPush(
  artifact: ScanArtifact,
  rootDir: string,
  opts: ScanOptions,
): Promise<void> {
  const dsn = resolveDsn(opts.dsn);
  if (!dsn) {
    console.error(chalk.red('No DSN provided for push.'));
    console.error(chalk.dim('Run "vibgrate login", set VIBGRATE_DSN, or use the --dsn flag.'));
    console.error(chalk.dim(`No account yet? Claim this run: ${buildClaimUrl(installId())}`));
    if (opts.strict) process.exit(1);
    return;
  }

  const parsed = parseDsn(dsn);
  if (!parsed) {
    console.error(chalk.red('Invalid DSN format.'));
    if (opts.strict) process.exit(1);
    return;
  }

  // Compact and compress artifact for upload. `databaseSchemaCaps` lets
  // `scanners.databaseSchema` in vibgrate.config.ts raise/lower the default
  // upload caps (see DOCS.md § Database Schema).
  const config = await loadConfig(rootDir);
  const databaseSchemaCaps = config.scanners !== false ? config.scanners?.databaseSchema : undefined;
  const { body, contentEncoding } = await prepareCompressedUpload(artifact, { databaseSchemaCaps });
  const timestamp = String(Date.now());

  let host = parsed.host;
  if (opts.region) {
    try {
      host = resolveIngestHost(opts.region);
    } catch (e: unknown) {
      console.error(chalk.red(e instanceof Error ? e.message : String(e)));
      if (opts.strict) process.exit(1);
      return;
    }
  }

  const originalSize = JSON.stringify(artifact).length;
  const compressedSize = body.length;
  const ratio = ((1 - compressedSize / originalSize) * 100).toFixed(0);
  console.log(`Uploading scan results to ${parsed.scheme}://${host} (${(compressedSize / 1024).toFixed(0)} KB, ${ratio}% smaller)`);

  try {
    // Auto-retries against the workspace's pinned region on a 409 REGION_MISMATCH.
    const { response, host: uploadedHost } = await uploadScanArtifact({
      scheme: parsed.scheme,
      host,
      keyId: parsed.keyId,
      secret: parsed.secret,
      body,
      contentEncoding,
      timestamp,
      force: opts.force,
      // Set only by an automated caller running the scan on the workspace's
      // behalf (e.g. a Vibgrate-hosted remediation run) — never a customer flag.
      runId: process.env.VIBGRATE_SCAN_RUN_ID,
      runToken: process.env.VIBGRATE_SCAN_RUN_TOKEN,
    });
    host = uploadedHost;

    if (!response.ok) {
      const text = await response.text();
      throw new Error(formatUploadHttpFailure(response.status, text));
    }

    const result = await response.json() as {
      status: string;
      ingestId?: string;
      unchanged?: boolean;
      previousIngestId?: string;
      lastScannedAt?: string;
    };

    if (result.unchanged) {
      console.log(
        chalk.green('✔')
          + ` Repository unchanged since ${result.lastScannedAt ?? 'last scan'} — skipped upload (no credit used).`,
      );
      if (result.previousIngestId) {
        emitIngestIdLine(result.previousIngestId, { unchanged: true });
        const dashUrl = `https://${dashHostForIngestHost(host)}/${parsed.workspaceId}/scan/${result.previousIngestId}`;
        console.log(chalk.dim(`  Previous report: ${dashUrl}`));
      } else if (opts.strict) {
        console.error(chalk.red('Repository unchanged but no previous ingest id returned.'));
        process.exit(1);
      }
      return;
    }

    console.log(chalk.green('✔') + ` Scan queued for processing (${result.ingestId ?? 'ok'})`);
    if (result.ingestId) {
      emitIngestIdLine(result.ingestId);
      const dashUrl = `https://${dashHostForIngestHost(host)}/${parsed.workspaceId}/scan/${result.ingestId}`;
      // On Windows, stderr/stdout desync can leave residual content on lines.
      // Use ANSI escape: \x1B[0G = move to column 0, \x1B[2K = erase entire line
      const CLEAR_LINE = process.platform === 'win32' ? '\x1B[0G\x1B[2K' : '';
      console.log('');
      console.log(CLEAR_LINE + chalk.dim('  Processing continues in the background. Results available shortly.'));
      console.log('');
      console.log(CLEAR_LINE + chalk.cyan('────────────────────────────────────────────────────────────────────────────────'));
      console.log(CLEAR_LINE + chalk.bold('  📊 View Scan Report'));
      console.log(CLEAR_LINE + '  ' + chalk.underline.cyan(dashUrl));
      console.log(CLEAR_LINE + chalk.cyan('────────────────────────────────────────────────────────────────────────────────'));
      console.log('');
      console.log('');
    }
  } catch (e: unknown) {
    const msg = redactForDisplay(e instanceof Error ? e.message : String(e));
    console.error(chalk.red(`Upload failed: ${msg}`));
    if (opts.strict) process.exit(1);
  }
}

/**
 * Commander collector for the repeatable `--exclude` flag. Each occurrence
 * may itself hold several comma/semicolon-separated globs, so we expand and
 * accumulate them across every use of the flag.
 */
function collectExcludes(value: string, previous: string[]): string[] {
  return [...previous, ...parseExcludePatterns(value)];
}

/**
 * `--full` extra: report banned dependencies against a committed standards policy
 * (`.vibgrate/standards.json` etc.). Silent when no policy is present, and never
 * changes the exit code — gating stays with `vg drift --fail-on standards`.
 */
function reportStandards(rootDir: string): void {
  const loaded = loadStandards(rootDir);
  if (!loaded.policy) return;
  const violations = checkStandards(loaded.policy, inventory(rootDir).records);
  if (violations.length === 0) {
    console.log(chalk.green('✔') + ' Standards: no banned dependencies in use');
    return;
  }
  console.log(chalk.red(`\n⚠ Standards: ${violations.length} banned dependency(ies) in use`));
  for (const v of violations) {
    const fix = v.use ? chalk.dim(` → use ${v.use}`) : '';
    const why = v.reason ? chalk.dim(` (${v.reason})`) : '';
    console.log(`  ${chalk.red('banned')} ${v.ecosystem}:${v.name}${v.installed ? chalk.dim(` ${v.installed}`) : ''}${fix}${why}`);
  }
}

/**
 * What vgd is doing for this repo right now — printed after a scan (or a
 * skipped one) so re-running `vg` is never a blank "unchanged" line while
 * the semantic index is still warming.
 */
async function printRuntimeSnapshot(
  rootDir: string,
  opts: { daemon?: boolean },
  already?: { repositoryId?: string; socketPath?: string },
): Promise<void> {
  try {
    const { attachVgd } = await import('../../runtime/vgd/attach.js');
    const { vgdRequest } = await import('../../runtime/vgd/client.js');
    const { formatSemanticProgress } = await import('../../runtime/vgd/semantic-status.js');
    let repositoryId = already?.repositoryId;
    let socketPath = already?.socketPath;
    if (!repositoryId || !socketPath) {
      const attached = await attachVgd(rootDir, {
        disabled: opts.daemon === false,
        autoStart: false,
        publish: false,
      });
      if (attached.status !== 'attached' || !attached.repositoryId || !attached.socketPath) return;
      repositoryId = attached.repositoryId;
      socketPath = attached.socketPath;
    }
    const semantic = await vgdRequest({ op: 'embed-status', repositoryId }, { socketPath });
    if (!semantic.ok || !('semantic' in semantic)) return;
    const slot =
      semantic.semantic.slots.find((s) => s.repositoryId === repositoryId) ?? semantic.semantic.slots[0];
    if (!slot) {
      if (semantic.semantic.worker === 'unavailable' && semantic.semantic.reason) {
        console.error(chalk.dim(`  · semantic · ${semantic.semantic.reason}`));
      }
      return;
    }
    console.error(chalk.dim(`  · ${formatSemanticProgress(slot)}`));
  } catch {
    /* no daemon, or it went away — the scan itself already succeeded */
  }
}

function parseNonNegativeNumber(value: string | undefined, label: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${label} must be a non-negative number.`);
  }
  return parsed;
}

type ArchitectureFinding = { file: string; line?: number; symbol: string; severity: string; message: string; rule: string; policy: string };

/**
 * Boundary findings of the freshly built map, file-ordered, with the policy
 * pack the module evaluated them under (stamped on the sidecar; older
 * sidecars are `hexagonal-v1`). `null` when the architecture module
 * produced no sidecar for it.
 */
function architectureFindings(rootDir: string, hardOnly: boolean): { policy: string; rows: ArchitectureFinding[] } | null {
  const sidecar = readHaileSidecar(resolveGraphPath(rootDir));
  if (!sidecar) return null;
  const policy = typeof sidecar.policy === 'string' ? sidecar.policy : 'hexagonal-v1';
  const out: ArchitectureFinding[] = [];
  for (const s of sidecar.symbols) {
    if (!isUsableHaileSymbol(s)) continue;
    for (const f of s.findings ?? []) {
      if (!f || typeof f.rule !== 'string' || typeof f.message !== 'string') continue;
      if (hardOnly && f.severity !== 'hard') continue;
      out.push({ file: s.file_path, ...(typeof f.line === 'number' && f.line > 0 ? { line: f.line } : {}), symbol: s.qualified_name || s.name, severity: f.severity, message: f.message, rule: f.rule, policy });
    }
  }
  out.sort((a, b) => compareCodeUnits(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0) || compareCodeUnits(a.symbol, b.symbol));
  return { policy, rows: out };
}

export const scanCommand = new Command('scan')
  .description('Scan a project for upgrade drift')
  .argument('[path]', 'Path to scan', '.')
  .option('--out <file>', 'Output file path')
  .option('--format <format>', 'Output format (text|json|sarif|md)', 'text')
  .option('--junit <file>', 'Also write a deterministic JUnit XML report of findings and budget gates to this file')
  .option(
    '--fail-on <gates>',
    'Fail on warn or error. architecture-finding (hard boundary violations) or architecture-warning (violations and warnings) gate on the architecture module\'s boundary findings, judged under the policy pack in force: .vibgrate/architecture.toml (policy = "hexagonal-v1" | "layered-v1" | "vertical-v1", plus any [[overlay]] rules), VIBGRATE_ARCHITECTURE_POLICY, or vg build --policy; default hexagonal-v1. The pack is named in the output. See docs/architecture-policies.md. iac-finding[=<severity>] fails on infrastructure findings from the iac-cis-v1 pack at or above <severity> (critical|high|medium|low|info; default high) and needs --iac (or --full) plus the code map — it exits 2 when the Architecture module is missing rather than passing an unevaluated tree; security-finding[=<severity>] is the umbrella across every security pack that ran. Comma-separated: at most one of warn/error/architecture-* plus any security gates, e.g. --fail-on error,iac-finding=medium',
  )
  .option('--summary-out <file>', 'Also write a small JSON summary (DriftScore, risk level, components, change since --baseline, drift budget verdict) for CI steps to read')
  .option('--baseline <file>', 'Compare against a baseline and record matching findings')
  .option('--changed-only', 'Only scan changed files')
  .option(
    '-e, --exclude <glob>',
    'Exclude paths matching a glob pattern. Repeatable, and a single value may list several patterns separated by commas or semicolons (e.g. --exclude "legacy/**,vendor/**"). Merged with excludes from the config file. Empty and whitespace-only values are skipped.',
    collectExcludes,
    [],
  )
  .option('--concurrency <n>', 'Max concurrent registry lookups', '8')
  .option('--push', 'Auto-push results to Vibgrate API after scan')
  .option('--dsn <dsn>', 'DSN token for push (or use VIBGRATE_DSN env)')
  .option('--region <region>', 'Override data residency region for push (us, eu)')
  .option('--strict', 'Fail on push errors')
  .option('--ui-purpose', 'Enable optional UI purpose evidence extraction (slower)')
  .option('--no-local-artifacts', 'Do not write .vibgrate JSON artifacts to disk')
  .option('--max-privacy', 'Enable strongest privacy mode (minimal scanners, no local artifacts)')
  .option('--offline', 'Run without network calls; do not upload results')
  .option('--full', 'Comprehensive scan: turns on known-vulnerability detection (= --vulns), infrastructure misconfiguration rules (= --iac) and, when a standards policy exists, a banned-dependency report — on top of drift scoring and the code map')
  .option('--vulns', 'Also scan installed dependencies for known vulnerabilities (OSV online, or advisories from --package-manifest when offline)')
  .option('--iac', "Evaluate infrastructure misconfiguration rules (Terraform, Kubernetes, Helm, Dockerfiles) with the Architecture module's iac-cis-v1 pack; needs the code map")
  .option('--package-manifest <file>', 'Use local package-version manifest JSON/ZIP (for offline mode)')
  .option('--project-scan-timeout <seconds>', 'Per-project scan timeout in seconds (default: 180)')
  .option('--drift-budget <score>', 'Fail if DriftScore is above budget (0-100); overrides driftBudget in the project config')
  .option('--drift-worsening <percent>', 'Fail if drift worsens by more than % since baseline; overrides driftBudget in the project config')
  .option(
    '--fail-on-epss <threshold>',
    'Exit 2 if any advisory EPSS score is at or above this probability (0-1). A missing score is not compared and is not treated as 0. Overrides failOnEpss in the project config. Reads advisories from --vulns or --full',
  )
  .option('--repository-name <name>', 'Override the repository name recorded for this scan (defaults to the directory or package.json name)')
  .option('--force', 'Always create a fresh scan ingest, even if the repository is unchanged since the last scan (skips the unchanged/reuse optimization). Used by scheduled and dashboard-triggered scans.')
  .option('--no-graph', 'Skip building the local code map (the AI/docs index) that scan produces after scoring drift')
  .option('--no-daemon', 'Never auto-start or use the local runtime (vgd) — run everything in this process')
  .option('--quiet', 'Suppress promotional output (the free-plan tracking panel and the AI Context install prompt); scan results are unaffected')
  .action(async (targetPath: string, opts: {
    out?: string;
    format: string;
    junit?: string;
    failOn?: string;
    baseline?: string;
    changedOnly?: boolean;
    exclude: string[];
    concurrency: string;
    push?: boolean;
    dsn?: string;
    region?: string;
    strict?: boolean;
    uiPurpose?: boolean;
    // Commander maps the `--no-local-artifacts` negation flag to
    // `localArtifacts` (default `true`, `false` when the flag is passed) — NOT
    // to `noLocalArtifacts`. Reading the wrong name silently ignored the flag.
    localArtifacts?: boolean;
    maxPrivacy?: boolean;
    offline?: boolean;
    full?: boolean;
    vulns?: boolean;
    iac?: boolean;
    packageManifest?: string;
    projectScanTimeout?: string;
    driftBudget?: string;
    driftWorsening?: string;
    failOnEpss?: string;
    summaryOut?: string;
    repositoryName?: string;
    force?: boolean;
    graph?: boolean;
    /** `--no-daemon` arrives from commander as `daemon === false`. */
    daemon?: boolean;
    quiet?: boolean;
  }) => {
    const rootDir = path.resolve(targetPath);
    if (!(await pathExists(rootDir))) {
      console.error(chalk.red(`Path does not exist: ${rootDir}`));
      process.exit(1);
    }

    // Before preflight, fingerprinting, or the file walk. The walk budget is
    // enforced inside the walkers; this catches filesystem root and OS images.
    try {
      assertSafeWalkRoot(rootDir);
    } catch (err) {
      if (err instanceof UnsafeRootError) throw new CliError(err.message, ExitCode.ERROR);
      throw err;
    }

    // Before project scanners and the code-map parse workers. A truncated
    // lockfile must not become a partial dependency graph or a successful exit.
    try {
      assertLockfilesValid(rootDir);
    } catch (err) {
      if (err instanceof LockfileSyntaxError) throw new CliError(err.message, ExitCode.ERROR);
      throw err;
    }

    // Fail closed before any scan work. A missing, unreadable, or unusable
    // --package-manifest must stop the command with a stable, actionable
    // error — not a stack trace, and not a scan that proceeds without it.
    if (opts.packageManifest) {
      try {
        await loadPackageVersionManifest(opts.packageManifest);
      } catch (err) {
        const message = err instanceof PackageManifestError
          ? err.message
          : `Package manifest is not readable: ${path.resolve(opts.packageManifest)}. Check permissions and pass a readable JSON or ZIP package-version manifest to --package-manifest.`;
        throw new CliError(message, ExitCode.ERROR);
      }
    }

    // `--fail-on` is parsed up front so a typo is a usage error before a long
    // scan, not after it. One legacy value keeps its meaning exactly; the
    // security gates are evaluated after the scan against `extended.security`.
    const failOn = parseFailOn(opts.failOn);
    if (failOn.invalid) throw usageError(failOn.invalid);
    // A value outside 0 to 1 stops the command before the scan (exit 1).
    // 0 and 1 are real thresholds. A blank value is not a threshold.
    const epssFlag = parseEpssThreshold(opts.failOnEpss);
    if (opts.format === 'junit') {
      throw usageError('JUnit XML is written with --junit <file>, alongside --format text, json, sarif, or md.');
    }
    const junitFile = opts.junit?.trim();
    if (opts.junit !== undefined && !junitFile) throw usageError('--junit needs a file path.');
    if (junitFile && opts.out && path.resolve(junitFile) === path.resolve(opts.out)) {
      throw usageError('--junit and --out must be different files.');
    }
    // `--full` is the comprehensive umbrella: it also turns on the infrastructure pack.
    const wantIac = Boolean(opts.iac || opts.full);

    const hasDsn = !!resolveDsn(opts.dsn);
    // A stored login or VIBGRATE_DSN is not permission to upload. Upload only
    // when this command was asked to: `--push`, or `push: true` in the project
    // config. `--offline` still refuses the network.
    const projectConfigForPush = await loadConfig(rootDir);
    const configPush = projectConfigForPush.push === true;
    let willPush = !opts.offline && (opts.push === true || configPush);

    // `--no-local-artifacts` arrives from commander as `localArtifacts === false`
    // (the negation flag's camelCase key), so normalise it once here. Reading
    // `opts.noLocalArtifacts` (which never exists) had silently ignored the flag:
    // every .vibgrate artifact — including the memory-heavy code map — was still
    // written, which OOM-killed migration baseline scans mid-map.
    const noLocalArtifacts = opts.localArtifacts === false;

    // Capture first-run before the scan writes .vibgrate/scan_result.json.
    const isFirstRun = !(await pathExists(path.join(rootDir, '.vibgrate', 'scan_result.json')));

    // Region the workspace is pinned to, learned from preflight. Used to route
    // the upload to the correct ingest host up front (the push path also
    // self-heals on a 409 REGION_MISMATCH if preflight didn't run).
    let pinnedRegion: string | undefined;
    // Workspace billing tier + upgrade link, learned from preflight. They select
    // the free-plan upsell panel's audience: a free-tier workspace shows the
    // panel with an upgrade CTA; any paid tier suppresses it. Left undefined when
    // preflight does not run (offline / no push), which keeps the panel hidden
    // for authenticated users rather than risk mislabelling a paid plan.
    let planTier: string | undefined;
    let upgradeUrl: string | undefined;
    // Set when preflight says the workspace's plan cannot accept this upload
    // (repository cap, scan credits, VM meter). A plan limit only blocks the
    // *push* — the local scan always runs; the reason is warned up front and
    // repeated after the results. Under --strict a blocked push is still fatal.
    let pushBlockedReason: string | undefined;

    const blockPush = (reason: string, detailLines: string[]): void => {
      if (opts.strict) {
        console.error(chalk.red(reason));
        for (const line of detailLines) console.error(chalk.dim(line));
        process.exit(1);
      }
      console.error(chalk.yellow(`⚠ ${reason}`));
      for (const line of detailLines) console.error(chalk.dim(`  ${line}`));
      console.error(chalk.dim('  Scanning locally — results will not be uploaded to Vibgrate Cloud.'));
      pushBlockedReason = reason;
      willPush = false;
    };

    if (willPush && hasDsn) {
      const dsn = resolveDsn(opts.dsn)!;
      const parsed = parseDsn(dsn);
      if (parsed) {
        const ingestHost = opts.region ? resolveIngestHost(opts.region) : parsed.host;
        const vcs = await detectVcs(rootDir);
        const fingerprint = await computeRepoFingerprint(rootDir, vcs);
        const repositoryName = opts.repositoryName?.trim() || await resolveRepositoryName(rootDir);
        try {
          const preflight = await fetchScanPreflight(parsed, ingestHost, {
            repositoryName,
            vcsSha: fingerprint.vcsSha,
            // Canonical repo identity (credential-redacted by detectVcs) — the
            // server matches on this first, so re-scanning an already-mapped
            // repository under a different display name (e.g. a fresh clone in
            // a temp dir) is not miscounted as a NEW repo against the plan cap.
            remoteUrl: vcs.remoteUrl,
          });
          pinnedRegion = preflight.region;
          planTier = preflight.plan?.tier;
          // Prefer the server's canonical upgrade link; otherwise point at the
          // workspace dashboard on the (possibly region-pinned) ingest host.
          upgradeUrl =
            preflight.upgradeUrl ??
            `https://${dashHostForIngestHost(preflight.ingestHost ?? ingestHost)}/${parsed.workspaceId}`;
          // A plan limit (VM meter, repository cap, scan credits) blocks only
          // the upload — the local scan always runs. blockPush warns with the
          // reason, disables the push, and exits only under --strict.
          if (preflight.vm && !preflight.vm.allowed) {
            blockPush(preflight.error ?? 'VM meter usage exhausted', [
              `VM minutes: ${preflight.vm.used}/${preflight.vm.limit} (${preflight.plan.label} plan) — enable overages or upgrade your plan.`,
            ]);
          } else if (preflight.repositories && !preflight.repositories.allowed) {
            // A NEW repository that would breach the plan's repository cap.
            // Re-scanning an already-mapped repository is never blocked here.
            const max =
              preflight.repositories.max < 0 ? 'unlimited' : String(preflight.repositories.max);
            const detail = [
              `Repositories: ${preflight.repositories.total}/${max} (${preflight.plan.label} plan) — archive a repository or upgrade your plan.`,
            ];
            if (preflight.upgradeUrl) {
              detail.push(`Upgrade: ${preflight.upgradeUrl}`);
            }
            blockPush(
              preflight.error ??
                `Repository limit reached for the ${preflight.plan.label} plan — cannot upload a new repository.`,
              detail,
            );
          } else if (preflight.status === 'error' || !preflight.scans.allowed) {
            blockPush(preflight.error ?? 'Scan ingestion not allowed for this workspace.', [
              `Credits: ${preflight.scans.used}/${preflight.scans.limit} (${preflight.plan.label} plan)`,
            ]);
          } else {
            console.log(
              chalk.dim(
                `Plan: ${preflight.plan.label} — scan credits ${preflight.scans.used}/${preflight.scans.limit} this month`,
              ),
            );
            // `--force` opts out of the unchanged short-circuit so scheduled and
            // dashboard-triggered scans always produce a fresh report.
            if (preflight.repository?.unchanged && !opts.force) {
              console.log(
                chalk.green('✔')
                  + ` Repository unchanged at ${preflight.repository.lastVcsSha?.slice(0, 7) ?? 'same revision'} — skipping scan.`,
              );
              if (preflight.repository.lastIngestId) {
                emitIngestIdLine(preflight.repository.lastIngestId, { unchanged: true });
                const dashUrl = `https://${dashHostForIngestHost(ingestHost)}/${parsed.workspaceId}/scan/${preflight.repository.lastIngestId}`;
                console.log(chalk.dim(`  Latest report: ${dashUrl}`));
              } else if (opts.strict) {
                console.error(chalk.red('Repository unchanged but no previous ingest id available.'));
                process.exit(1);
              }
              // A skipped scan still has a daemon and a semantic index — say
              // what they are doing. Re-running `vg` after clearing the
              // terminal used to print only "unchanged" and look idle.
              await printRuntimeSnapshot(rootDir, opts);
              return;
            }
          }
        } catch (e: unknown) {
          const msg = redactForDisplay(e instanceof Error ? e.message : String(e));
          console.error(chalk.yellow(`Preflight check failed: ${msg}`));
          if (opts.strict) process.exit(1);
        }
      }
    }

    const scanOpts: ScanOptions = {
      vibgrateVersion: VERSION,
      out: opts.out,
      format: (opts.format as 'text' | 'json' | 'sarif' | 'md') || 'text',
      failOn: opts.failOn,
      baseline: opts.baseline,
      changedOnly: opts.changedOnly,
      exclude: opts.exclude,
      concurrency: parseInt(opts.concurrency, 10) || 8,
      push: opts.push,
      dsn: opts.dsn,
      // An explicit --region wins; otherwise route to the workspace's pinned
      // region as reported by preflight.
      region: opts.region ?? pinnedRegion,
      strict: opts.strict,
      uiPurpose: opts.uiPurpose,
      noLocalArtifacts,
      maxPrivacy: opts.maxPrivacy,
      offline: opts.offline,
      // `--full` is the comprehensive umbrella: it turns on vulnerability scanning.
      vulns: opts.vulns || opts.full,
      packageManifest: opts.packageManifest,
      driftBudget: parseNonNegativeNumber(opts.driftBudget, '--drift-budget'),
      driftWorseningPercent: parseNonNegativeNumber(opts.driftWorsening, '--drift-worsening'),
      projectScanTimeout: opts.projectScanTimeout ? parseInt(opts.projectScanTimeout, 10) || undefined : undefined,
      repositoryName: opts.repositoryName?.trim() || undefined,
      force: opts.force,
      quiet: opts.quiet,
      // Auth + plan signals for the free-plan upsell panel. `hasDsn` resolves the
      // full credential precedence — `--dsn`, `VIBGRATE_DSN`, and the stored login
      // credential (`~/.vibgrate/credentials.json`) — which the scanner's own
      // dsn/env-only check cannot see. `planTier`/`upgradeUrl` come from preflight.
      // Together they pick the panel audience: signed out → login CTA; signed in
      // on free → upgrade CTA; signed in on a paid plan → no panel. Without the
      // auth signal, a logged-in user running a bare scan was mislabelled
      // "Vibgrate Free" and shown the login panel even as the run pushed.
      authenticated: hasDsn,
      planTier,
      upgradeUrl,
      // Prefix for the upsell panel's `login → push` hint — `vg` when installed,
      // `npx @vibgrate/cli` when the user ran via npx (where bare `vg` fails).
      invocation: resolveCliInvocation(),
    };

    // `scan` also builds the local code map (the AI/docs index) so one command
    // yields both the DriftScore and a ready graph for `vg ask`/`guide`/`lib`
    // and MCP. We run it as the scan's final `postScan` step so it shares the
    // *single* progress bar (no second bar/logo). Fail-soft — a map problem
    // never fails the scan. Skipped under --no-graph, --max-privacy, and
    // --no-local-artifacts (the map is a local .vibgrate artifact; see
    // shouldBuildCodeMap). An uncatchable OOM in the map build otherwise takes
    // the whole scan — and its --push — down with it.
    const wantGraph = shouldBuildCodeMap({ graph: opts.graph, maxPrivacy: opts.maxPrivacy, noLocalArtifacts });
    // Retained by the postScan hook so the reachability query below can run
    // against the freshly built map without a second (memory-heavy) build.
    let builtGraph: VgGraph | null = null;
    // Outcome of the infrastructure pack run (`--iac`). `null` means it never
    // ran: no code map, or the map build failed before it. Only an `ok` run
    // puts `extended.security` on the artifact — the section is never
    // fabricated, so the gate below can tell "evaluated, clean" from "not run".
    // (Typed via a cast rather than `: T | null = null` so TypeScript does not
    // narrow it to `null` for good — it is assigned inside the hook below.)
    let iacRun = null as SecurityRunResult | null;
    if (wantGraph) {
      scanOpts.postScan = async (report, ctx) => {
        try {
          const result = await buildGraph({
            root: rootDir,
            exclude: opts.exclude,
            onParseProgress: (done, total) => report(done, total, 'parsing'),
          });
          // Same coded warning `vg build` prints. Stderr only, so scan JSON
          // on stdout stays the artifact. One line per file, already sorted.
          for (const line of parseFailureWarningLines(result.codedWarnings)) {
            console.error(chalk.yellow(line));
          }
          builtGraph = result.graph;
          const written = writeArtifacts(result.graph, { root: rootDir });
          if (written.architecturePolicyError) console.error(chalk.red(`\narchitecture policy: ${written.architecturePolicyError}`));
          // Freshness snapshot → lets `vg serve`/`vg ask` auto-refresh this map
          // when the working tree drifts (see engine/freshness.ts).
          writeSnapshot(rootDir, result.graph.provenance.corpusHash, result.fileStats, {
            exclude: opts.exclude,
          });
          // Refine before format/write — architecture is already on these objects.
          // --no-graph / map failed / --max-privacy never reach here.
          // AST roles first so @Entity / @Controller confirm (or override a
          // filename suffix) before boundary violations are collected.
          refineArchitectureWithAstRoles(
            { projects: ctx.projects, solutions: ctx.solutions, extended: ctx.extended },
            result.fileRoles,
          );
          refineArchitectureWithGraph(
            { projects: ctx.projects, solutions: ctx.solutions, extended: ctx.extended },
            architectureGraphView(result.graph),
          );
          // Infrastructure packs run here, after the map, so facts bind to the
          // node ids the graph just assigned — and before runCoreScan assembles
          // the artifact, so the section is on it for every formatter and the
          // upload. `ctx.extended` is the very object the artifact carries.
          const { counts } = result.graph.meta;
          let detail = `${counts.nodes.toLocaleString()} nodes · ${counts.edges.toLocaleString()} edges`;
          if (wantIac) {
            try {
              // Provision the module on first use the way `vg build` does —
              // bounded, consent-respecting, never under --offline (plan §2.8).
              iacRun = await runSecurityPacks({
                root: rootDir,
                exclude: opts.exclude,
                packs: IAC_PACKS,
                provision: { offline: Boolean(opts.offline) },
              });
            } catch {
              iacRun = { status: 'abstained' };
            }
            if (iacRun.status === 'ok') {
              ctx.extended.security = iacRun.section;
              const n = iacRun.section.findings.length;
              detail += ` · ${n} infrastructure finding${n === 1 ? '' : 's'}`;
            }
          }
          return detail;
        } catch (err) {
          // Fail-soft at the step, but say why the map stopped. The pool has
          // already torn its workers down; this is the message the user sees.
          const message = err instanceof Error ? err.message : String(err);
          console.error(chalk.red(`error: ${message}`));
          throw err;
        }
      };
    }

    // Open base scan. The optional advanced-analysis hook is a no-op in this
    // open build, so the scan runs entirely on the open base engine.
    const advanced = await loadAdvancedScanHook();
    const artifact = await withCoalescedWarningStderr(() => runCoreScan(rootDir, scanOpts, advanced));

    // The scan just built a code map (its `postScan` step). Start the local
    // runtime if it is not up and hand it that map, so the very first `vg` in a
    // repo leaves behind a warm graph slot and a warming semantic index rather
    // than a daemon that has never heard of this repository. Best-effort and
    // silent: `attachVgd` never throws, and no daemon is a supported setup.
    if (wantGraph && builtGraph) {
      const { attachVgd } = await import('../../runtime/vgd/attach.js');
      const { ActivityLog } = await import('../../runtime/vgd/activity.js');
      const activity = new ActivityLog();
      const attached = await activity.time(
        'attach',
        () => attachVgd(rootDir, { disabled: opts.daemon === false }),
        (a) => {
          if (a.status !== 'attached') return { outcome: 'skip' as const, detail: `${a.reason} — the map stays on disk only` };
          const started = a.started ? 'started vgd' : 'attached to vgd';
          if (a.published?.status === 'published') {
            return {
              outcome: 'ok' as const,
              detail: `${started} · map loaded in the local daemon (${a.published.gitRef}, ${a.published.nodeCount} nodes)`,
            };
          }
          return { outcome: 'ok' as const, detail: started };
        },
      );
      if (!opts.quiet && opts.format !== 'json') {
        for (const line of activity.render()) console.error(line);
        if (attached.status === 'attached') {
          await printRuntimeSnapshot(rootDir, opts, {
            repositoryId: attached.repositoryId,
            socketPath: attached.socketPath,
          });
        }
      }
    }

    // Machine-readable drift score for the remediation agent's before/after gate
    // (no-op unless VIBGRATE_EMIT_MARKERS=1). Emitted from the freshly computed
    // local artifact, so it is available even without --push.
    emitDriftScoreLine(artifact.drift.score);

    // `--full` also surfaces the offline standards/policy check (otherwise only
    // reachable via `vg drift --fail-on standards`). Report-only here — it never
    // changes the exit code; use `vg drift --fail-on standards` to gate CI.
    if (opts.full) {
      reportStandards(rootDir);
    }

    // JUnit is a companion file. Record every requested gate before the first
    // exit so the XML still summarizes later gates (a budget breach after an
    // error finding, for example). The file is written on stderr-confirmed
    // success and on gate failure, before process.exit, so CI can publish it
    // from a failed step. Stdout stays the selected --format.
    const junitSuites: JUnitSuite[] = [];
    const gateCases: JUnitTestCase[] = [];
    let junitWritten = false;
    const measuredDrift = artifact.drift.score;

    // The flag replaces failOnEpss. A missing advisory score is judged inside
    // evaluateEpssGate and is never read as 0.
    const epssRequest = epssFlag !== undefined
      ? { threshold: epssFlag, from: 'flag' as const }
      : await (async () => {
          const projectConfig = await loadConfig(rootDir);
          return typeof projectConfig.failOnEpss === 'number'
            ? { threshold: projectConfig.failOnEpss, from: 'config' as const }
            : null;
        })();
    const epssResult = epssRequest
      ? evaluateEpssGate({
          ...advisoriesForEpssGate(artifact.extended?.vulnerabilities),
          threshold: epssRequest.threshold,
          from: epssRequest.from,
        })
      : null;

    // Evaluate the pure budget first, then write the summary, then run gates.
    // A CI step can read the verdict from a run that failed its budget.
    // An unmeasured score is left null and is not compared as 0.
    // Confirmation goes to stderr; stdout stays the selected --format.
    if (opts.summaryOut) {
      let configRaw: unknown;
      if (scanOpts.driftBudget === undefined && scanOpts.driftWorseningPercent === undefined) {
        try {
          configRaw = (await loadConfig(rootDir)).driftBudget;
        } catch {
          // The budget gate below reports a config that cannot be read.
          // The summary still records the score, with no verdict.
          configRaw = undefined;
        }
      }
      try {
        await writeScanSummary(opts.summaryOut, artifact, {
          flagBudget: scanOpts.driftBudget,
          flagWorseningPercent: scanOpts.driftWorseningPercent,
          configRaw,
          baseline: scanOpts.baseline,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new CliError(`Could not write the scan summary to ${opts.summaryOut}: ${message}`, ExitCode.ERROR);
      }
      if (!opts.quiet) console.error(chalk.green('✔') + ` Scan summary written to ${opts.summaryOut}`);
    }

    async function writeJUnitFile(): Promise<void> {
      if (!junitFile || junitWritten) return;
      junitWritten = true;
      if (gateCases.length > 0) junitSuites.push({ name: 'gates', cases: gateCases });
      try {
        await writeScanJUnit(junitFile, {
          findings: artifact.findings,
          driftGate: failOn.legacy === 'warn' || failOn.legacy === 'error' ? failOn.legacy : undefined,
          extraSuites: junitSuites,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new CliError(`Could not write JUnit report to ${junitFile}: ${message}`, ExitCode.ERROR);
      }
      console.error(chalk.green('✔') + ` JUnit XML written to ${junitFile}`);
    }

    async function failGate(): Promise<never> {
      await writeJUnitFile();
      process.exit(ExitCode.GATE_FAILED);
    }

    async function recordJUnitGates(): Promise<void> {
      if (failOn.legacy === 'architecture-finding' || failOn.legacy === 'architecture-warning') {
        const hardOnly = failOn.legacy === 'architecture-finding';
        if (!wantGraph) {
          junitSuites.push(architectureGateSuite({ status: 'blocked', message: ARCHITECTURE_NEEDS_GRAPH }));
        } else {
          const found = architectureFindings(rootDir, hardOnly);
          if (found === null) {
            junitSuites.push(architectureGateSuite({ status: 'blocked', message: ARCHITECTURE_NOT_CLASSIFIED }));
          } else if (found.rows.length > 0) {
            junitSuites.push(architectureGateSuite({ status: 'failed', rows: found.rows }));
          } else {
            junitSuites.push(architectureGateSuite({ status: 'clean' }));
          }
        }
      }

      if (failOn.security.length > 0) {
        const gateName = `--fail-on ${failOn.security.map((r) => (r.cls === 'iac' ? 'iac-finding' : 'security-finding')).join(',')}`;
        if (wantIac && !wantGraph) {
          junitSuites.push(securityGateSuite({ status: 'blocked', message: IAC_NEEDS_GRAPH }));
        } else {
          const section = artifact.extended?.security;
          if (!section) {
            junitSuites.push(securityGateSuite({ status: 'blocked', message: securityNotEvaluatedMessage(gateName) }));
          } else {
            const outcome = evaluateSecurityGate(section, failOn.security);
            if (outcome.unavailable.length > 0) {
              junitSuites.push(securityGateSuite({ status: 'blocked', message: securityUnavailableMessage(gateName, outcome.unavailable) }));
            } else {
              junitSuites.push(securityGateSuite({
                status: 'evaluated',
                findings: section.findings,
                failingIds: outcome.matched.map((f) => f.id),
              }));
            }
          }
        }
      }

      if (epssResult) gateCases.push(epssGateCase(epssResult));
      if (scanOpts.driftBudget !== undefined) {
        gateCases.push(driftBudgetFlagCase(measuredDrift, scanOpts.driftBudget));
      }
      if (scanOpts.driftWorseningPercent !== undefined) {
        gateCases.push(driftWorseningFlagCase(
          measuredDrift,
          artifact.delta,
          scanOpts.driftWorseningPercent,
          scanOpts.baseline,
        ));
      }
      if (scanOpts.driftBudget === undefined && scanOpts.driftWorseningPercent === undefined) {
        // A config read failure must not run ahead of the finding gates below.
        // The budget block still loads the config and reports that failure.
        try {
          const projectConfig = await loadConfig(rootDir);
          if (measuredDrift === null) {
            if (projectConfig.driftBudget !== undefined && projectConfig.driftBudget !== null) {
              gateCases.push(configDriftBudgetAbsentCase());
            }
          } else {
            gateCases.push(...configDriftBudgetCases(evaluateConfigDriftBudget({
              raw: projectConfig.driftBudget,
              configFile: findConfigFile(rootDir),
              headScore: measuredDrift,
              baseScore: artifact.delta === undefined ? null : measuredDrift - artifact.delta,
            })));
          }
        } catch {
          // Leave the budget cases out. The gate block below surfaces the error.
        }
      }
    }

    if (junitFile) await recordJUnitGates();

    // `--iac` status line: the packs either ran (the section is on the
    // artifact and already printed) or they did not, and then the reason is
    // said out loud — an unevaluated tree must never read as a clean one.
    if (wantIac) {
      const securityGateRequested = failOn.security.length > 0;
      if (!wantGraph) {
        if (securityGateRequested || !opts.quiet) {
          console.error(chalk.red(`\n${IAC_NEEDS_GRAPH}`));
        }
        if (securityGateRequested) return failGate();
      } else if (!opts.quiet) {
        const notEvaluated = 'no infrastructure findings were evaluated.';
        if (iacRun === null) {
          console.error(chalk.yellow(`iac-cis-v1: the code map build failed before infrastructure rules ran; ${notEvaluated}`));
        } else if (iacRun.status === 'ok' && (iacRun.provision?.action === 'installed' || iacRun.provision?.action === 'updated')) {
          // Say when a scan provisioned the module, so a first run that took
          // longer than usual has a visible reason.
          const v = iacRun.provision.version ? ` ${iacRun.provision.version}` : '';
          console.error(chalk.dim(`iac-cis-v1: Architecture module${v} ${iacRun.provision.action} for infrastructure rules.`));
        } else if (iacRun.status === 'module-missing') {
          const why = iacRun.provision;
          const hint = 'run `vg module install arch` (or set VIBGRATE_ARCH_PATH)';
          let reason: string;
          switch (why?.action) {
            case 'skipped-offline':
              reason = `is not installed and --offline skipped provisioning — install it from a bundle: ${hint}`;
              break;
            case 'disabled':
              reason = 'is not installed and VIBGRATE_NO_KERNEL disables it';
              break;
            case 'declined':
              reason = 'is not installed and its install was declined — opt in with `vg module install arch`';
              break;
            case 'unavailable':
              reason = `is not installed and could not be provisioned${why.detail ? ` (${why.detail})` : ''} — ${hint}`;
              break;
            default:
              reason = `is not installed — ${hint}`;
          }
          console.error(chalk.yellow(`iac-cis-v1: the Architecture module ${reason}; ${notEvaluated}`));
        } else if (iacRun.status === 'module-outdated') {
          const why = iacRun.provision;
          const installed = iacRun.version ? ` (${iacRun.version})` : '';
          let reason: string;
          switch (why?.action) {
            case 'no-newer-version':
              reason = `predates infrastructure packs and the published module${why.latest ? ` (${why.latest})` : ''} does not carry them yet`;
              break;
            case 'skipped-offline':
              reason = 'predates infrastructure packs and --offline skipped the update — run `vg update` (or set VIBGRATE_ARCH_PATH)';
              break;
            case 'unavailable':
              reason = `predates infrastructure packs and could not be updated${why.detail ? ` (${why.detail})` : ''} — run \`vg update\``;
              break;
            default:
              reason = 'predates infrastructure packs — run `vg update`';
          }
          console.error(chalk.yellow(`iac-cis-v1: the installed Architecture module${installed} ${reason}; ${notEvaluated}`));
        } else if (iacRun.status === 'abstained') {
          console.error(chalk.yellow('iac-cis-v1: the installed Architecture module did not evaluate this tree — run `vg module install arch` to update it; no infrastructure findings were evaluated.'));
        } else if (iacRun.section.packs['iac-cis-v1'] === 'unavailable') {
          console.error(chalk.yellow('iac-cis-v1: the installed Architecture module does not carry this pack — run `vg module install arch` to update it; no infrastructure findings were evaluated.'));
        }
      }
    }

    // Architecture gate: boundary findings from the module's policy pack,
    // read off the sidecar this scan's code map just produced. The map is
    // the evidence, so the gate needs it (no --no-graph / --max-privacy).
    if (failOn.legacy === 'architecture-finding' || failOn.legacy === 'architecture-warning') {
      if (!wantGraph) {
        console.error(chalk.red(`\n${ARCHITECTURE_NEEDS_GRAPH}`));
        return failGate();
      }
      const hardOnly = failOn.legacy === 'architecture-finding';
      const gate = architectureFindings(rootDir, hardOnly);
      if (gate === null) {
        console.error(chalk.red(`\n${ARCHITECTURE_NOT_CLASSIFIED}`));
        return failGate();
      }
      const { policy, rows } = gate;
      if (rows.length) {
        console.error(chalk.red(`\nFailing: ${rows.length} architecture ${hardOnly ? 'boundary violation' : 'boundary finding'}${rows.length === 1 ? '' : 's'} (${policy}).`));
        for (const r of rows.slice(0, 50)) console.error(chalk.dim(`  ${r.file}${r.line ? `:${r.line}` : ''}  ${r.symbol}  ${r.severity === 'hard' ? 'violation' : 'warning'}: ${r.message} (${r.rule})`));
        if (rows.length > 50) console.error(chalk.dim(`  … ${rows.length - 50} more`));
        return failGate();
      }
      // A passing gate still names the pack: a layered app judged as a
      // hexagon (or the reverse) is the mistake this line exists to catch.
      if (!opts.quiet) console.error(chalk.dim(`\narchitecture gate: no ${hardOnly ? 'boundary violations' : 'boundary findings'} under ${policy}.`));
    }

    // Check fail-on thresholds
    if (failOn.legacy === 'error' || failOn.legacy === 'warn') {
      const hasErrors = artifact.findings.some((f: { level: string }) => f.level === 'error');
      const hasWarnings = artifact.findings.some((f: { level: string }) => f.level === 'warning');

      if (failOn.legacy === 'error' && hasErrors) {
        console.error(chalk.red(`\nFailing: ${artifact.findings.filter((f: { level: string }) => f.level === 'error').length} error finding(s) detected.`));
        return failGate();
      }
      if (failOn.legacy === 'warn' && (hasErrors || hasWarnings)) {
        console.error(chalk.red(`\nFailing: findings detected at warn level or above.`));
        return failGate();
      }
    }

    // Security-pack gate (plan §2.7): judged on `extended.security`, which is
    // only ever present when the module evaluated the tree. Absent → exit 2
    // with the reason, never a pass; a pack the module does not carry → the
    // same. Thresholds compare the pack's own severity.
    if (failOn.security.length > 0) {
      const gateName = `--fail-on ${failOn.security.map((r) => (r.cls === 'iac' ? 'iac-finding' : 'security-finding')).join(',')}`;
      const section = artifact.extended?.security;
      if (!section) {
        console.error(chalk.red(`\n${securityNotEvaluatedMessage(gateName)}`));
        return failGate();
      }
      const threshold = lowestThreshold(failOn.security);
      const outcome = evaluateSecurityGate(section, failOn.security);
      if (outcome.unavailable.length > 0) {
        console.error(chalk.red(`\n${securityUnavailableMessage(gateName, outcome.unavailable)}`));
        return failGate();
      }
      const packNames = Object.keys(section.packs).sort().join(', ');
      if (outcome.failed) {
        const n = outcome.matched.length;
        console.error(chalk.red(`\nFailing: ${n} infrastructure finding${n === 1 ? '' : 's'} at or above ${threshold} (${packNames}).`));
        for (const f of outcome.matched.slice(0, 50)) console.error(chalk.dim(`  ${securityFindingRow(f)}`));
        if (n > 50) console.error(chalk.dim(`  … ${n - 50} more`));
        return failGate();
      }
      if (!opts.quiet) console.error(chalk.dim(`\niac gate: no findings at or above ${threshold} (${securityPacksLabel(section)}).`));
    }

    // EPSS gate: after finding-level --fail-on, before the DriftScore flags.
    // The first failure exits 2. JUnit already recorded this case and the
    // later budget cases.
    if (epssResult && epssRequest) {
      if (epssResult.message) {
        console.error(epssResult.exitCode === 2 ? chalk.red(`\n${epssResult.message}`) : chalk.yellow(`\n${epssResult.message}`));
        if (epssResult.exitCode === 2) {
          for (const row of epssResult.breached.slice(0, 50)) console.error(chalk.dim(`  ${epssAdvisoryRow(row)}`));
          if (epssResult.breached.length > 50) console.error(chalk.dim(`  … ${epssResult.breached.length - 50} more`));
          return failGate();
        }
      } else if (!opts.quiet) {
        console.error(chalk.dim(`\nepss gate: no advisory at or above ${epssRequest.threshold}.`));
      }
    }

    if (scanOpts.driftBudget !== undefined) {
      const budget = compareDriftBudget(measuredDrift, scanOpts.driftBudget);
      if (budget.message) {
        console.error(budget.exitCode === 2 ? chalk.red(`\n${budget.message}`) : chalk.yellow(`\n${budget.message}`));
      }
      if (budget.exitCode === 2) return failGate();
    }

    if (scanOpts.driftWorseningPercent !== undefined) {
      if (measuredDrift === null) {
        console.error(chalk.yellow('\nDriftScore is absent; --drift-worsening was not compared.'));
      } else if (artifact.delta === undefined) {
        if (scanOpts.baseline) {
          console.error(chalk.red(`\n${DRIFT_WORSENING_BASELINE_UNUSABLE}`));
          return failGate();
        }
        console.error(chalk.yellow(`\n${DRIFT_WORSENING_NO_BASELINE}`));
      } else if (artifact.delta > 0) {
        const baselineScore = measuredDrift - artifact.delta;
        const denominator = Math.max(Math.abs(baselineScore), 0.0001);
        const worseningPercent = (artifact.delta / denominator) * 100;

        if (worseningPercent > scanOpts.driftWorseningPercent) {
          console.error(chalk.red(`\nFailing fitness function: drift worsened by ${worseningPercent.toFixed(2)}% (threshold ${scanOpts.driftWorseningPercent}%).`));
          return failGate();
        }
      }
    }

    // `driftBudget` in the project config — only when neither flag was passed,
    // so an explicit flag keeps its exact historic meaning.
    if (scanOpts.driftBudget === undefined && scanOpts.driftWorseningPercent === undefined) {
      const projectConfig = await loadConfig(rootDir);
      if (measuredDrift === null) {
        if (projectConfig.driftBudget !== undefined && projectConfig.driftBudget !== null) {
          console.error(chalk.yellow('\nDriftScore is absent; the project drift budget was not compared.'));
        }
      } else {
        const gate = evaluateConfigDriftBudget({
          raw: projectConfig.driftBudget,
          configFile: findConfigFile(rootDir),
          headScore: measuredDrift,
          baseScore: artifact.delta === undefined ? null : measuredDrift - artifact.delta,
        });
        for (const line of gate.lines) {
          if (line.level === 'error') console.error(chalk.red(line.text));
          else if (line.level === 'warn') console.error(chalk.yellow(line.text));
          else if (!opts.quiet) console.error(chalk.dim(line.text));
        }
        if (gate.exitCode === 2) return failGate();
      }
    }

    await writeJUnitFile();

    // Reachability hand-off (before push): post the dependency coordinates the
    // scan found in the package manifests to the symbols preflight, then query
    // the freshly built local code map for vulnerable-symbol usage and attach
    // the verdicts to the artifact. Coordinates only go up — never source.
    // Strictly best-effort: any failure leaves reachability absent (Unknown
    // server-side); it never delays exit codes or blocks the push.
    if (willPush && hasDsn && builtGraph) {
      await attachReachability(artifact, rootDir, scanOpts, builtGraph);
    }

    if (willPush && artifact.projects.length === 0) {
      console.error(chalk.yellow('No projects found. Nothing was uploaded.'));
      willPush = false;
    }

    if (willPush) {
      await autoPush(artifact, rootDir, scanOpts);
    } else if (pushBlockedReason) {
      // Repeat the preflight warning after the (long) scan output so the
      // reason the results never reached Vibgrate Cloud is the last thing seen.
      console.error('');
      console.error(chalk.yellow(`⚠ Results were not uploaded: ${pushBlockedReason}`));
      if (upgradeUrl) {
        console.error(chalk.dim(`  Upgrade: ${upgradeUrl}`));
      }
    }

    // On first run with no cloud connection and text output, prompt the user
    // to wire Vibgrate AI Context into their AI assistant.
    const showAiPrompt =
      scanOpts.format === 'text' &&
      !opts.quiet &&
      !hasDsn &&
      !opts.offline &&
      !noLocalArtifacts &&
      !opts.maxPrivacy &&
      isFirstRun;

    if (showAiPrompt) {
      const detectedAssistant = await detectAiAssistant(rootDir);
      printAiContextPrompt(detectedAssistant);
    }
  });
