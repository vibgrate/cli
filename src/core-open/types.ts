// VENDORED from @vibgrate/core-open (packages/vibgrate-core-open) by
// scripts/vendor-core-open.mjs. Do not edit here — change the source package
// and re-run the vendor script. Apache-2.0.
// ── Core types for Vibgrate CLI ──

import type { DriftBudgetConfig } from './drift-budget.js';
import type { CodedWarning } from './warnings.js';

export type DepSection = 'dependencies' | 'devDependencies' | 'peerDependencies' | 'optionalDependencies';

export type RiskLevel = 'low' | 'moderate' | 'high' | 'none';

export type ProjectType =
  | 'node'
  | 'dotnet'
  | 'python'
  | 'java'
  | 'go'
  | 'rust'
  | 'php'
  | 'typescript'
  | 'ruby'
  | 'swift'
  | 'kotlin'
  | 'dart'
  | 'scala'
  | 'r'
  | 'objective-c'
  | 'elixir'
  | 'haskell'
  | 'lua'
  | 'perl'
  | 'julia'
  | 'shell'
  | 'clojure'
  | 'groovy'
  | 'c'
  | 'cpp'
  | 'cobol'
  | 'fortran'
  | 'visual-basic'
  | 'pascal'
  | 'ada'
  | 'assembly'
  | 'rpg';

/**
 * Billing classification for a scanned project ("micro-project pricing").
 *
 * Every package is placed in one of four tiers by source-file count, source
 * byte size and dependency count, satisfying any two of the three limits for
 * the tier:
 *
 * - `'nano'`     — a minimal single-file or single-purpose package (e.g. a
 *   tiny serverless function). Billed at 1/25 of a standard project.
 * - `'micro'`    — a very small package (e.g. a serverless function or
 *   micro-service). Billed at 1/10 of a standard project.
 * - `'small'`    — a modest component. Billed at 1/3 of a standard project.
 * - `'standard'` — a normal product component / solution sub-package. Billed
 *   as one full project.
 *
 * Billing weight is never risk weight: nano, micro and small projects still
 * roll up fully into drift scores and the portfolio view.
 */
export type ProjectClassification = 'nano' | 'micro' | 'small' | 'standard';

export type OutputFormat = 'text' | 'json' | 'sarif' | 'md';

export type ReportFormat = 'md' | 'text' | 'json';

// ── Package.json shape ──

export interface PackageJson {
  name?: string;
  version?: string;
  private?: boolean;
  /** Corepack field, e.g. "pnpm@9.15.4" or "yarn@4.5.3" */
  packageManager?: string;
  workspaces?: string[] | { packages: string[] };
  engines?: { node?: string; npm?: string };
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

// ── npm registry metadata ──

export interface NpmMeta {
  latest: string | null;
  stableVersions: string[];
  latestStableOverall: string | null;
  /** Declared license of the latest version, as reported by the registry. */
  license: string | null;
  /**
   * Optional map of version → ISO-8601 publish date (npm registry `time` field).
   * Present when fetched online or supplied via an offline package-version
   * manifest. Used to compute libyear-based dependency freshness. Absent =>
   * freshness is simply not scored (graceful degradation, offline-safe).
   */
  releaseDates?: Record<string, string>;
}

// ── Per-dependency license evidence ──

/**
 * Authoritative license signal captured for a dependency at scan time.
 * Downstream enrichment (registry/deps.dev/AI) and the canonical license
 * library refine this into a fully classified verdict.
 */
export interface DependencyLicense {
  /** Exact declared license string / SPDX expression (or null when absent). */
  raw: string | null;
  /** Best-effort canonical SPDX id resolved at scan time (or null). */
  spdxId: string | null;
  /** Where the signal came from. */
  source: 'manifest' | 'registry' | 'license-file' | 'none';
  /** 0–1 confidence in the captured signal. */
  confidence: number;
  /**
   * Repo-relative path of the file the declaration was read from, when the
   * scanner recorded one. Forward slashes, no absolute path. Omitted when
   * unknown — absent is not an empty string.
   */
  sourcePath?: string;
}

// ── Per-dependency analysis row ──

export interface DependencyRow {
  package: string;
  /**
   * Module path a go.mod `replace` rewrote into `package`, when the row is
   * reported under the replacement module. Absent for an ordinary requirement
   * and for a local-path replacement (those keep the original module path).
   */
  replacedFrom?: string;
  /**
   * Helm `alias:` for this dependency. `package` stays the chart name so
   * registry lookups still use it; the alias separates two dependencies on
   * the same chart (for example redis aliased as cache and queue). Absent
   * when the manifest entry has no alias.
   */
  alias?: string;
  section: DepSection;
  currentSpec: string;
  resolvedVersion: string | null;
  latestStable: string | null;
  /**
   * Latest stable release that still satisfies the declared range — the newest
   * version an install alone could reach without editing the manifest. For an
   * npm alias (`npm:<name>@<range>`), that range is the alias target's range,
   * not the raw `currentSpec` text. Null when the registry list is unavailable
   * (offline) or nothing satisfies. Populated by scanners that resolve ranges
   * (npm today); absent elsewhere.
   */
  latestSatisfying?: string | null;
  /**
   * Registry package an npm alias installs (`string-width` for
   * `"string-width-cjs": "npm:string-width@^4.2.0"`). `package` stays the
   * manifest key and `currentSpec` stays the original text. Absent when the
   * dependency is not an alias.
   */
  registryPackage?: string;
  majorsBehind: number | null;
  drift: 'current' | 'minor-behind' | 'major-behind' | 'unknown';
  /** Declared license evidence (populated by ecosystem scanners). */
  license?: DependencyLicense;
  /**
   * Calendar age of the resolved version relative to the latest stable, in days.
   * Null when release-date data is unavailable (e.g. offline without a manifest
   * carrying dates). Derived purely from registry/manifest publish dates — no
   * Vibgrate server-side processing required.
   */
  ageDays?: number | null;
  /** ageDays expressed in libyears (ageDays / 365.25). Null when unavailable. */
  libyears?: number | null;
  /**
   * The resolved major is past vendor support / registry-deprecated. Fires the
   * driftscore-3.0 unsupported floor (per-dependency drift ≥ 70) — a stale-but-
   * supported package is drift, but an unsupported one cannot read healthy.
   * Populated by ecosystem scanners (e.g. the npm `deprecated` flag); absent
   * when the scanner has no support signal.
   */
  unsupported?: boolean;
  /**
   * No release in ~24+ months ("no pulse") / registry-flagged abandoned. Fires
   * the driftscore-3.0 abandoned floor (per-dependency drift ≥ 50). Distinct
   * from `unsupported`: an abandoned package may still be a current version, but
   * it has stopped moving. Populated from the latest release's age.
   */
  abandoned?: boolean;
}

// ── Detected framework ──

export interface DetectedFramework {
  name: string;
  currentVersion: string | null;
  latestVersion: string | null;
  majorsBehind: number | null;
}

// ── Project reference (internal project dependency) ──

export interface ProjectReference {
  /** Relative path to the referenced project from the root */
  path: string;
  /** Project name (derived from path or manifest) */
  name: string;
  /** Type of reference: 'project' for .NET ProjectReference, 'workspace' for npm workspace dep */
  refType: 'project' | 'workspace';
}

// ── Per-project scan result ──

export interface ProjectScan {
  type: ProjectType;
  path: string;
  name: string;
  /** Deterministic project ID: SHA-256 hash of `${path}:${name}:${workspaceId}` */
  projectId?: string;
  /** Optional solution identifier when project belongs to a solution/workspace file */
  solutionId?: string;
  /** Optional solution name resolved from solution/workspace metadata */
  solutionName?: string;
  runtime?: string;
  runtimeLatest?: string;
  runtimeMajorsBehind?: number;
  /**
   * Real end-of-life status of this project's runtime cycle, from the Runtime
   * Catalog (endoflife.date): true = past EOL, false = supported, null/undefined
   * = unknown (scoring falls back to the major-version-lag proxy).
   */
  runtimeEol?: boolean | null;
  /** ISO end-of-life date for this project's runtime cycle, when known. */
  runtimeEolDate?: string;
  targetFramework?: string;
  /** Package manager used for this project (e.g. 'pnpm', 'yarn', 'npm', 'bun') */
  packageManager?: string;
  frameworks: DetectedFramework[];
  dependencies: DependencyRow[];
  dependencyAgeBuckets: {
    current: number;
    oneBehind: number;
    twoPlusBehind: number;
    unknown: number;
  };
  /**
   * Aggregate libyear (calendar freshness) data for this project's dependencies.
   * `total` is the sum of per-dependency libyears, `max` the worst single
   * dependency, `measured` the count of dependencies that had release-date data.
   * Absent when no release-date data was available (offline without a
   * date-bearing manifest) — DriftScore then omits the freshness component.
   */
  libyears?: { total: number; max: number; measured: number };
  /** Individual project drift score (computed per-project, then aggregated into artifact.drift) */
  drift?: DriftScore;
  /** References to other projects in the same repository (internal dependencies) */
  projectReferences?: ProjectReference[];
  /** Number of source files in the project directory */
  fileCount?: number;
  /** Total byte size of the source files under the project directory */
  sizeBytes?: number;
  /**
   * Number of dependencies located in the package manager for this project.
   * Mirrors `dependencies.length` but is persisted on the artifact so the
   * billing pipeline does not need to re-derive it.
   */
  dependencyCount?: number;
  /**
   * Billing classification of the project: `'micro'`, `'small'` or
   * `'standard'` (see {@link ProjectClassification}). Used by billing to count
   * smaller projects as a fraction of a standard project.
   */
  classification?: ProjectClassification;
  /** Project-level architecture layer diagram (Mermaid flowchart) */
  architectureMermaid?: string;
  /** Project-level architecture detection result (layers, archetype, file counts) */
  architecture?: ArchitectureResult;
  /** Project-level relationship diagram (first-level parents + children) */
  relationshipDiagram?: MermaidDiagram;
  /** Compacted UI purpose evidence for this project */
  uiPurpose?: CompactUiPurpose;
  /** Base64-encoded favicon for this project, detected from its public/ directory */
  faviconBase64?: string;
}

export interface SolutionScan {
  /** Deterministic solution ID: SHA-256 hash of `${path}:${name}:${workspaceId}` */
  solutionId: string;
  /** Relative path to solution file */
  path: string;
  /** Solution display name */
  name: string;
  /** Solution file type */
  type: 'dotnet-sln';
  /** Projects resolved as belonging to this solution (by relative project path) */
  projectPaths: string[];
  /** Aggregate drift score for all resolved projects in this solution */
  drift?: DriftScore;
  /** Aggregate architecture result for all projects in this solution */
  architecture?: ArchitectureResult;
  /** Solution relationship diagram with top-level solution node and project links */
  relationshipDiagram?: MermaidDiagram;
}

export interface MermaidDiagram {
  mermaid: string;
  svg?: string;
}

// ── Drift score breakdown ──

export interface DriftScore {
  /**
   * DriftScore: 0–100 where **0 = no drift (best)** and **100 = maximum drift
   * (worst)**. Higher is worse — consistent with RiskScore and the "drift
   * budget" model. `null` means nothing was measured. A missing score is never
   * stored as 0, which would read as no drift.
   */
  score: number | null;
  /** `null` when `score` was not measured. */
  riskLevel: RiskLevel | null;
  /** Per-component drift (0 = fully current). `null` means that component had no input. */
  components: {
    runtimeScore: number | null;
    frameworkScore: number | null;
    dependencyScore: number | null;
    eolScore: number | null;
    /**
     * Libyear-based dependency-freshness sub-score as drift (0–100, 0 = fresh).
     * Optional/additive: only present when release-date data was available, so
     * scans without date data are unaffected and remain fully offline-capable.
     */
    freshnessScore?: number;
  };
  /** Which components had sufficient data to score. Missing = no data available. */
  measured?: ('runtime' | 'framework' | 'dependency' | 'eol' | 'freshness')[];
  /**
   * Fraction (0–1) of dependencies whose drift could actually be resolved
   * (known vs. unknown buckets). A low value means the score is based on partial
   * data — surfaced so a low-coverage scan cannot masquerade as a clean result.
   */
  confidence?: number;
  /**
   * Version of the drift-score methodology (weighting + formula) used to compute
   * this score, e.g. `driftscore-2.0`. Bumped only when the weighting or
   * calculation changes — independent of the CLI release version — so the
   * dashboard can compare scores only across matching methodologies. Optional:
   * artifacts from CLIs predating this field will not carry it.
   */
  methodologyVersion?: string;
  /**
   * Provenance of the score (DRIFTSCORE-V3-SPEC §2.4): `estimated` means there
   * were no release-date timestamps at all (version-only fallback), and is
   * branded with a leading `~` by renderers. `verified` means time data was
   * present — online OR from a dated snapshot. **Offline is not Estimated.**
   * Optional: absent on artifacts from pre-v3 CLIs.
   */
  mode?: 'verified' | 'estimated';
  /**
   * driftscore-3.0 dependency-pillar detail, surfaced for explainability and the
   * per-package breakdown (the IDE accordion, the dashboard). Present when there
   * were scoreable dependencies.
   */
  dependencyDrift?: {
    /** 95th-percentile per-dependency drift — the tail term that stops one
     *  ancient dependency averaging into invisibility. */
    p95: number;
    /** Fraction (0–1) of scored deps at the unsupported/EOL floor. */
    unsupportedShare: number;
    /** Fraction (0–1) of scored deps that had release-date (Verified) data. */
    coverage: number;
    /** Worst offenders, ranked by drift (highest first), for the breakdown. */
    top: {
      package: string;
      /** 0–100 per-dependency drift contribution. */
      drift: number;
      mode: 'verified' | 'estimated';
      /** Hit the unsupported/EOL floor. */
      unsupported: boolean;
      /** Data-quality guards that fired (canary-latest, scheme-jump, …). */
      flags: string[];
    }[];
  };
}

// ── Risk score (security & business risk — distinct from maintainability drift) ──

/**
 * Reachability tier for a finding, from the scan's local code-graph query.
 * `unknown` is inert in scoring — unknown ≠ safe.
 */
export type ReachabilityTier = 'reachable' | 'potentially_reachable' | 'not_reached' | 'unknown';

/** Reachability evidence attached to a finding fed into the RiskScore engine. */
export interface ReachabilityInput {
  tier: ReachabilityTier;
  /** Confidence in the graph verdict (0–1). Lower confidence scales the tier's
   *  effect back toward neutral (×1.0). */
  graphConfidence?: number | null;
}

/** A single vulnerability finding fed into the RiskScore engine. */
export interface RiskVulnerabilityInput {
  /** Advisory / CVE identifier (e.g. "CVE-2024-1234" or "GHSA-xxxx"). */
  id: string;
  /** CVSS base score (0–10). */
  cvss: number;
  /** EPSS probability of exploitation in the wild within 30 days (0–1). */
  epss?: number | null;
  /** Whether the vulnerability is in the CISA Known Exploited Vulnerabilities catalogue. */
  kev?: boolean;
  /** Optional package the finding applies to (for explainability). */
  package?: string;
  /** Reachability evidence for this finding, when the scan supplied it. */
  reachability?: ReachabilityInput | null;
}

/** SSVC-style business-criticality weighting for the scope being scored. */
export type BusinessCriticality = 'low' | 'normal' | 'high' | 'critical';

/** Inputs to the RiskScore engine. All security/exploitation data is sourced
 *  server-side (premium); the engine itself is a pure, deterministic function. */
export interface RiskScoreInput {
  vulnerabilities: RiskVulnerabilityInput[];
  /** Count of runtimes that are end-of-life / out of vendor support. */
  eolRuntimes?: number;
  /** Count of deprecated / abandoned packages in use. */
  deprecatedPackages?: number;
  /** Business-criticality weight for the scope (defaults to 'normal'). */
  businessCriticality?: BusinessCriticality;
  /** Structural security-hygiene penalty contribution (0–1; e.g. tracked .env). */
  hygienePenalty?: number;
}

export type RiskBand = 'low' | 'moderate' | 'high' | 'critical';

/** A ranked contributor to the RiskScore, for explainability. */
export interface RiskContribution {
  id: string;
  /** Points (0–100 scale) this factor contributed to the final score. */
  contribution: number;
  reason: string;
}

/** One contextual adjustment (reachability / criticality) that moved the score. */
export interface RiskContextFactor {
  /** Finding id the factor applied to, or 'business-criticality' for the scan-wide weight. */
  id: string;
  kind: 'reachability' | 'business-criticality';
  /** The multiplier that was applied (e.g. 0.5 for not_reached at full confidence). */
  multiplier: number;
  detail: string;
}

export interface RiskScore {
  /** 0–100, higher = MORE risk (deliberately inverted vs. DriftScore). */
  score: number;
  riskLevel: RiskBand;
  /** Top contributors, ranked — KEV/actively-exploited findings first. */
  topContributors: RiskContribution[];
  /** False when there were no security signals at all (score is 0 by absence). */
  measured: boolean;
  /** Methodology version of the RiskScore engine that produced this result. */
  methodologyVersion: string;
  /** Base (pre-reachability) score — what the score would be with every tier
   *  treated as unknown. Equals `score` when no reachability context existed. */
  baseScore: number;
  /** True when reachability evidence adjusted the score ("context-applied"). */
  contextApplied: boolean;
  /** The contextual factors that moved the score, for evidence display/logging. */
  contextFactors: RiskContextFactor[];
}

// ── Vulnerability detection (open: OSV / air-gap manifest) ──

/** Package ecosystems for which vulnerability advisories can be resolved. */
export type VulnEcosystem =
  | 'npm'
  | 'pypi'
  | 'maven'
  | 'nuget'
  | 'go'
  | 'cargo'
  | 'composer'
  | 'rubygems'
  | 'pub'
  | 'hex';

/** Qualitative severity band. `unknown` distinguishes "no severity data" from a real low. */
export type VulnSeverity = 'low' | 'moderate' | 'high' | 'critical' | 'unknown';

/**
 * A CVSS vector was present and could not be parsed. Absent on an advisory that
 * has a parsed score, and absent when no vector was supplied. Never used to
 * mean "score is zero".
 */
export interface CvssDiagnostic {
  /** Stable code, identical for every unparseable vector. */
  code: 'cvss-vector-parse-failed';
  /**
   * Degrade-and-continue warning code. Stable across releases.
   * `code` stays `cvss-vector-parse-failed`.
   */
  warnCode: 'VG_WARN_CVSS_UNPARSEABLE';
  /**
   * What failed and what to do next. Deterministic for a given vector.
   * Credential-shaped text from the vector is redacted.
   */
  message: string;
}

/** Commit attribution: who introduced something, and when (from git history). */
export interface CommitAttribution {
  sha: string;
  shortSha: string;
  authorName: string;
  authorEmail: string;
  /** Author date, ISO-8601 (from the commit, never wall-clock). */
  date: string;
  subject: string;
}

/** An affected version range, `[introduced, fixed)` (either bound optional). */
export interface AffectedRange {
  introduced?: string;
  fixed?: string;
}

/** A single advisory affecting an installed package version. */
export interface VulnerabilityAdvisory {
  /** Primary advisory id (e.g. an OSV/GHSA id). */
  id: string;
  /** Alias identifiers, including CVE ids when present. */
  aliases: string[];
  /** Short human-readable summary, when provided. */
  summary: string | null;
  /** Qualitative severity. */
  severity: VulnSeverity;
  /**
   * CVSS v3 base score (0–10) when a vector parsed or a numeric score was
   * supplied. Null when no score is available. Zero is a real score (no
   * impact), not a missing one. A null score with {@link cvssDiagnostic} set
   * means a vector was present and failed to parse; a null score without it
   * means no score was supplied.
   */
  cvss: number | null;
  /**
   * Raw CVSS vector string, when the advisory carried one. An unparseable
   * vector is stored with credential-shaped text redacted.
   */
  cvssVector: string | null;
  /**
   * Set only when a CVSS vector was present and failed to parse. Omitted when
   * the score was parsed and when no vector was supplied.
   */
  cvssDiagnostic?: CvssDiagnostic;
  /** First fixed version per affected range (empty when no fix is published). */
  fixedVersions: string[];
  /** ISO-8601 publish date, when known. */
  published: string | null;
  /** ISO-8601 withdrawal date; non-null means the advisory was withdrawn. */
  withdrawn: string | null;
  /** Advisory reference URLs. */
  references: string[];
  /**
   * FIRST EPSS probability of exploitation within 30 days (0–1). Present only
   * when the advisory data used for the scan already carried it. Omitted when
   * absent — never `0` as a stand-in for missing.
   */
  epss?: number;
  /**
   * EPSS percentile (0–1) for {@link epss}. Present only when the advisory data
   * already carried it. Omitted when absent.
   */
  epssPercentile?: number;
  /**
   * Whether the advisory data marks this CVE in the CISA Known Exploited
   * Vulnerabilities catalog. Omitted when the source did not say. `false` is
   * emitted only when the data explicitly says it is not listed.
   */
  kev?: boolean;
  /** Affected version ranges for this package (used to attribute exposure over git history). */
  affectedRanges?: AffectedRange[];
  /** Explicit affected versions for this package, complementing ranges. */
  affectedVersions?: string[];
  /**
   * Commit that started the current exposure to this advisory — i.e. when the
   * installed package most recently entered (and stayed in) the affected range.
   * Populated only when `--vulns` runs with git history available; null when
   * unattributable (no git, non-npm ecosystem, or exposure predates the window).
   */
  introduced?: CommitAttribution | null;
  /** Days from {@link introduced} to the scan time (open exposure). Null when not attributable. */
  exposureDays?: number | null;
}

/** All advisories affecting one installed package@version. */
export interface PackageVulnerabilities {
  ecosystem: VulnEcosystem;
  package: string;
  version: string;
  /**
   * True when the package is pulled in by another dependency rather than declared by a scanned
   * project. Absent for a direct dependency (absent is not `false` on older artifacts).
   */
  transitive?: boolean;
  /**
   * The shortest dependency path from a direct dependency to this package, as `name@version`
   * entries starting at the direct dependency and ending at this package's parent. Only present
   * on a transitive package whose path could be traced in the lockfile.
   */
  via?: string[];
  advisories: VulnerabilityAdvisory[];
}

/**
 * CRA-style remediation metrics over currently-open vulnerabilities.
 *
 * Computed from exposure attribution (when did each advisory start applying to
 * the installed code). All time-relative figures use the scan timestamp, not the
 * wall clock, so a scan's metrics are reproducible. Counts distinguish "no data"
 * (null) from zero.
 */
export interface CraRemediationMetrics {
  /** Number of open (currently-affecting) advisories. */
  openCount: number;
  /** Open advisories by severity. */
  openBySeverity: Record<VulnSeverity, number>;
  /** SLA target days per severity used to flag breaches. */
  slaDays: Record<VulnSeverity, number | null>;
  /** Open advisories whose exposure age exceeds their severity SLA. */
  slaBreaches: number;
  /** Longest open exposure in days across attributed advisories, or null if none attributed. */
  maxOpenExposureDays: number | null;
  /** Mean open exposure in days across attributed advisories, or null if none attributed. */
  meanOpenExposureDays: number | null;
  /** How many open advisories had a usable introduction commit (attribution coverage). */
  attributedCount: number;
  /**
   * Closed exposure windows found in git history: a vulnerable version that was
   * later bumped out of the affected range or removed entirely. The real
   * remediation signal, distinct from the still-open exposure above.
   */
  remediatedCount: number;
  /** Mean real remediation time (introduced→remediated) across closed windows — actual MTTR — or null if none. */
  meanRemediationDays: number | null;
  /** Longest real remediation time across closed windows, or null if none. */
  maxRemediationDays: number | null;
}

/** Result of the (opt-in) vulnerability scan. */
export interface VulnerabilityScanResult {
  /**
   * How advisory data was sourced:
   * - `osv` — OSV was reached and answered (empty `packages` means "checked, clean").
   * - `manifest` — advisories matched from an offline package-version manifest.
   * - `unreachable` — OSV could not be reached (all batches failed after retries) and
   *   no manifest data was available. Empty `packages` here means "not checked", NOT
   *   "clean" — callers must distinguish absent from zero (GUARDRAILS §1.4).
   * - `none` — no targets to scan / nothing to report.
   */
  source: 'osv' | 'manifest' | 'unreachable' | 'none';
  /** Packages with at least one advisory affecting the installed version, sorted deterministically. */
  packages: PackageVulnerabilities[];
  /** Total distinct (package, advisory) pairs. */
  totalAdvisories: number;
  /** Count of affected packages by their worst advisory severity. */
  severityCounts: Record<VulnSeverity, number>;
  /** CRA remediation metrics (present when attribution ran). */
  cra?: CraRemediationMetrics;
}

// ── Upgrade impact (open: drift distance × source usage) ──

/** Where and how much an installed package is used in the source tree. */
export interface UpgradeUsage {
  /** Total import/require sites referencing the package. */
  importSites: number;
  /** Distinct source files that reference the package. */
  filesTouched: number;
  /** A few example files (repo-relative), for orientation. */
  sampleFiles: string[];
}

/** How disruptive upgrading a drifted package is likely to be. */
export type BlastRadius = 'none' | 'low' | 'moderate' | 'high';

/** Recommended upgrade posture for a package. */
export type UpgradePosture = 'current' | 'patch-minor' | 'single-major' | 'multi-major-plan';

/** Local "what breaks if I upgrade this" brief for one drifted package. */
export interface UpgradeImpactResult {
  package: string;
  ecosystem: VulnEcosystem | 'unknown';
  currentVersion: string | null;
  latestVersion: string | null;
  majorsBehind: number | null;
  /** Intermediate major lines to step through, e.g. ['6.x','7.x'] for 5 → 8. */
  interimMajors: string[];
  usage: UpgradeUsage;
  blastRadius: BlastRadius;
  recommendation: UpgradePosture;
  /** Open advisory ids fixed by upgrading (when known from the last vuln scan). */
  fixesVulnerabilities: string[];
  /** Human-readable, deterministic notes (interim steps, hotspots, caveats). */
  notes: string[];
}

// ── Finding (for SARIF and text output) ──

export interface Finding {
  ruleId: string;
  level: 'warning' | 'error' | 'note';
  message: string;
  location: string;
  details?: Record<string, unknown>;
}

/**
 * One drift finding that already appears in the baseline snapshot.
 * `id` is a content hash of rule and location (32 lowercase hex characters),
 * so the same finding keeps the same id across scans.
 */
export interface BaselineSuppression {
  ruleId: string;
  location: string;
  id: string;
}

/**
 * Audit of a `--baseline` comparison. Present only when the baseline file was
 * read. `suppressed` is sorted by ruleId, then location, then id.
 * Matching findings stay in {@link ScanArtifact.findings}; this block is the
 * record, so a match is never dropped from the document without a trace.
 */
export interface BaselineComparison {
  compared: true;
  suppressedCount: number;
  suppressed: BaselineSuppression[];
}

// ── Version control info ──

export type VcsType = 'git' | 'unknown';

export interface VcsInfo {
  type: VcsType;
  sha?: string;
  shortSha?: string;
  branch?: string;
  remoteUrl?: string;
  /**
   * Whether the working tree had uncommitted changes relative to `sha` at scan
   * time. `true` = the scanned files may differ from the commit; `false` = clean
   * (scan corresponds to the commit); omitted/`undefined` = could not determine
   * (git unavailable). Consumed by server-side commit-signature verification so a
   * dirty tree is never reported as "verified". See utils/git-history.ts.
   */
  dirty?: boolean;
}

export interface RepositoryInfo {
  name: string;
  version?: string;
  pipeline?: string;
  remoteUrl?: string;
}

// ── Tree summary from pre-scan discovery ──

export interface TreeCount {
  /** Total files discovered (excluding skipped dirs like node_modules, .git, dist) */
  totalFiles: number;
  /** Total subdirectories discovered (excluding skipped dirs) */
  totalDirs: number;
}

// ── Billing roll-up derived from project classifications ──

export interface BillingSummary {
  /** Number of projects classified as `'nano'`. */
  nanoCount: number;
  /** Number of projects classified as `'micro'`. */
  microCount: number;
  /** Number of projects classified as `'small'`. */
  smallCount: number;
  /** Number of projects classified as `'standard'`. */
  standardCount: number;
  /** Total scanned packages (`nanoCount` + `microCount` + `smallCount` + `standardCount`). */
  totalScanned: number;
  /** How many nano projects are billed as one standard project (see {@link NANO_BILLING_RATIO}). */
  nanoBillingRatio: number;
  /** How many micro projects are billed as one standard project (see {@link MICRO_BILLING_RATIO}). */
  microBillingRatio: number;
  /** How many small projects are billed as one standard project (see {@link SMALL_BILLING_RATIO}). */
  smallBillingRatio: number;
  /**
   * Exact fractional project-equivalents: each standard project counts as 1,
   * each small project as 1/`smallBillingRatio`, each micro project as
   * 1/`microBillingRatio` and each nano project as 1/`nanoBillingRatio`.
   * Rounded to 2 decimal places. Used for the estimator and transparency, not
   * as the headline billable figure.
   */
  billableProjectsRaw: number;
  /**
   * Headline billable project count: {@link billableProjectsRaw} **rounded
   * down to the nearest integer**. This is the figure a customer is billed for.
   */
  billableProjects: number;
}

// ── Full scan artifact (stable schema) ──

/** Where a scan exclude pattern came from. */
export type ScanExclusionSource =
  /** The project config file's `exclude` list. */
  | 'config'
  /** A `--exclude` flag on this run. */
  | 'cli'
  /** `.vibgrate/auto-excludes.json`: a path an earlier scan timed out on. */
  | 'auto';

export interface ScanExclusion {
  pattern: string;
  source: ScanExclusionSource;
}

export interface ScanArtifact {
  schemaVersion: '1.0';
  timestamp: string;
  vibgrateVersion: string;
  rootPath: string;
  vcs?: VcsInfo;
  repository?: RepositoryInfo;
  projects: ProjectScan[];
  solutions?: SolutionScan[];
  drift: DriftScore;
  findings: Finding[];
  /**
   * Degrade-and-continue notices from this scan (skipped paths, an unreadable
   * baseline). Omitted when there are none — absent is not an empty list.
   * Sorted by code, then by message. Does not change the exit code.
   */
  degradations?: CodedWarning[];
  /**
   * Path patterns left out of this scan, with where each came from. Omitted when
   * nothing was excluded. Sorted by pattern, then source. A pattern that is in
   * both the config file and `.vibgrate/auto-excludes.json` is listed as `auto`.
   */
  excluded?: ScanExclusion[];
  /**
   * Repo-relative path (or basename, when the file is outside the repo) of the
   * `--baseline` snapshot this scan compared against.
   */
  baseline?: string;
  /**
   * Audit of drift findings that already appear in that snapshot (same rule
   * and location). Omitted when no baseline was compared — absent is not a
   * count of zero. See {@link BaselineComparison}.
   */
  baselineComparison?: BaselineComparison;
  delta?: number;
  extended?: ExtendedScanResults;
  /** Scan wall-clock duration in milliseconds */
  durationMs?: number;
  /** Number of manifest/config files scanned */
  filesScanned?: number;
  /** Workspace tree summary (file & directory counts from discovery) */
  treeSummary?: TreeCount;
  /** Workspace-level relationship diagram */
  relationshipDiagram?: MermaidDiagram;
  /** Billing roll-up derived from per-project function/project classifications */
  billing?: BillingSummary;
  /**
   * Vulnerable-symbol reachability results from the LOCAL code-graph query
   * (`vg scan` with a DSN): the risky-symbol manifest from the scan symbols
   * preflight matched against the code map. Source never leaves the machine —
   * only dependency coordinates go up, only these verdicts come back down with
   * the push. Absent when no DSN / offline / no code map (absent ≠ zero).
   */
  reachability?: ScanReachabilityResult;
}

// ── Reachability (vulnerable-symbol usage, local graph query) ──

/**
 * One code site where a vulnerable package/symbol is evidenced in the local
 * graph query. File is always present; line is 1-based when a lexical hit
 * was located. Function is best-effort enclosing symbol from the code map.
 */
export interface ReachabilitySite {
  file: string;
  line?: number | null;
  symbol?: string | null;
  function?: string | null;
}

/** One vulnerable-symbol reachability verdict from the local graph query. */
export interface ScanReachabilityFinding {
  advisoryId: string;
  ecosystem: string;
  package: string;
  version: string;
  /** The vulnerable symbol checked. Absent for module-level verdicts. */
  symbol?: string;
  tier: ReachabilityTier;
  /**
   * Bounded evidence chain of importing / referencing files.
   * When line is known, entries may be `path:line` for human display;
   * prefer structured `sites` for machine consumers.
   */
  callPath?: string[];
  /** Structured evidence sites (file / line / symbol / enclosing function). */
  sites?: ReachabilitySite[];
  /** One-line human-readable evidence. */
  evidence?: string;
  /** Confidence in the graph verdict (0–1). */
  graphConfidence: number;
}

/** The artifact block carrying the local reachability analysis. */
export interface ScanReachabilityResult {
  analyzerVersion: string;
  /** 'none' = no code graph was available; every finding is Unknown. */
  source: 'graph' | 'none';
  generatedAt: string;
  /** How many advisories the preflight manifest contained. */
  manifestAdvisoryCount: number;
  /** Module-import evidence per dependency package, so the server can re-assess
   *  at module level when symbol data lands later (background extraction). */
  importedModules?: Array<{
    ecosystem: string;
    package: string;
    modules: string[];
    importingFiles: number;
  }>;
  findings: ScanReachabilityFinding[];
}

// ── CLI option types ──

export interface ScanOptions {
  out?: string;
  format: OutputFormat;
  /**
   * Raw `--fail-on` value. The open engine honours `warn` and `error`; the CLI
   * parses the full comma list (architecture and security-pack gates) itself
   * and applies those gates after the scan, so the type is deliberately wide.
   */
  failOn?: string;
  baseline?: string;
  changedOnly?: boolean;
  concurrency: number;
  /** Auto-push after scan. If set, artifact is uploaded using this DSN (or VIBGRATE_DSN env). */
  push?: boolean;
  dsn?: string;
  /** Override data residency region for push */
  region?: string;
  /** Fail on push errors (like --strict on push command) */
  strict?: boolean;
  /** Enable optional UI-purpose evidence extraction (slower, richer context for dashboard) */
  uiPurpose?: boolean;
  /** Prevent writing .vibgrate JSON artifacts to disk */
  noLocalArtifacts?: boolean;
  /** Enable strongest privacy profile: minimize scanners and suppress local artifacts */
  maxPrivacy?: boolean;
  /** Run without any network calls; drift may be partial without a package manifest */
  offline?: boolean;
  /**
   * Opt in to known-vulnerability scanning. Online, queries the public OSV
   * database; offline, matches advisories carried in a `--package-manifest`.
   * Off by default — vulnerability scanning is a deliberate, separate pass.
   */
  vulns?: boolean;
  /** Path to package-version manifest JSON or ZIP used in offline/privacy workflows */
  packageManifest?: string;
  /** Fail the run if drift score is above this absolute budget */
  driftBudget?: number;
  /** Fail when drift worsens by more than this percentage vs baseline */
  driftWorseningPercent?: number;
  /** Per-project scan timeout override (seconds). Takes precedence over config file. */
  projectScanTimeout?: number;
  /** Additional exclude glob patterns (e.g. from the CLI `--exclude` flag).
   *  Merged with `exclude` from the config file. */
  exclude?: string[];
  /** Version string to embed in scan artifacts (e.g. the CLI or extension version). */
  vibgrateVersion?: string;
  /** Authoritative repository name override. When set, takes precedence over the
   *  directory basename / package.json name (used by scheduled scans that clone
   *  into a generic working directory). */
  repositoryName?: string;
  /** Force a fresh ingest even when the repository is unchanged since the last
   *  scan. Skips the "unchanged → reuse previous ingest" optimization on both
   *  the preflight short-circuit and the ingest upload. Used by scheduled and
   *  dashboard-triggered scans, which should always produce a new report. */
  force?: boolean;
  /** Suppress promotional output (the free-plan "Keep tracking your DriftScore"
   *  panel) from the text report. The scan results themselves are unaffected.
   *  Used by non-interactive consumers such as the web-simulator recorder. */
  quiet?: boolean;
  /** Whether the caller has a resolved workspace credential (a stored login
   *  token, `--dsn`, or `VIBGRATE_DSN`). Combined with {@link planTier} it
   *  drives the "Keep tracking your DriftScore" upsell panel and its call to
   *  action. The CLI sets this from its full credential resolution — including
   *  the stored login credential (`~/.vibgrate/credentials.json`), which the
   *  scanner's own `dsn`/env check cannot see. When unset, the scanner falls
   *  back to the DSN flag/env heuristic. */
  authenticated?: boolean;
  /** The workspace's billing tier (`free` | `team` | `business` | `enterprise`),
   *  learned from the scan preflight. Selects the upsell panel's audience:
   *  a `free` tier shows the panel with an *upgrade* call to action (they are
   *  already signed in); any paid tier suppresses it. Undefined when the plan
   *  could not be determined (offline, no push, or preflight failed) — in which
   *  case an authenticated caller suppresses the panel rather than risk telling a
   *  paying customer they are on the free plan. */
  planTier?: string;
  /** Destination for the upsell panel's upgrade call to action shown to
   *  authenticated free-plan users. The CLI passes the preflight's `upgradeUrl`
   *  when the API returns one, otherwise the workspace dashboard. Defaults to the
   *  public dashboard host when unset. */
  upgradeUrl?: string;
  /** Command prefix to use in "next step" hints (e.g. the upsell panel's
   *  `login → push`). `vg` when installed on PATH, `npx @vibgrate/cli` when the
   *  user ran via npx. Defaults to `vg` when unset. */
  invocation?: string;
  /**
   * Optional post-scoring step run inside the scan's progress bar, after findings
   * (e.g. building the local code map). Receives a progress reporter
   * `(done, total, phase)` and the in-progress `projects` / `solutions` /
   * `extended` so architecture can be refined against the map *before*
   * format / write. Fail-soft: a thrown error never fails the scan.
   */
  postScan?: (
    report: (done: number, total: number, phase: string) => void,
    ctx: PostScanContext,
  ) => Promise<string | void>;
}

/** In-progress scan objects handed to {@link ScanOptions.postScan}. */
export interface PostScanContext {
  projects: ProjectScan[];
  solutions: SolutionScan[];
  extended: ExtendedScanResults;
}

export interface InitOptions {
  baseline?: boolean;
  yes?: boolean;
}

export interface ReportOptions {
  in?: string;
  format: ReportFormat;
}

export interface PushOptions {
  dsn?: string;
  file: string;
  strict?: boolean;
}

export interface DsnCreateOptions {
  ingest: string;
  workspace: string;
  write?: string;
}

// ── Config file shape ──

export interface ScannerToggle {
  enabled: boolean;
}

/**
 * Per-field override of the default upload-compaction caps for the
 * `databaseSchema` scanner (see `compactDatabaseSchema` in
 * `utils/compact-artifact.ts` and DOCS.md § Database Schema). Any field left
 * unset keeps its built-in default. Raising these only affects how much of
 * the *local* scan result survives compaction before upload — the ingest API
 * enforces its own fixed hard ceiling on top, regardless of what's configured
 * here, so a payload can never grow unbounded even from a misconfigured or
 * non-CLI client.
 */
export interface DatabaseSchemaUploadCaps {
  maxModels?: number;
  maxFieldsPerModel?: number;
  maxFilesPerModel?: number;
  maxFilesScanned?: number;
}

export interface ScannersConfig {
  platformMatrix?: ScannerToggle;
  dependencyRisk?: ScannerToggle;
  dependencyGraph?: ScannerToggle;
  toolingInventory?: ScannerToggle;
  buildDeploy?: ScannerToggle;
  tsModernity?: ScannerToggle;
  breakingChangeExposure?: ScannerToggle;
  fileHotspots?: ScannerToggle;
  securityPosture?: ScannerToggle;
  serviceDependencies?: ScannerToggle;
  architecture?: ScannerToggle;
  codeQuality?: ScannerToggle;
  databaseSchema?: ScannerToggle & DatabaseSchemaUploadCaps;
  uiPurpose?: ScannerToggle;
  runtimeConfiguration?: ScannerToggle;
  dataStores?: ScannerToggle;
  apiSurface?: ScannerToggle;
  operationalResilience?: ScannerToggle;
  assetBranding?: ScannerToggle;
  ossGovernance?: ScannerToggle;
}

export interface VibgrateConfig {
  include?: string[];
  exclude?: string[];
  /** Maximum file size (bytes) the CLI will read during a scan. Files larger
   *  than this are silently skipped.  Default: 5 242 880 (5 MB). */
  maxFileSizeToScan?: number;
  /** Per-project scan timeout in seconds.  If a single project takes
   *  longer than this the project is skipped and the path auto-excluded on
   *  the next run.  Increase for very large mono-repos.  Default: 180 (3 min). */
  projectScanTimeout?: number;
  scanners?: ScannersConfig | false;
  thresholds?: {
    failOnError?: {
      eolDays?: number;
      frameworkMajorLag?: number;
      dependencyTwoPlusPercent?: number;
    };
    warn?: {
      frameworkMajorLag?: number;
      dependencyTwoPlusPercent?: number;
    };
  };
  /** Generate per-area `vg-area-*` assistant skills. Default: false. */
  areaSkills?: boolean;
  /**
   * Drift budget — a DriftScore ceiling and worsening limits, enforced by
   * `vg scan` and the GitHub App check. See `drift-budget.ts`.
   */
  driftBudget?: DriftBudgetConfig;
  /**
   * Exit 2 when any advisory EPSS score is at or above this probability
   * (0–1). `--fail-on-epss` replaces it. A missing score is not 0.
   */
  failOnEpss?: number;
  /**
   * Upload scan results to Vibgrate Cloud after `vg scan`, the same as `--push`.
   * A saved login or `VIBGRATE_DSN` does not upload on its own. Default: false.
   */
  push?: boolean;
  /** Review settings for `vg review` and the GitHub App's Vibgrate Review check. */
  review?: ReviewSettingsConfig;
}

/**
 * `review` block of the project config. Structured settings only — the
 * instructions a reviewer reads stay in `.vibgrate/review/*.md`.
 *
 * Replaces `.vibgrate/review.toml` (CLI policy) and
 * `.vibgrate/review/settings.md` (App detection mode). Those files are still
 * read when the config has no `review` block.
 */
export interface ReviewSettingsConfig {
  /** `advisory` reports only; `enforced` gates at `failOn`. */
  enforcement?: 'advisory' | 'enforced';
  failOn?: 'none' | 'fail' | 'needs_review';
  /** The layering the repository declares it wants, e.g. `hexagonal`. */
  targetPattern?: string;
  /** Layer pairs a change may cross without counting as a regression. */
  approvedExceptions?: string[];
  protected?: {
    unguardedEntrypoint?: boolean;
    knownVulnerableDependency?: boolean;
    validatedTaint?: boolean;
  };
  highConfidenceThreshold?: number;
  highSeverityDecision?: 'fail' | 'needs_review';
  /** GitHub App Review: which deterministic packs run. */
  detectionMode?: 'budget' | 'balanced' | 'precise' | 'ultra';
  /** GitHub App Review: lowest severity that gets a PR comment. */
  minSeverity?: 'low' | 'medium' | 'high' | 'critical';
}

// ── Extended scanner result types ──

export interface PlatformMatrixResult {
  nodeEngines?: string;
  npmEngines?: string;
  pnpmEngines?: string;
  dotnetTargetFrameworks: string[];
  nativeModules: string[];
  osAssumptions: string[];
  dockerBaseImages: string[];
  nodeVersionFiles: string[];
}

export interface DependencyRiskResult {
  deprecatedPackages: string[];
  nativeModulePackages: string[];
  totalDependencies: number;
}

export interface DuplicatedPackage {
  name: string;
  versions: string[];
  consumers: number;
}

export interface PhantomDependency {
  package: string;
  spec: string;
  sourcePath: string;
}

export interface DependencyGraphResult {
  lockfileType: string | null;
  totalUnique: number;
  totalInstalled: number;
  duplicatedPackages: DuplicatedPackage[];
  phantomDependencies: string[];
  phantomDependencyDetails?: PhantomDependency[];
}

export interface InventoryItem {
  name: string;
  package: string;
  version: string | null;
}

export interface ToolingInventoryResult {
  frontend: InventoryItem[];
  metaFrameworks: InventoryItem[];
  bundlers: InventoryItem[];
  css: InventoryItem[];
  backend: InventoryItem[];
  orm: InventoryItem[];
  testing: InventoryItem[];
  lintFormat: InventoryItem[];
  apiMessaging: InventoryItem[];
  observability: InventoryItem[];
}

export interface BuildDeployResult {
  ci: string[];
  ciWorkflowCount: number;
  docker: { dockerfileCount: number; baseImages: string[] };
  iac: string[];
  releaseTooling: string[];
  packageManagers: string[];
  monorepoTools: string[];
}

export interface TsModernityResult {
  typescriptVersion: string | null;
  strict: boolean | null;
  noImplicitAny: boolean | null;
  strictNullChecks: boolean | null;
  module: string | null;
  moduleResolution: string | null;
  target: string | null;
  moduleType: 'esm' | 'cjs' | 'mixed' | null;
  exportsField: boolean;
}

export type UpgradeRecommendation = 'do-nothing' | 'upgrade-safely-now' | 'plan-major-upgrade' | 'codemod-available' | 'manual-hotspots';

export interface BreakingChangePackageIntelligence {
  package: string;
  currentVersion: string | null;
  targetVersion: string | null;
  majorJumpCount: number;
  interimMajors: string[];
  releaseNoteSources: string[];
  parsedSignals: string[];
  impactedFeatures: string[];
  usage: {
    importSites: number;
    filesTouchedEstimate: number;
    functionsTouchedEstimate: number;
    touchedPercent: number;
  };
  automatable: 'codemod-available' | 'deterministic-recipe' | 'manual';
  codemod?: string;
}

export interface BreakingChangeProjectIntelligence {
  project: string;
  projectPath: string;
  packages: BreakingChangePackageIntelligence[];
  recommendation: UpgradeRecommendation;
}

export interface BreakingChangeSolutionIntelligence {
  solutionId: string;
  solutionName: string;
  projectCount: number;
  majorPackages: number;
  recommendation: UpgradeRecommendation;
}

export interface BreakingChangeExposureResult {
  deprecatedPackages: string[];
  legacyPolyfills: string[];
  peerConflictsDetected: boolean;
  exposureScore: number;
  projectIntelligence: BreakingChangeProjectIntelligence[];
  solutionIntelligence: BreakingChangeSolutionIntelligence[];
  overallRecommendation: UpgradeRecommendation;
}

export interface FileHotspot {
  path: string;
  bytes: number;
}

export interface PackageCentrality {
  name: string;
  referencedInProjects: number;
}

export interface FileHotspotsResult {
  fileCountByExtension: Record<string, number>;
  largestFiles: FileHotspot[];
  totalFiles: number;
  maxDirectoryDepth: number;
  mostUsedPackages: PackageCentrality[];
}

export interface SecurityPostureResult {
  lockfilePresent: boolean;
  multipleLockfileTypes: boolean;
  gitignoreCoversEnv: boolean;
  /**
   * True when a root env file exists (`.env`, `.env.local`, `.env.development`,
   * `.env.production`). A gitignore pattern alone is not an env file.
   */
  envFilePresent?: boolean;
  gitignoreCoversNodeModules: boolean;
  envFilesTracked: boolean;
  lockfileTypes: string[];
}

export interface ServiceDependencyItem {
  name: string;
  package: string;
  version: string | null;
}

export interface ServiceDependenciesResult {
  payment: ServiceDependencyItem[];
  auth: ServiceDependencyItem[];
  email: ServiceDependencyItem[];
  cloud: ServiceDependencyItem[];
  databases: ServiceDependencyItem[];
  messaging: ServiceDependencyItem[];
  observability: ServiceDependencyItem[];
  crm: ServiceDependencyItem[];
  storage: ServiceDependencyItem[];
  search: ServiceDependencyItem[];
}

// ── Architecture layer detection types ──

/** Detected project archetype (fingerprint) */
export type ProjectArchetype =
  | 'nextjs'
  | 'remix'
  | 'sveltekit'
  | 'nuxt'
  | 'nestjs'
  | 'express'
  | 'fastify'
  | 'hono'
  | 'koa'
  | 'serverless'
  | 'library'
  | 'cli'
  | 'monorepo'
  | 'spring'
  | 'aspnet'
  | 'django'
  | 'fastapi'
  | 'rails'
  | 'laravel'
  | 'phoenix'
  | 'go-service'
  | 'unknown';

/**
 * Shape of the scanned workspace — not a project archetype.
 * `monorepo` stays on {@link ProjectArchetype} so old artifacts validate,
 * but new scans never emit `archetype: 'monorepo'`.
 */
export type WorkspaceShape = 'single' | 'monorepo' | 'polyglot-platform';

/** Architectural layer classification */
export type ArchitectureLayer =
  | 'routing'
  | 'middleware'
  | 'services'
  | 'domain'
  | 'data-access'
  | 'infrastructure'
  | 'presentation'
  | 'config'
  | 'testing'
  | 'shared';

/**
 * Finer than {@link ArchitectureLayer}. Omit when unknown (absent ≠ empty).
 * Syntax confirmation of a path/folder prior — not a second layer taxonomy.
 */
export type ArchitectureFileRole =
  | 'controller'
  | 'service'
  | 'repository'
  | 'entity'
  | 'handler'
  | 'router';

/** A single file classified into a layer */
export interface LayerClassification {
  /** Relative path from project root */
  filePath: string;
  /** Assigned architectural layer */
  layer: ArchitectureLayer;
  /** Confidence of classification (0–1) */
  confidence: number;
  /** Top signals that contributed to classification */
  signals: string[];
  /** Confirmed syntactic role. Omit when the AST pass did not hit. */
  role?: ArchitectureFileRole;
  /** Which stage decided this layer. Feeds `ArchitectureCoverage.bySource`. */
  source?: ArchitectureCoverageSource;
}

/** A directory labelled from its classified children, or inherited from an ancestor. */
export interface FolderClassification {
  /** Relative directory path from the result root (`.` for the tree root) */
  path: string;
  layer: ArchitectureLayer;
  /** Winning-layer share of direct classified children, or the inherited ancestor's share */
  confidence: number;
  /** Classified files under this directory that share `layer` */
  fileCount: number;
  signals: string[];
}

/** Per-layer aggregated data */
export interface LayerSummary {
  /** The layer name */
  layer: ArchitectureLayer;
  /** Number of files in this layer */
  fileCount: number;
  /** Drift score for dependencies used in this layer (0 = no drift / best, 100 = worst; also 0 when no packages to track) */
  driftScore: number;
  /** Risk level derived from drift score ('none' when no packages to track) */
  riskLevel: RiskLevel;
  /** Tech stack components detected in this layer */
  techStack: InventoryItem[];
  /** Services/integrations used in this layer */
  services: ServiceDependencyItem[];
  /** Packages referenced in this layer with their drift status */
  packages: LayerPackageRef[];
  /**
   * Sample of files (relative to project root) classified into this layer,
   * capped at a small count for display — not every classified file, just
   * enough for a client to link out to representative examples.
   */
  files: string[];
}

/** Package reference within a layer */
export interface LayerPackageRef {
  name: string;
  version: string | null;
  latestStable: string | null;
  majorsBehind: number | null;
  drift: 'current' | 'minor-behind' | 'major-behind' | 'unknown';
}

/** Honest architecture-engine support level (0 = discovered only, 4 = full graph). */
export type ArchitectureSupportLevel = 0 | 1 | 2 | 3 | 4;

/** Dimension a knowledge pack may vote on. Orthogonal — do not collapse into archetype. */
export type ArchitectureEvidenceDimension =
  | 'language'
  | 'projectKind'
  | 'framework'
  | 'platform'
  | 'buildSystem'
  | 'artifactKind'
  | 'structure'
  | 'layer'
  | 'role';

/** One pack contribution. `signals` is stable-sorted. Fusion uses the uncapped set. */
export interface ArchitectureEvidence {
  packId: string;
  dimension: ArchitectureEvidenceDimension;
  value: string;
  confidence: number;
  signals: string[];
}

/** Cross-project link recorded on the scan artifact (not a graph-schema bump). */
export type ArchitectureWorkspaceEdgeKind =
  | 'implements-contract'
  | 'generates'
  | 'deploys'
  | 'provisions'
  | 'depends_on';

export interface ArchitectureWorkspaceEdge {
  kind: ArchitectureWorkspaceEdgeKind;
  /** {@link ProjectScan.path} of the source project */
  fromProject: string;
  toProject: string;
  fromFile?: string;
  toFile?: string;
  confidence: number;
}

/** Intra-project layer / neighbourhood finding. Omit the array when there is no graph. */
export interface ArchitectureViolation {
  fromFile: string;
  toFile: string;
  fromLayer: ArchitectureLayer;
  toLayer: ArchitectureLayer;
  edgeKind: string;
  rule: string;
  confidence: number;
}

/** Thin structure inference (primary + characteristics). Omit when not inferred. */
export interface ArchitectureStructure {
  primary: string;
  characteristics: string[];
  confidence: number;
}

/**
 * Declared-architecture placeholder (ArchUnit, Nx boundaries, …).
 * Schema only in this release — omitted until a later wave populates it.
 */
export interface ArchitectureDeclared {
  rules?: string[];
}

/**
 * Observed-architecture placeholder (graph-derived structure).
 * Schema only in this release — omitted until a later wave populates it.
 */
export interface ArchitectureObserved {
  structure?: string;
}

/** Full architecture detection result */
/**
 * Which stage of the pipeline assigned a file's layer. Attribution follows the
 * stage that *decided* the layer, not one that merely agreed with it:
 * `graph-confirm` / `ast-confirm` raise confidence without changing the source.
 * `declared` is reserved for Wave B (declared-rule selectors); it is a valid
 * key that stays 0 until that lands, so the shape never changes under callers.
 */
export type ArchitectureCoverageSource =
  | 'path'
  | 'suffix'
  | 'pascal'
  | 'folder-inherit'
  | 'graph'
  | 'ast'
  | 'declared';

/**
 * Honest classification coverage. `classified` and `unclassified` mirror
 * `totalClassified` / `unclassified` on the same result — they are emitted
 * together so an instrumentation drift between the counters and the
 * attribution is detectable rather than silent.
 */
export interface ArchitectureCoverage {
  classified: number;
  unclassified: number;
  /**
   * `classified / (classified + unclassified)`, rounded to 4 decimal places so
   * the serialized artifact is stable. 0 when nothing was walked (an empty
   * denominator is not 100% coverage).
   */
  ratio: number;
  /** Every key always present; sums to `classified`. */
  bySource: Record<ArchitectureCoverageSource, number>;
}

/**
 * Where the unclassified source actually is. `unclassifiedFiles` is a flat
 * 40-path sample and cannot show the shape of the miss; this groups the same
 * population by directory so a folder holding 76 unclassified files is visible
 * as one row instead of crowding out the sample.
 */
export interface ArchitectureUnclassifiedFolder {
  /** Directory path relative to the result root (`.` for the tree root). */
  path: string;
  /** Unclassified source files directly in this directory. */
  count: number;
  /** Sorted sample of those files. Capped. */
  sampleFiles: string[];
}

export interface ArchitectureResult {
  /** Detected project archetype */
  archetype: ProjectArchetype;
  /** Confidence of archetype detection (0–1) */
  archetypeConfidence: number;
  /** Per-layer summaries with drift + tech data */
  layers: LayerSummary[];
  /** Total files classified */
  totalClassified: number;
  /** Files that could not be classified */
  unclassified: number;
  /**
   * Directories labelled from classified children or inherited from an ancestor.
   * Sorted by path. Omit when none (absent ≠ []).
   */
  folders?: FolderClassification[];
  /**
   * Sample of still-unclassified source paths after folder inheritance.
   * Cap 40, sorted. Omit when none (absent ≠ []).
   */
  unclassifiedFiles?: string[];
  /**
   * File-level classifications that carry a confirmed AST role.
   * Cap 64, sorted by filePath. Omit when none (absent ≠ []).
   */
  classified?: LayerClassification[];
  /**
   * Workspace composition. Set on the workspace / solution aggregate.
   * Omit on a single-project result when the caller did not ask for shape
   * (absent ≠ `'single'`).
   */
  workspaceShape?: WorkspaceShape;
  /** Honest support level. 0 is a real outcome (discovered only), not "missing". */
  supportLevel?: ArchitectureSupportLevel;
  /** Every pack that contributed evidence, localeCompare-sorted. */
  packIds?: string[];
  projectKind?: string;
  artifactKind?: string;
  /** Contracts only (openapi, protobuf, graphql, …). */
  contractKind?: string;
  semanticRole?: string;
  /** Payload sample of fused evidence — capped (see evidenceCapped). */
  evidence?: ArchitectureEvidence[];
  /** Present only when the evidence sample dropped items. Absent ≠ false. */
  evidenceCapped?: true;
  /** Cross-project links. Omit when none (absent ≠ []). */
  workspaceEdges?: ArchitectureWorkspaceEdge[];
  /** Present only when the workspace-edge sample dropped items. Absent ≠ false. */
  workspaceEdgesCapped?: true;
  /**
   * Intra-project boundary / neighbourhood findings.
   * Omit when there is no graph (`--no-graph`, map failed, `--max-privacy`).
   * Present (possibly `[]`) only after graph confirmation ran.
   */
  violations?: ArchitectureViolation[];
  /** Present only when the violation sample dropped items. Absent ≠ false. */
  violationsCapped?: true;
  /** Which boundary profile was applied during graph confirmation. */
  boundaryProfile?: string;
  /** Thin structure inference. Omit when not inferred. */
  structure?: ArchitectureStructure;
  /** Present only when generated stubs/clients were detected. Absent ≠ false. */
  generated?: true;
  generatedBy?: string;
  /** Repo-relative path of the source contract, when known. */
  sourceContract?: string;
  /**
   * Classification coverage and its attribution. Omit when no source files
   * were walked (contract / IaC projects); absent is not "0% covered".
   */
  coverage?: ArchitectureCoverage;
  /**
   * Unclassified source grouped by directory, sorted by count desc then path.
   * Cap 40. Omit when none (absent ≠ []).
   */
  unclassifiedFolders?: ArchitectureUnclassifiedFolder[];
  /** Present only when the unclassified-folder sample dropped directories. */
  unclassifiedFoldersCapped?: true;
  /** Placeholder — do not emit until declared-vs-observed lands. */
  declared?: ArchitectureDeclared;
  /** Placeholder — do not emit until declared-vs-observed lands. */
  observed?: ArchitectureObserved;
}

export interface GodFile {
  path: string;
  lines: number;
  functionCount: number;
  averageComplexity: number;
}

export interface CodeQualityResult {
  filesAnalyzed: number;
  functionsAnalyzed: number;
  avgCyclomaticComplexity: number;
  avgFunctionLength: number;
  maxNestingDepth: number;
  godFiles: GodFile[];
  circularDependencies: number;
  deadCodePercent: number;
}

/**
 * Which scanner produced a {@link DatabaseModel}. Models are never merged or
 * deduped by name *across* sources — a `users` table found in a raw SQL
 * migration and a `User` Prisma model are not assumed to be the same thing,
 * even when their names coincide. Each source keeps its own dedup pass.
 */
export type DatabaseModelSource = 'prisma' | 'sql-migration' | 'sqlproj' | 'drizzle' | 'typeorm';

/** A single field/column on a {@link DatabaseModel}. Never carries attribute
 * *values* (e.g. Prisma's `@default(...)`, a SQL `DEFAULT ...` value, or a
 * decorator's non-name arguments) — only structural facts. */
export interface DatabaseField {
  name: string;
  /** Base type name/keyword as detected by the source parser, e.g. `String`,
   *  `Post` (Prisma), `VARCHAR(255)` (SQL), `text` (Drizzle builder name), or
   *  the declared TS type (TypeORM). Best-effort, never evaluated. */
  type: string;
  /** True when the field type is a list/array (or a `*ToMany` relation). */
  isList: boolean;
  /** True when the field type is optional/nullable. */
  isOptional: boolean;
  /** True when the type is another model/table, or an explicit relation
   *  annotation/decorator/`REFERENCES` clause is present. */
  isRelation: boolean;
  /** True when the field is (part of) the primary key. */
  isId: boolean;
  /** True when the field carries a uniqueness constraint. */
  isUnique: boolean;
}

/** A database model — a Prisma `model` block, a SQL `CREATE TABLE`, a Drizzle
 * `pgTable`/`mysqlTable`/`sqliteTable` call, or a TypeORM `@Entity` class. */
export interface DatabaseModel {
  name: string;
  fields: DatabaseField[];
  /** Which scanner produced this model — see {@link DatabaseModelSource}. */
  source: DatabaseModelSource;
  /** File(s) (relative to rootDir) this model was extracted from. */
  files: string[];
}

/** A Prisma `enum` block. */
export interface DatabaseEnum {
  name: string;
  values: string[];
}

/** Per-project breakdown of database-schema files/models/enums, across all sources. */
export interface DatabaseSchemaProjectSummary {
  /** Project path (relative to rootDir), matching `ProjectScan.path`. */
  project: string;
  /** Schema/migration/entity files attributed to this project, relative to rootDir. */
  filesScanned: string[];
  /** Model names defined within this project's files (any source). */
  models: string[];
  /** Enum names defined within this project's files (Prisma only). */
  enums: string[];
}

/**
 * Structured, deterministic database-schema scan result, merged across all
 * supported sources (Prisma, raw SQL migrations, SQL Server database
 * projects, Drizzle, TypeORM). Only structural facts — model/table names,
 * field/column names/types, relation/list/optional/id/unique flags, and enum
 * names/values. Never a raw source line, connection string, or credential —
 * see the doc comment at the top of `advanced-analysis.ts` and
 * `scanners/database-schema.ts` (in the public CLI package) for why.
 */
export interface DatabaseSchemaResult {
  /** Datasource providers detected (e.g. `postgresql`, `mysql`, `sqlite`). Never includes the `url` value. */
  providers: string[];
  models: DatabaseModel[];
  enums: DatabaseEnum[];
  /** All schema/migration/entity files scanned (any source), relative to rootDir. */
  filesScanned: string[];
  /** Per-project breakdown. */
  projects: DatabaseSchemaProjectSummary[];
}

export interface UiPurposeEvidenceItem {
  kind: 'route' | 'nav' | 'title' | 'heading' | 'cta' | 'copy' | 'dependency' | 'feature_flag';
  value: string;
  file: string;
  weight: number;
}

/** Compacted UI evidence for LLM inference - reduces token usage by ~80-90% */
export interface CompactUiPurpose {
  /** Top unique samples per category (typically ~40-60 items) */
  samples: Array<{ kind: string; value: string; category: string }>;
  /** Count of evidence items per semantic category */
  categoryCounts: Record<string, number>;
  /** Total evidence count before compaction */
  originalCount: number;
  /** High-signal dependencies (stripe, auth0, etc.) */
  dependencies: string[];
  /** Deduplicated route patterns */
  routes: string[];
  /** Detected UI frameworks (nextjs, react, vue, etc.) */
  detectedFrameworks: string[];
}

export interface UiPurposeResult {
  enabled: boolean;
  detectedFrameworks: string[];
  evidenceCount: number;
  capped: boolean;
  topEvidence: UiPurposeEvidenceItem[];
  unknownSignals: string[];
}

export interface RuntimeConfigurationResult {
  environmentVariables: string[];
  featureFlags: string[];
  hiddenConfigFiles: string[];
  dotEnvFiles: string[];
  secretsInjectionPaths: string[];
  containerEntrypoints: string[];
  startupArguments: string[];
  jvmFlags: string[];
  threadPoolSettings: string[];
}

export interface DatabaseTechnology {
  kind: 'sql' | 'nosql';
  brand: string;
  version: string | null;
  evidence: string;
}

export interface DataStoresResult {
  databaseTechnologies: DatabaseTechnology[];
  connectionStrings: string[];
  connectionPoolSettings: string[];
  replicationSettings: string[];
  readReplicaSettings: string[];
  failoverSettings: string[];
  collationAndEncoding: string[];
  queryTimeoutDefaults: string[];
  manualIndexes: string[];
  tables: string[];
  views: string[];
  storedProcedures: string[];
  triggers: string[];
  rowLevelSecurityPolicies: string[];
  otherServices: string[];
}

export interface OpenApiSpecification {
  path: string;
  format: 'json' | 'yaml' | 'yml';
  version: string | null;
  title: string | null;
  endpointCount: number | null;
}

export interface ApiIntegration {
  provider: string;
  endpoint: string;
  version: string | null;
  parameters: string[];
  configOptions: string[];
  authHints: string[];
  files: string[];
}

export interface ApiSurfaceResult {
  integrations: ApiIntegration[];
  openApiSpecifications: OpenApiSpecification[];
  webhookUrls: string[];
  callbackEndpoints: string[];
  apiVersionPins: string[];
  tokenExpirationPolicies: string[];
  rateLimitOverrides: string[];
  customHeaders: string[];
  corsPolicies: string[];
  oauthScopes: string[];
  apiTokens: string[];
}

export interface OperationalResilienceResult {
  implicitTimeouts: string[];
  defaultPaginationSize: string[];
  implicitRetryLogic: string[];
  defaultLocale: string[];
  defaultCurrency: string[];
  implicitTimezone: string[];
  defaultCharacterEncoding: string[];
  sessionStores: string[];
  distributedLocks: string[];
  jobSchedulers: string[];
  idempotencyKeys: string[];
  rateLimitingCounters: string[];
  circuitBreakerState: string[];
  abTestToggles: string[];
  regionalEnablementRules: string[];
  betaAccessGroups: string[];
  licensingEnforcementLogic: string[];
  killSwitches: string[];
  connectorRetryLogic: string[];
  apiPollingIntervals: string[];
  fieldMappings: string[];
  schemaRegistryRules: string[];
  deadLetterQueueBehavior: string[];
  dataMaskingRules: string[];
  transformationLogic: string[];
  timezoneHandling: string[];
  encryptionSettings: string[];
  hardcodedSecretSignals: string[];
}

export interface AssetBrandingResult {
  faviconFiles: Array<{ path: string; base64: string }>;
  productLogos: string[];
}

export interface OssGovernanceResult {
  directDependencies: number;
  transitiveDependencies: number;
  knownVulnerabilities: string[];
  licenseRisks: string[];
}

// ── Standards matching (purpose -> recommended standards) ──

/** Inferred high-level purpose of a project, used to match standards. */
export interface ProjectPurpose {
  project: string;
  /** Coarse purpose category, e.g. 'api', 'web-app', 'library', 'cli', 'data', 'ml', 'infra'. */
  category: string;
  /** 0–1 confidence in the inference. */
  confidence: number;
  /** Human-readable signals that drove the inference. */
  signals: string[];
}

/** A standard recommended for a scanned repository. */
export interface RecommendedStandard {
  slug: string;
  name: string;
  category: string;
  /** Why it was recommended (matched purpose/domain/framework). */
  reason: string;
  /** Project purpose categories this standard applies to. */
  matchedProjectTypes: string[];
  /** Compliance frameworks this standard supports. */
  frameworks: string[];
  complianceRelevant: boolean;
  officialUrl: string | null;
}

/** Coverage of a compliance framework by the recommended standard set. */
export interface FrameworkCoverage {
  id: string;
  name: string;
  recommendedMembers: number;
  totalMembers: number;
}

/** Output of the offline purpose->standards matcher (artifact.extended.standards). */
export interface StandardsRecommendations {
  projectPurposes: ProjectPurpose[];
  recommended: RecommendedStandard[];
  frameworks: FrameworkCoverage[];
}

// ── External Surface Inventory (vg-surfaces/1.0) ──
//
// The surfaces a repo talks to *outside its lockfile*: vendor APIs, AI models
// (provider + id), MCP servers and their commands, and other third-party SaaS.
// Detection is static and offline-first; freshness against what the vendor
// ships today is an enrichment layer that may honestly answer "unknown".
//
// These are the open TYPES only. The mapping from an observed package, host,
// env-key name or model id to the vendor behind it is curated data compiled
// into the optional relevance module, not a table in this package.

export type SurfaceKind = 'api' | 'model' | 'mcp' | 'saas';

export type SurfaceCategory =
  | 'ai'
  | 'mcp'
  | 'payment'
  | 'auth'
  | 'email'
  | 'cloud'
  | 'databases'
  | 'messaging'
  | 'observability'
  | 'crm'
  | 'storage'
  | 'search'
  | 'other';

/** What evidence produced a surface, lowest detection rank first. */
export type DetectionSignal =
  | 'sdk-package'
  | 'env-key'
  | 'http-host'
  | 'iac-resource'
  | 'sdk-import'
  | 'model-literal'
  | 'agent-config'
  | 'mcp-config';

/**
 * How the detected id compares to what the vendor ships today. `unknown` is a
 * first-class answer, not a failure: it means the catalog does not cover this
 * surface, and is always preferred to a guessed `behind`.
 */
export type FreshnessStatus = 'current' | 'behind' | 'deprecated' | 'retired' | 'unknown';

/**
 * Where the vendor catalog behind a freshness verdict came from.
 *
 * Only `module` in practice: the catalog is compiled into the relevance module
 * and the CLI makes no network call for it, so a scan is identical online,
 * offline and air-gapped. `none` means no module was loaded and nothing was
 * compared. The old `live`/`cache`/`manifest` values are gone with the fetch
 * path they described.
 */
export type CatalogSource = 'module' | 'none';

export interface SurfaceEvidence {
  signal: DetectionSignal;
  /** Repo-relative POSIX path. */
  file: string;
  span?: { start: number; end: number };
  /** At most 80 characters, secret-redacted. Never a credential value. */
  snippet?: string;
  /** 0–1 confidence in this single piece of evidence. */
  confidence: number;
}

export interface SurfaceProvider {
  /** Canonical slug, e.g. `openai`, `stripe`. */
  id: string;
  displayName: string;
  /** Resolves through the dashboard's product-icon map. No pixels in the artifact. */
  iconId: string;
  category: SurfaceCategory;
  homepage?: string;
}

export interface SurfaceFreshness {
  status: FreshnessStatus;
  /** The model id or API version as found in the repo. */
  detected: string | null;
  /** The vendor's current id/version — `null` when the catalog is silent. */
  latest: string | null;
  /** ISO date the `latest` knowledge is good as of. */
  latestAt?: string;
  /** Current flagships or supported versions to move to. */
  alternatives: string[];
  catalogSource: CatalogSource;
  catalogGeneratedAt?: string;
}

export interface ExternalSurface {
  /** Content hash of `kind|provider.id|detectedId` — stable across runs. */
  id: string;
  kind: SurfaceKind;
  provider: SurfaceProvider;
  /** `gpt-4o-mini` | `2024-04-10` | `@modelcontextprotocol/server-github`. */
  detectedId: string;
  displayName: string;
  /** SDK or protocol version when known; `null` when not detected. */
  version?: string | null;
  freshness: SurfaceFreshness;
  confidence: 'high' | 'medium' | 'low';
  /** Sorted by (file, span.start, signal). */
  evidence: SurfaceEvidence[];
  callSites: number;
  /** Project paths within the scan, sorted. */
  projects: string[];
  /** Collapsed raw ids, e.g. the dated variants of one model family. */
  aliases?: string[];
  metadata?: {
    hosts?: string[];
    /** Environment variable NAMES only — never values. */
    envKeys?: string[];
    packages?: string[];
    sdkPackage?: string;
    sdkVersion?: string | null;
    mcpCommand?: string;
    mcpArgs?: string[];
    mcpTools?: string[];
    transport?: 'stdio' | 'sse' | 'http';
    /** Host only — never a URL carrying query tokens. */
    mcpUrlHost?: string;
  };
}

export interface SurfaceInventory {
  schema: 'vg-surfaces/1.0';
  /** The only nondeterministic field; pin it in fixtures. */
  generatedAt: string;
  catalog: {
    source: CatalogSource;
    generatedAt?: string;
    version?: string;
    /** True when the catalog's knowledge is more than 7 days old. */
    stale: boolean;
  };
  counts: {
    providers: number;
    apis: number;
    models: number;
    mcpServers: number;
    saas: number;
    behind: number;
    deprecated: number;
    retired: number;
    unknown: number;
  };
  /** Sorted by (kind, provider.id, detectedId). */
  surfaces: ExternalSurface[];
  /**
   * External hosts no catalogued provider claims, deduped and capped at 50.
   * Counted rather than classified — naming a vendor we cannot identify would
   * be a guess, and an unbounded list would let a link-heavy repo inflate the
   * artifact.
   */
  unknownHosts: string[];
}

export interface ExtendedScanResults {
  platformMatrix?: PlatformMatrixResult;
  dependencyRisk?: DependencyRiskResult;
  dependencyGraph?: DependencyGraphResult;
  toolingInventory?: ToolingInventoryResult;
  buildDeploy?: BuildDeployResult;
  tsModernity?: TsModernityResult;
  breakingChangeExposure?: BreakingChangeExposureResult;
  fileHotspots?: FileHotspotsResult;
  securityPosture?: SecurityPostureResult;
  serviceDependencies?: ServiceDependenciesResult;
  architecture?: ArchitectureResult;
  codeQuality?: CodeQualityResult;
  databaseSchema?: DatabaseSchemaResult;
  uiPurpose?: UiPurposeResult;
  runtimeConfiguration?: RuntimeConfigurationResult;
  dataStores?: DataStoresResult;
  apiSurface?: ApiSurfaceResult;
  operationalResilience?: OperationalResilienceResult;
  assetBranding?: AssetBrandingResult;
  ossGovernance?: OssGovernanceResult;
  /** Recommended standards/best-practices matched to the repo's detected purpose (offline). */
  standards?: StandardsRecommendations;
  /**
   * Known-vulnerability findings for installed package versions. Populated only
   * when vulnerability scanning is opted in (`--vulns`, online via OSV) or when
   * an offline package-version manifest carries advisory data. Absent otherwise —
   * never fabricated, so "no field" means "not scanned", not "no vulnerabilities".
   */
  vulnerabilities?: VulnerabilityScanResult;
  /**
   * Provenance of the Runtime Catalog used to compute runtime currency and EOL —
   * where it was resolved from (live API, local cache, offline manifest, or the
   * bundled snapshot) and when it was generated. Surfaced as a freshness/
   * confidence signal.
   */
  runtimeCatalogInfo?: RuntimeCatalogInfo;
  /**
   * The external surfaces the scanned code talks to — vendor APIs, AI models,
   * MCP servers and third-party SaaS — with an honest comparison against what
   * each vendor ships today.
   *
   * Additive: `serviceDependencies` stays populated and unchanged, and a
   * dashboard that does not know this field simply ignores it. Present but
   * empty means "we looked and found none"; absent means the scanner did not
   * run (an older CLI, or a max-privacy scan).
   */
  surfaceInventory?: SurfaceInventory;
  /**
   * Security-pack findings evaluated by the Architecture module over the
   * host-built fact document (`vg scan --iac`). Absent means no pack ran — the
   * module was not installed, or no pack was requested. Never fabricated: an
   * empty `findings` array only ever comes from the module itself, so "no
   * field" reads as "not evaluated", not "nothing found". Nothing here enters
   * `graph.json` or any hashed payload.
   */
  security?: SecuritySection;
}

// ── Security packs (`vg scan --iac`, docs/CLI-SECURITY-PACKS-PLAN.md §2.3) ──

/** Severity as stamped by the pack; never derived from a rank. */
export type SecuritySeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

/**
 * One finding from a security pack. Produced by the Architecture module and
 * passed through by the host after sanitisation — the host never contains a
 * rule. `id` is content-addressed by the module (pack, rule, address, node
 * and the attributes the rule read), so it survives a move of the block and
 * changes only when the evaluated attribute changes.
 */
export interface SecurityFinding {
  /** 32 lowercase hex characters. */
  id: string;
  /** Pack id, e.g. `iac-cis-v1`. */
  pack: string;
  /** Version of the pack that produced the finding. */
  packVersion: string;
  /** Rule id within the pack, e.g. `aws-s3-public`. */
  rule: string;
  severity: SecuritySeverity;
  /** Templated from the rule, the address and safe scalars — never a secret value. */
  message: string;
  /** Repo-relative path, forward slashes. */
  path: string;
  /** 1-based line; evidence only, never part of the id. */
  line?: number;
  /** Identity within the file (`aws_s3_bucket.logs`, `default/Deployment/api`). */
  address?: string;
  /** Graph node id (32 hex) when the fact was bound to the code map. */
  node?: string;
  owasp?: string[];
  cwe?: string[];
  cis?: string[];
}

/** The `extended.security` section — the module's `vg.security.v1` result after sanitisation. */
export interface SecuritySection {
  schema: 'vg.security.v1';
  /** Module engine stamp, e.g. `haile-fast/2026.903.5`. */
  engine: string;
  /** Requested pack → its version, or `unavailable` when the installed module does not carry it. */
  packs: Record<string, string>;
  facts: { received: number; evaluated: number; rejected: number };
  /** Facts the module dropped, by input index, with a fixed reason string. */
  rejected?: Array<{ index: number; reason: string }>;
  /** Sorted by (path, line, address, rule, id). */
  findings: SecurityFinding[];
}

/** Confidence/freshness disclosure for the Runtime Catalog used in a scan. */
export interface RuntimeCatalogInfo {
  /** ISO timestamp the catalog was generated by endoflife.date. */
  generatedAt: string;
  /** Where the catalog was resolved from. */
  source: 'cache' | 'api' | 'manifest' | 'bundled';
  /** True when the catalog is older than the freshness threshold (soft warning). */
  stale: boolean;
}
