# Changelog

All notable changes to the Vibgrate CLI are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

This project versions its public releases using a date-based (CalVer)
`YYYY.MDD.PATCH` scheme for published builds, while honoring
[Semantic Versioning](https://semver.org/) intent for compatibility: breaking
changes are called out explicitly in release notes, and patch releases are
backward compatible.

## [Unreleased]

### Added

- **`vg scan` reads a Maven child's missing versions from its parent POM, so `vg sbom export` includes those dependencies.** A `<dependency>` with no `<version>` gets the version that the nearest POM in its `<parent>` chain manages in `<dependencyManagement>`. Parents are found through `<relativePath>`, `../pom.xml` by default, inside the scanned directory, and must match the child's `<parent>` coordinates. Nothing is fetched from Maven Central. A coordinate that the child POM gives a version anywhere keeps its row. Managed `${…}` values use the child's properties, and the managed `<scope>` applies when the child sets none. An imported BOM and a parent's `<profiles>` block are not read. `vg build` is unchanged (#720).

- **`vg scan` links Elixir umbrella apps and path dependencies.** An app that
  depends on a sibling with `in_umbrella: true` records that sibling when both
  Mix projects are in the scan. The sibling directory is the umbrella
  `apps_path`, which defaults to `apps`. A `path:` dependency records the Mix
  project it points at when that project is in the scan. The path is relative
  to the scanned directory. These links are project references. They are not
  Hex rows, and they do not change drift counts.

### Fixed

- **`vg scan` keeps the trailing zero in Maven and NuGet versions such as `1.10` and `2.0`.** A `<version>` in a `pom.xml`, and a `<Version>` or `<VersionOverride>` element in a .NET project file or `Directory.Packages.props`, was read as a number, so `1.10` became `1.1`. The scan row and the SBOM then named another release, and for Maven, `--vulns` checked that other release. `currentSpec` is now the text in the file. A Java version such as `11.0.22` now also finds its end-of-life date.

- **`vg scan` reports a .NET runtime inherited from `Directory.Build.props`.** A project that sets neither `TargetFramework` nor `TargetFrameworks` takes them from the nearest `Directory.Build.props` between that project and the scanned directory. A value in the project file wins. A value that contains `$(`, such as `$(DefaultTfm)`, is not reported as a runtime (#627).

- **`vg scan` reads OpenTofu `.tofu` files for provider and module drift.** `required_providers`, `required_version`, and registry `module` blocks in a `.tofu` file are scored, including a tree that has no `.tf` file. When `x.tf` and `x.tofu` are in the same directory, only `x.tofu` is read. A `.tf` file with no `.tofu` sibling is unchanged. The file list used when there is no file index also includes `terraform.tf` and the `.tofu` names of the usual root files (#622).

- **`vg scan` and `vg sbom export` include NuGet packages pinned in `Directory.Packages.props`.** A `<PackageReference>` with no `Version` takes the matching `<PackageVersion>` from the nearest `Directory.Packages.props` between the project and the scanned directory. The package id matches without regard to letter case. `VersionOverride` on the reference wins. A reference whose version cannot be resolved stays in the scan and the SBOM with version `unknown`.

- **A blank `.gitignore` line no longer hides lockfiles.** `vg build` and
  `vg scan` already skipped empty and whitespace-only exclude patterns and
  blank ignore lines while discovering source. The lockfile check read
  `.gitignore` raw, so a carriage return that was not part of a CRLF pair —
  including a file that contains only `\r`, or a real rule followed by a bare
  `\r` — was compiled as a pattern that matches every path. Lockfiles were
  then skipped and a truncated lockfile did not fail the command. Those lines
  are dropped. A real pattern next to a blank one still applies.

- **`vg scan` reads every Dockerfile and Compose file in a directory.**
  `Containerfile`, `Dockerfile.<suffix>`, and `<name>.Dockerfile` are Dockerfiles.
  `docker-compose.yml` / `.yaml`, `compose.yml` / `.yaml`, and
  `docker-compose.<name>.yml` / `.yaml` and `compose.<name>.yml` / `.yaml`
  overrides are Compose files. A directory that has more than one is parsed
  in full. Image rows stay deduplicated on name and tag (#580).

- **`vg scan` expands PEP 735 `{include-group}` entries in `[dependency-groups]`.**
  An include pulls in that group's requirements from the same `pyproject.toml`.
  Group names are normalised (lowercase; runs of `-`, `_`, and `.` collapse to
  `-`), so `Dev_Tools` and `dev-tools` are one group. An include cycle stops
  at the repeated group and writes one warning. Production and optional
  section precedence is unchanged.

- **`vg scan` reads Elixir keyword options in `mix.exs`.** A dependency tuple with a keyword list of any length is a scan row, including a tuple written across multiple lines. `only: :dev`, `only: :test`, and a list whose every environment is `:dev` or `:test` are section `devDependencies`. `only: [:dev, :prod]` stays a production dependency. `optional: true` is section `optionalDependencies`, and a development `only:` wins when both are set. `optional: false` stays section `dependencies`. A `git:`, `github:`, `path:`, or `in_umbrella:` dependency is still skipped. Development rows are not looked up on Hex and do not change drift age buckets.

- **`vg sbom export` marks .NET `PrivateAssets="all"` package references as development dependencies.** A `<PackageReference>` whose `PrivateAssets` attribute or child element is `all` (trimmed, any letter case) is stored as section `devDependencies`. CycloneDX component `scope` is `excluded`, and SPDX writes `DEV_DEPENDENCY_OF`. Any other value, including `compile`, and a reference with no `PrivateAssets`, stays section `dependencies`. The same package referenced again in that project without `PrivateAssets=all` stays a production dependency, and the production reference supplies the version. `vibgrate:scope` stays `direct`.

- **`vg sbom export` marks Cargo dev and build crates as development dependencies.** A crate declared only in `Cargo.toml` `[dev-dependencies]`, `[build-dependencies]`, or a `[target.<spec>.dev-dependencies]` or `[target.<spec>.build-dependencies]` table is stored as section `devDependencies`. CycloneDX component `scope` is `excluded`, and SPDX writes `DEV_DEPENDENCY_OF`. `vibgrate:scope` stays `direct`. `[target.<spec>.dependencies]` maps to `[dependencies]`, including `optional = true`. The target spec may be a single-quoted cfg, a double-quoted cfg with an escaped quote, or a bare triple. A crate that is also in a production table stays a production row, and that production declaration supplies the version. `[dependencies]` wins over a target production table. `[dev-dependencies]` wins over `[build-dependencies]`. Production drift buckets do not include dev or build crates.

- **`vg sbom export` marks Pipfile dev packages and dev requirements files as development dependencies.**
  A package declared only in `Pipfile` `[dev-packages]`, or only in a requirements
  file whose base name has a `dev` or `test` segment (`requirements-dev.txt`,
  `requirements_dev.txt`, `requirements-test.txt`, `dev-requirements.txt`), is
  stored as section `devDependencies`. CycloneDX component `scope` is `excluded`,
  and SPDX writes `DEV_DEPENDENCY_OF`. `vibgrate:scope` stays `direct`.
  `[packages]` and `requirements.txt` stay production rows. A package that is
  also in a production manifest row stays a production row, and that production
  declaration supplies the spec, whichever file is read first.

- **`vg scan` reads `dev-requirements.txt`.** Python requirements-file discovery
  and parsing now use the same filename check, so dependencies declared only in
  `dev-requirements.txt` are included in the scan (#523).

- **`vg sbom export` marks Python dependency groups as development dependencies.**
  A package declared only in `pyproject.toml` `[dependency-groups]`,
  `[tool.poetry.group.<name>.dependencies]`, or the legacy
  `[tool.poetry.dev-dependencies]` table is stored as section
  `devDependencies`. CycloneDX component `scope` is `excluded`, and SPDX
  writes `DEV_DEPENDENCY_OF`. `vibgrate:scope` stays `direct`. A package that
  is also in `[project] dependencies` or a required
  `[tool.poetry.dependencies]` entry stays a production row. A package in a
  dev group and an optional extra, with no production row, stays a
  development row. A `{include-group = "..."}` entry expands to that group's
  requirements. The `python` key is still not a dependency.
- **`vg sbom export` marks Gradle test configurations as development dependencies.** A `testImplementation`, `testRuntimeOnly`, or `testCompileOnly` dependency in `build.gradle` or `build.gradle.kts` is stored as section `devDependencies`. CycloneDX component `scope` is `excluded`, and SPDX writes `DEV_DEPENDENCY_OF`. `implementation`, `api`, `compileOnly`, `runtimeOnly`, and `platform` stay section `dependencies`. A coordinate declared on a production configuration and a test configuration stays a production dependency, and the production declaration supplies the version. `vibgrate:scope` stays `direct`.

- **`vg scan --vulns` JSON keeps one finding when CVE, GHSA, and OSV ids are aliases.** Linked ids, including a chain through a third id, collapse to one group. The group id is the lowest CVE in the group, or the lowest advisory id when there is no CVE. A single advisory keeps its own id. Alias lists are sorted, and the same tree with the same `--package-manifest` writes the same group on every run. SARIF still writes one result per advisory id.

- **`vg why`, `vg bisect` and `vg scan --vulns` attribution read the version history of Hex packages.** `mix.lock` is read the way Mix writes it, `"plug": {:hex, :plug, "1.16.1", ...}`, and the older `"plug" => {...}` form is still read. Before, the Hex history was always empty (#745).

### Changed

- **The CLI requires Node.js 24 or later.** Node.js 22 is no longer supported.

- **`vg sbom export` marks development and optional dependencies.** A scanned
  `devDependencies` row sets CycloneDX component `scope` to `excluded` and
  writes an SPDX `DEV_DEPENDENCY_OF` relationship. A scanned
  `optionalDependencies` row sets `scope` to `optional` and writes
  `OPTIONAL_DEPENDENCY_OF`. `vibgrate:scope` stays `direct` or `transitive`.
  Production, peer, and lockfile-only rows omit component `scope`.

- **The SBOM export section links the dependency-scope page.** The `vg sbom`
  discussion in `DOCS.md` points at `docs/sbom-dependency-scope.md` for how
  `direct` and `transitive` differ from production, development, optional, and
  peer, and for the CycloneDX and SPDX fields the export leaves out.

- **`vg review --base` documents where the policy is loaded from.** The docs
  and the `--base` help text say the review policy and `.vibgrate/review`
  packs are read from that ref, that a base with no policy uses the standard
  defaults, and that a local review without `--base` uses the committed `HEAD`
  copy (or the files on disk when git has no committed copy).

- **Disagreeing `driftBudget` values are named.** When more than one YAML or
  JSON config file sets `driftBudget` and the values differ, `vg` prints one
  stderr warning and `vg doctor` repeats it. The warning names each file, the
  `driftBudget` value in that file, and which file is the config in use. The
  first file in the lookup order wins. The others are not read.

- **`vg build` and `vg scan` do not follow symlinks, and they say so.** A
  directory symlink is not entered, so a link to its parent cannot hang the
  walk, and a file symlink is not read. When any are skipped, one stderr
  notice lists the count and the first few root-relative paths. Nothing is
  printed when there are none. Output files, the exit code, and JSON on
  stdout stay the same.

### Added

- **`vg scan --summary-out` includes the drift budget verdict.** The JSON
  summary adds `driftBudget` (`source`, `mode`, `withinBudget`, `blocking`,
  `rules`), or `null` when no budget is set. A budget from `--drift-budget`
  or `--drift-worsening` is marked `source: "flags"`. An unmeasured DriftScore
  stays `null` and is not treated as 0. The file is still written before a
  gate exits.

- **HTML reports can hide findings that have no known fix.**
  `vg report --format html` includes an unchecked **Fix available only**
  checkbox. Checking it hides table rows that do not name a fixed version
  already stored on the scan artifact. The file bytes do not change with
  that choice, summary counts stay complete, and the report still does not
  contact a registry.

- **Drift baselines and CI gating are documented.** `vg baseline` runs a full
  scan and overwrites `.vibgrate/baseline.json`. There is no `create` or
  `update` subcommand. The same section covers `--drift-budget` and
  `--drift-worsening` (exit `2` when a gate fails), an unmeasured score, how
  baseline suppressions are recorded, and what to commit.

- **`vg build --attest` and `vg build --verify` are documented.** The docs
  cover the DSSE in-toto statement written to
  `.vibgrate/attestation.intoto.jsonl`, the Ed25519 key
  (`--attest-key`, `VG_ATTEST_KEY`, or `.vibgrate/attest-key.pem`), what
  `--verify` checks against the map on disk, and the exact text each failure
  prints. There is no `vg attest-actions` command. `vg attest` and `vg verify`
  are retired names for those flags.

### Fixed

- **`vg sbom export` marks Maven test and optional dependencies.** A `pom.xml`
  dependency with `<scope>test</scope>` is stored as section `devDependencies`.
  CycloneDX component `scope` is `excluded`, and SPDX writes
  `DEV_DEPENDENCY_OF`. `<optional>true</optional>` is stored as section
  `optionalDependencies`. CycloneDX component `scope` is `optional`, and SPDX
  writes `OPTIONAL_DEPENDENCY_OF`. Test scope wins when the same dependency is
  also optional. `compile`, `runtime`, `provided`, `system`, a missing scope,
  and `<optional>false</optional>` stay section `dependencies`.
  `vibgrate:scope` stays `direct`.

- **`vg sbom export` marks a PEP 621 optional extra.** A package under
  `pyproject.toml` `[project.optional-dependencies]` is stored as section
  `optionalDependencies`. CycloneDX component `scope` is `optional`, and SPDX
  writes `OPTIONAL_DEPENDENCY_OF`. A `[project] dependencies` package still
  omits component `scope`. A name listed in both is stored once, as
  `optionalDependencies`. An extra whose name is `dev` is still this section.

- **`vg sbom export` marks an optional Poetry dependency.** A
  `[tool.poetry.dependencies]` inline table with `optional = true` is stored
  as section `optionalDependencies`. CycloneDX component `scope` is
  `optional`, and SPDX writes `OPTIONAL_DEPENDENCY_OF`. A required dependency
  in the same table still omits component `scope`. `vibgrate:scope` stays
  `direct`. The `python` key is still not a dependency.

- **`vg sbom export` marks an optional Cargo crate.** A `[dependencies]`
  entry with `optional = true` is stored as section `optionalDependencies`.
  CycloneDX component `scope` is `optional`, and SPDX writes
  `OPTIONAL_DEPENDENCY_OF`. A required crate still omits component `scope`.
  `vibgrate:scope` stays `direct`. An `optional = true` entry under
  `[dev-dependencies]` or `[build-dependencies]` stays a development row, not
  an optional row.

- **`vg report --format html` does not turn a skipped security pack into a
  row of zeros.** A DriftScore that was not measured stays `n/a`. A security
  section whose packs are all `unavailable`, and which has no findings, stays
  "Not scanned". A measured `0`, and a pack that ran and found nothing, still
  show `0`.

- **`vg serve --review` rejects a document id that is not `rd_` plus 12 hex
  digits before it opens a file.** The error says `not a review document id`.
  A pin whose path is absolute or contains `..` is still refused, and nothing
  is saved.

- **`vg evidence release` keeps SBOM components that have no package URL and no CPE.**
  Vendored code, a file, firmware, and a machine-learning model stay in the
  frozen manifest when they have a name, a version, and a type. A component
  that cannot be identified is skipped, and the command prints one warning
  for that file. A nested document is read up to a fixed component count and
  depth, including a cycle, and the same file produces the same components.

- **`vg scan --format json` lists findings in a stable order.** The same tree
  produces the same findings array: path, then rule id, then advisory id, then
  package URL. Alias lists are sorted. The text report still prints errors,
  then warnings, then notes.

- **Identical parse warnings on a large tree are one stderr line.** When the same warning code and the same reason apply to many files, `vg build` and `vg scan` print the count and up to five repo-relative sample paths. `vg build --json` still lists every file. Scan JSON and SARIF still list every degradation, in a stable order.

- **Interrupted writes no longer leave a truncated artifact.** Graph, baseline,
  scan and report outputs, SBOM exports, and the other files `vg` writes under
  `.vibgrate/` (and files you name with `--out`) are written to a temporary
  file in the same directory and renamed into place. A killed run leaves the
  previous file intact and parseable. The next run removes leftover
  temporary files in that directory, and only those, in sorted order.
  A failed write names the file, why it failed, and to check the path,
  permissions, and free disk space, then re-run. Successful output bytes are
  unchanged.

- **Workspace imports of a duplicated package name stay on one directory.** When two workspace manifests declare the same bare name, `vg build` resolves that name to the copy with the smallest content key: repo-relative path, then name, then the version string. A later path does not win because the directory walk reached it last, and a higher version does not override a smaller path. Dependency edges in `graph.json` for that import stay put across runs.

- **`vg evidence verify` reports a truncated or unreadable bundle as an error.**
  A bundle whose envelope or `result.json` is cut off, is not JSON, or is not
  an evidence document this version can read exits 1. The message says what
  failed and how to restore the bundle. It does not print a stack or the
  file's contents. A readable bundle still reports `verified`, `unverified`,
  or `failed`.

- **`vg evidence release` rejects an invalid SPDX or CycloneDX SBOM.** A
  `--from` file that is truncated, not valid JSON, or missing a required
  field exits `1`. The message names the file and the expected format, and
  says to regenerate the SBOM. It does not include the document or a home
  directory. A component or package missing `name` fails the command instead
  of being dropped. The same check applies to an SBOM attached to an image.

- **Interrupted or failed `vg build` and `vg scan` stop their parse workers.**
  Ctrl-C, a worker failure, and a normal finish all shut the parse pool down,
  so Node workers are not left running afterwards. A worker that fails still
  prints what happened and how to re-run (`--jobs 1` or `--exclude`).

- **`vg build` and `vg scan` name a file when its parse fails.** A supported-language file the parser cannot read produces a warning with the file path, the language, and what to do next: correct the file or exclude the path. The map continues without that file's symbols. The same tree prints the same warning. The warning does not include a stack trace.

- **A root `package.json` with no `name`, no `version`, or neither no longer stops `vg build`, `vg scan`, or `vg sbom export`.** The root component name falls back to the directory name. A missing version is omitted. Each command prints one `VG_WARN_ROOT_PACKAGE_IDENTITY` warning, and dependencies are still resolved. The fallback does not use an absolute path.

- **`vg scan --format json` and `vg sbom export` keep SemVer build metadata.**
  A lockfile or manifest version such as `1.2.3+build.7` is recorded with
  the `+` suffix. A Go `v2.0.0+incompatible` require is recorded as
  `2.0.0+incompatible` in scan JSON (the leading `v` is still dropped) and
  as `v2.0.0+incompatible` in the SBOM, matching `go.sum`. Range checks
  still ignore the suffix.

- **`vg build` and `vg scan` skip binary and non-UTF-8 files instead of crashing.** A file with a NUL byte, or bytes that are not UTF-8, is left out of the map and out of text parsers. One warning names the count, the first few paths, and how to ignore the files with a `.gitignore` entry or `--exclude`. The warning does not include file contents. A lockfile that is binary or not UTF-8 still stops the command, and that message does not include the file's bytes either.

- **`vg scan --format sarif` sets a content-stable fingerprint on every result.**
  `partialFingerprints["vg/finding-id/v1"]` is derived from the finding (rule,
  location, and advisory or package when those identify it), not from the scan
  time or the result order. GitHub code scanning can keep the same alert across
  runs. Message text is unchanged. Baseline suppressions and infrastructure
  findings keep the ids they already used.

- **`vg sbom export` merges multi-project lockfiles by ecosystem, name, and
  version.** The same package from two projects stays one component, and
  `vibgrate:projects` lists every project that contributed it. A sub-project
  keeps its own package URL type. When a later lockfile's dependency list is
  dropped, or a project type has no known ecosystem and is recorded as npm,
  the component carries `vibgrate:mergeWarning` and the command prints that
  warning.

- **Vulnerability lines in `vg scan` and `vg report` text name a fix only when
  the scan result already has one.** A finding with published fixed versions
  now shows `fix available` (and those versions). A finding with no fix
  metadata omits that clause. The report no longer says "no fix available"
  just because the list was empty.

### Added

- **`vg scan --junit <file>` writes a deterministic JUnit XML report.**
  CI test reporters (GitLab, Azure DevOps, Jenkins) can publish it beside
  JSON or SARIF. One testcase per drift finding, plus architecture, security,
  and drift-budget gates when those gates ran. Names and order are stable,
  and the file has no wall-clock timestamp. The process exit code is unchanged.

- **Offline `vg scan --package-manifest` is documented end to end.** The
  manifest is JSON, or a ZIP whose root contains `package-versions.json`,
  `manifest.json`, or `index.json`. `vg scan --vulns --offline
  --package-manifest ./package-versions.json` scores drift and known
  vulnerabilities from that file. A missing, unreadable, or invalid manifest
  exits 1 and does not write a scan. Offline mode does not contact package
  registries, does not query OSV, and does not upload. The same tree and the
  same manifest keep the same findings order and advisory ids.

- **`vg scan --baseline` records findings that already appear in the baseline.**
  JSON includes `baselineComparison`: whether a baseline was compared, how many
  findings matched, and each match as a rule, location, and id, sorted. The
  text report prints that count. SARIF lists the same ids as suppressions.
  Matching findings stay in the report, so a comparison does not drop them
  without a record. The DriftScore delta is unchanged.

- **`vg sbom export` now reports the full resolved dependency tree, not just
  direct manifest deps.** SBOM export previously flattened only the packages
  a project's manifest scan sees — the names typed into `package.json` (or
  `go.mod`, `build.gradle.kts`, etc.), which by design skips lockfiles so the
  code graph stays noise-free. For an SBOM that's backwards: a "per-release
  SBOM" exists to give vulnerability/supply-chain visibility across the
  *installed* dependency graph, and a project with one dependency in
  `package.json` can easily resolve to hundreds once its own dependencies'
  dependencies are counted. `vg sbom export` now also reads
  `package-lock.json` / `pnpm-lock.yaml` / `yarn.lock` from `--root` (defaults
  to the current directory) and folds every transitive package in alongside
  the direct ones, each tagged with a `vibgrate:scope` (`direct` or
  `transitive`) property so the two remain distinguishable. Pass
  `--no-transitive` to restore the old, direct-only output.

- **`vg sbom export` components now carry a purl, and CycloneDX/SPDX output
  now includes the resolved dependency graph where the lockfile supports it.**
  Two gaps remained even after transitive dependencies started being counted:
  components had no [purl](https://github.com/package-url/purl-spec) a
  vulnerability scanner could match on directly, and there was no way to tell
  which package pulled in which. Every component (direct and transitive) now
  carries a purl — `pkg:npm/<name>@<version>`, with a scoped name's `@scope`
  as its own namespace segment rather than folded into one percent-encoded
  string — as the CycloneDX `purl`/`bom-ref` and the SPDX `externalRefs`
  PACKAGE-MANAGER reference (SPDX's purl had the same scoped-name bug; fixed
  in the same pass). Where the lockfile format resolves real edges — npm
  `package-lock.json` v2/v3 today, by replaying the same nearest-`node_modules`
  lookup Node's `require` uses — the SBOM also includes the dependency graph:
  CycloneDX's top-level `dependencies` array, or SPDX `DEPENDS_ON`
  relationships. pnpm, yarn, and npm's older v1 lockfile shape still report
  every component correctly but can't yet resolve edges; for those, the graph
  section is left out entirely rather than shipping one that claims "no
  dependencies" when the truth is "not tracked".

- **Context compression reads its model facts from the scanning module.**
  Context windows, output caps, thinking/cache billing and per-1M-token list
  prices were a pair of hand-maintained tables inside the CLI, which meant a
  release every time a vendor shipped a model or changed a price — the pricing
  table still carried a "verified 2026-06" note that nothing enforced. They now
  live in one place, refreshed on a schedule, alongside the vendor catalog.

  Compression itself is unchanged and still needs no module: an id the catalog
  does not cover falls through to the same pattern inference and conservative
  128k default as before, and a price it does not carry falls to the blended
  rate. Those are the parts that stayed — they are logic, not data. The one
  rule the seam enforces is direction: a doubtful context limit is dropped
  rather than clamped, because reading a window too low only makes compression
  work harder, while reading it too high overflows the model and fails the
  request.

- **External Surface Inventory — every external service a repo talks to, in one
  place.** A scan now records the outbound APIs, AI models, MCP servers and SaaS
  it found — from dependency manifests, environment-variable *names*, config
  hosts and pinned API versions — grouped into eleven categories (AI &
  inference, MCP & agent tools, Payments, Auth / identity, Data stores,
  Messaging, Observability, Cloud / IaaS, Email / comms, Search / vectors, Other
  SaaS). `vg show surfaces` prints them from the stored scan artifact, with
  `--json`, `--category`, `--kind` and `--stale-only`; the same inventory drives
  the dashboard's tech-stack view and the External Surfaces tab in Vibgrate for
  VS Code.
- **Freshness verdicts for the models and API versions a repo pins.** A detected
  model or pinned API version is checked against the Vendor Surface Catalog and
  reads `current`, `behind`, `deprecated`, `retired` or `unverified`. Two rules
  hold everywhere: a `behind` is only ever claimed on a dated comparison against
  a vendor's current flagship, and anything the catalog does not cover reads
  `unverified` — never `current`. Retirements and deprecations come from vendor
  announcements read by a person, because a model roster cannot express one: a
  withdrawn model simply stops appearing in it, and an absence is not a
  statement. A deprecation carries the vendor's own shutdown date, so the answer
  is "stops working on 2026-10-23" rather than just "deprecated".
- **Surface scanning makes no network call.** The vendor catalog — the roster of
  what each vendor ships and the curated announcements — is compiled into the
  scanning module, so a scan returns identical verdicts online, offline and
  air-gapped, with no cache to go stale behind you and nothing to configure.
  There is no `--offline` switch for surfaces because there is nothing to turn
  off. The module's own version is the freshness signal, and a weekly job
  republishes it.
- **Detection never reads a secret.** URLs are reduced to their bare host,
  environment variables are matched on name only, and `.env` / `.env.local` are
  never opened. Nothing credential-shaped reaches the artifact.

- **Your own architecture rules: `[[overlay]]` tables in `.vibgrate/architecture.toml`
  (`vg.arch.policy.v1`).** An overlay attaches to the role and purpose the
  Architecture module discovered for a symbol, under an optional path prefix —
  never to a folder you drew. `deny` adds a finding named after your
  `team/…` or `org/…` id, `allow` drops a baked rule for one folder, `remap`
  changes a baked rule's severity. A `deny` with `severity = "hard"` fails
  `vg scan --fail-on architecture-finding` like a baked violation. An overlay
  that does not validate fails the build with every problem listed; the
  `policy` key keeps its warn-and-fall-back.
- **`vertical-v1`, a third policy pack** for vertical-slice code: a request
  handler owns its slice's reads and writes; the domain and the views must
  still stay pure. Needs an Architecture module published after the pack
  landed — an older module refuses the id and the map is judged under
  `hexagonal-v1`, which the `policy` line then says.
- **`vg build --init-policy`** writes a first draft of
  `.vibgrate/architecture.toml` from what the build classified (`layered-v1`
  when controllers, services and repositories dominate; `hexagonal-v1`
  otherwise; never `vertical-v1`), with the overlay tables as commented
  examples. It never overwrites an existing file.
- **`vg show <symbol>` prints `policy <pack>`** — plus the overlay ids, when
  any — as its own line above the boundary findings; `--json`, the LSP node
  payload and `vg show arch` carry the same `policy` and `overlays` fields.
  A reader no longer infers the pack from a rule id's prefix.

### Changed

- **`vg show chart` is now `vg show arch`.** The local interactive map of the
  code graph takes the Architecture module's public name — it is the map that
  paints roles, purposes and boundary-rule breaks from `graph.arch.json` when
  the module is loaded, and the raw graph when it is not. Same options
  (`--port`, `--host`, `--focus`, `--no-open`), same loopback server, same
  `/api/*` endpoints. `vg show chart` keeps working as a silent alias for one
  release and is no longer listed in `vg show --help`.

### Fixed

- **`vg scan --package-manifest` stops when the manifest cannot be read.** A
  missing path, a file this process cannot read, or content that is not a
  package-version manifest (JSON, or a ZIP containing `package-versions.json`,
  `manifest.json`, or `index.json`) now ends the command with a non-zero exit
  and an error that names the path and what to pass instead. The scan does not
  continue without the manifest, and the message does not include the file's
  contents.

- **`vg sbom export` no longer turns a package name that cannot be a Package URL
  into a purl-shaped string.** A space, a non-ASCII character, or an empty path
  segment used to be percent-encoded (`pkg:npm/foo%20bar@1.0.0`) and shipped as
  if it were a real purl. The component stays in the CycloneDX and SPDX
  documents. The purl (and the SPDX purl externalRef) is left off, the row is
  marked `vibgrate:purlStatus=unavailable`, and the command prints a warning
  that names the package and ecosystem. The same rule applies to npm components
  in `vg export`'s CycloneDX output. An ecosystem this exporter does not know
  is not reported as npm.

- **`vg show arch` clipped the map to a fixed viewport.** Columns that ran off the
  bottom of the window could not be scrolled or zoomed; the canvas is now a
  pannable, zoomable map (scroll or drag, pinch / Ctrl-scroll, + / −).

- **Context compression was a silent passthrough in the published build.** The
  listener, `vg savings --benchmark`, and the `vg code` tool-result compression
  bound their layers through a runtime-string dynamic import that the bundler
  could not follow, so the shipped `dist/` reported every layer as missing and
  forwarded requests untouched (0% saved) while the same code run from source
  compressed. The imports are now literal, the chunks ship, and a test keeps
  them that way.

### Added

- **`vg evidence push` sends the frozen manifests and the bundle's proof.**
  The push (`evidence-push-2`) now carries every frozen release — components,
  artefact digest, build id, and the `build` facts read from BuildKit — and,
  when `--result` points at a bundle directory, the DSSE envelope and RFC 3161
  token, so Vibgrate Cloud verifies the signature itself and records
  `intact` / `failed` / `absent` instead of trusting a flag. `--signed` is
  accepted and ignored. Bodies over the 10 MB limit drop component lists
  from the oldest releases first and say so; `--no-releases` omits the
  manifests. The terminal line reports what the server confirmed.

- **`vg evidence release` reads what BuildKit built.** A frozen release can now
  take its facts from the build rather than from typed-in values:
  `--buildkit-metadata <file>` reads the `docker buildx build --metadata-file`
  output for the image digest and build reference; `--provenance <file>` reads
  a SLSA provenance attestation (DSSE envelope, in-toto Statement, or bare
  predicate) for the source repository, commit, and base images; and
  `--image <ref>` asks Docker for the image digest, its
  `org.opencontainers.image.*` labels, and any attached provenance and SBOM
  attestations, using the attached SBOM as the manifest when `--from` is not
  given (`docker buildx imagetools inspect` contacts the registry when the
  reference is not present locally). `--from` also accepts SPDX documents and in-toto / DSSE SBOM
  attestations alongside CycloneDX and scan artifacts. The facts are stored
  under a new optional `build` block in the manifest; a `--digest` that
  contradicts the build is an error, and attestation signatures are recorded
  as `unverified` — vg carries no registry trust root.

- **Dockerfile `LABEL` instructions are in the code graph.** Each label becomes
  a `property` node (`dockerfile.label`) on the build stage that declares it,
  so `org.opencontainers.image.source`, `.revision`, `.version` and the like
  are facts on the stage rather than ignored text. Values are recorded as
  written; an unresolved `$ARG` stays an `$ARG`.

- **Context compression for AI coding agents — with no new commands.**
  `vg serve --compress` adds an Anthropic- and OpenAI-compatible listener
  (loopback by default, token-guarded off-loopback) to the local runtime you
  already start, shrinking tool output and older turns before they reach the
  model: a content router picks a compressor per block (JSON arrays, logs and
  build output, grep results, diffs, HTML, tables, config, AST-aware source
  code, extractive prose), byte-reversible folds run first, lossy compression
  only when it saves clearly more, and file reads and edits stay byte-exact.
  Every compressed block keeps its original in a short-TTL local store — the
  model can call `vg_retrieve`, and you can run `vg serve retrieve <hash>` with
  `--grep` / `--lines` / `--head` / `--tail` / `--json-path`. `cache` mode
  compresses only the newest turn so provider prompt caches keep hitting;
  `token` mode compresses everything eligible. Profiles `coding` (default),
  `balanced`, `aggressive`, `general`. Cross-turn dedup, stale-read lifecycle,
  optional thinking compaction, output-verbosity steering with a stratified
  holdout estimate, budget and rate limits, model routes, tool-schema
  compaction and deferral, and a Prometheus `/metrics` endpoint. Every knob is
  a documented `VG_*` variable (`vg serve config`; persisted with
  `vg serve config set`).
- **`vg install <agent> --compress` / `vg uninstall <agent>`** — route Claude
  Code, Codex, Cursor, Aider, Copilot (with `--login` device-flow sign-in),
  OpenCode, Cline, Continue, Goose, OpenHands, Gemini CLI, Kimi, Grok, Qwen,
  Crush, Amp, Droid, Kiro, Zed and VS Code through the listener: config edits
  with backups, per-process ownership so concurrent sessions never undo each
  other, and a byte-exact revert. `--compress-scope user` writes the home
  config instead of the repo. `vg serve --compress <agent>` is the
  per-session form — environment only, nothing written. `vg serve status`
  shows what is routed.
- **`vg code` compresses its own tool results** — bulky `run_command`,
  `search_code` and `web_fetch` output is compressed once on the way into the
  transcript instead of being re-billed on every later step. Reads an edit is
  computed from, and failed results, are never touched (`VG_CODE_COMPRESS=0`
  turns it off).
- **`vg savings`** now reports context-compression savings — requests, tokens
  and estimated dollars for today / 7 days / 30 days, by model, client and
  project — alongside the grep-baseline figures; `--reset` clears the ledger
  and `--benchmark` measures the compressors on built-in fixtures.
  `vg show savings` opens the same numbers as a live local page.
- **`vg serve memory`** — project-scoped memory shared across agents (`list`,
  `search`, `add`, `delete`, `stats`, `export`, `import`), injected by the
  listener and exposed as `memory_search` / `memory_save` with
  `vg serve --memory`.
- **`vg install <agent> --learn`** — scans your past agent sessions (Claude
  Code, Codex, Gemini CLI, Grok, OpenCode, Cursor, Copilot, Aider) for repeated
  failures, loops and missing context, and writes guardrails into the
  assistant's instructions file between `<!-- vg:learn:begin -->` /
  `<!-- vg:learn:end -->` markers. Preview by default; `--apply` writes, and
  also saves the learned output-verbosity profile.
- **`vg serve compress [file|-]`** — the same pipeline offline over a chat
  transcript or a single tool output, as a debug path (`--lossless`,
  `--profile`, `--mode`, `--dry-run`, `--stats`, `--json`).
- **Vibgrate AI Context tools** `compress_content`, `retrieve_original`,
  `compression_stats` — answered from the compression layer, not the code map,
  and listed only under `vg serve --compress` so a default server does not
  spend schema tokens on them. They stay callable either way.
- **SDK**: `compress()`, `CompressionStore`, `withCompression()` for the
  Anthropic / OpenAI SDK client shapes, `compressionMiddleware()` for the Vercel
  AI SDK, `SharedContext` for multi-agent hand-offs, model registry and pricing.
- **`vg doctor`** reports the compression listener, retrievable store, memory and agent routing.
- **`vg hcs` — Holistic Code Specification command group** — `extract`,
  `digest`, `map`, `gate`, and `validate` over deterministic NDJSON fact
  streams. All HCS computation runs in the optional, separately-licensed
  engine module (`@vibgrate/hcs-engine`), auto-provisioned on first use or via
  `vg module install hcs`, executing in a local WASM sandbox (no network, no
  process spawns). `vg module` now manages both `relevance` and `hcs`.
- **Exit code `6` (`ENGINE_UNAVAILABLE`)** — a required optional module is not
  installed and could not be fetched. Deliberately distinct from `2`
  (`GATE_FAILED`) so CI can never read "engine missing" as a gate verdict.
- **`vg hcs extract` is incremental by default** — a run that writes over an
  existing stream (`-o`) re-extracts only added and changed files and reuses
  every unchanged fact byte-for-byte, so repeat runs cost the delta rather than
  the repository. The engine plans from the previous stream's file-hash index
  and merges the result, and output stays identical to a full extraction. Point
  `--previous <file>` at a separate state stream, or pass `--full` to
  re-extract everything (the merged output still refreshes the index, so the
  next run stays incremental).
- **`vg code` session power features** — `--worktree [id]` runs a session in an
  isolated git worktree under `.vibgrate/worktrees`, with `--worktree-diff`,
  `--worktree-apply` (`git apply --3way`), and `--worktree-remove` to inspect,
  land, or drop the delta; `--continue <id>` resumes a named session, not just
  the latest; `--reasoning-effort low|medium|high` drives the thinking budget
  on models that expose the knob; `--security-tier` selects shell isolation
  (`L0` host, `L1` Seatbelt/bubblewrap where available); and
  `--stream-json --session` keeps one warm graph across turns for host UIs.

- **Change-scoped precise resolution (incremental tsc)** — the TypeScript
  checker rung now caches per-file results under a key covering the file's
  content, its transitive import closure, and the shard's ambient surface
  (`.d.ts` / `declare global` / tsconfig). A warm refresh re-runs the checker
  only for changed files and their reverse-dependency closure instead of the
  whole corpus: on a ~600-file repo, a single-file warm rebuild drops from
  ~6.0s to ~2.1s and a no-change rebuild to ~1.1s, with output byte-identical
  to a cold full rebuild (enforced by the mutation-corpus identity gate, which
  now also covers ambient-declaration edits). Disable with `--no-cache`.
- **ESM emitted-extension import resolution** — relative imports written
  against emitted files (`./x.js` for `x.ts`, `.mjs`→`.mts`, `.jsx`/`.cjs`
  likewise, the standard ESM-in-TypeScript style) now resolve to their source
  files in the heuristic rung. On ESM-style codebases this turns thousands of
  imports previously recorded as external into real file→file edges —
  sharper import graphs, and the dependency closures the incremental tsc
  cache keys on.

- **Global-store maps are now snapshot-only** — builds that write to the
  global application store (the default layout) skip the large pretty-JSON
  serialize entirely and write just the binary snapshot: ~1s faster XL builds
  and ~60% less disk per branch-keyed map. Everywhere a human or git can see
  the artifact — `vg share`, `VIBGRATE_GRAPH_IN_REPO=1`, an explicit
  `--graph` path — the canonical `graph.json` is still written exactly as
  before, and `vg bundle`/`vg export` materialize JSON from the snapshot on
  demand, so every sharing and interchange surface stays JSON. A stale
  `graph.json` left in the store by an older CLI is cleaned up so downgrades
  can never serve an outdated map.

- **Binary graph snapshot for fast loads** — builds now write a compact binary
  sidecar (`graph.snap`, MessagePack) beside `graph.json`, and every loader
  (`vg ask`/`show`/`impact`, `vg serve`, `vg code`) prefers it: ~2.6× faster
  cold graph loads and ~40% of the on-disk size on large maps, with a lower
  peak-memory load path. `graph.json` is unchanged and stays the canonical,
  committed, shareable artifact — the snapshot is a derived cache that is
  checksummed, invalidated automatically whenever `graph.json` changes (or the
  CLI version does), regenerated transparently on the next load (existing
  JSON-only map directories self-heal, no migration needed), and ignored by
  git alongside the other local artifacts.

- **Vue/Svelte/Astro single-file components are now part of the code graph** —
  `.vue`, `.svelte`, and `.astro` files were previously invisible to the map,
  so `vg impact` (and every other navigation command) missed callers that live
  inside components. The script region of an SFC (`<script>`/`<script setup>`
  blocks, Astro frontmatter) is now extracted with a position-preserving mask
  and parsed with the JS/TS grammars, so defs, calls, and imports land on
  their true lines in the original file. Imports of `./Foo.vue`
  (extension-bearing or extensionless) resolve to the component, and imports
  from a component into plain `.ts`/`.js` modules resolve back — impact blast
  radius in Vue/Svelte/Astro apps now includes component usage sites.
- **Coverage expansion: Objective-C, OCaml, ReScript, Solidity, and template
  containers** — four more grammar-backed languages join the graph
  (`.m`/`.mm`, `.ml`/`.mli`, `.res`, `.sol`), with defs, calls (including ObjC
  message sends and Solidity `emit`s), imports, and inheritance extracted; and
  the SFC masking mechanism now also covers inline `<script>` blocks in plain
  HTML (`.html`/`.htm`), ERB templates (`.erb`, parsed as Ruby), and EJS
  templates (`.ejs`, parsed as JavaScript), all with true line numbers. Elm
  was evaluated but its prebuilt grammar predates the web-tree-sitter
  compatibility floor, so it is deliberately excluded for now.
- **Installed assistant instructions are versioned and self-updating** — the
  skill and nudge files `vg install` writes now carry a `vg:v<N>` marker, and
  every successful `vg` build brings previously-installed copies up to the
  current content version automatically (only files with vg's own marker or
  the exact legacy generated content are touched; removing the marker line
  opts a file out permanently, and nudge refreshes rewrite only the vg block
  inside CLAUDE.md/AGENTS.md). The instructions themselves now **strongly
  recommend the MCP tools over the CLI** — the warm server answers in
  milliseconds while each CLI call pays Node startup plus a fresh map parse —
  with the CLI positioned as the fallback when no server is available.
- **A terminal `vg serve` now shows the traffic of the assistant's own
  spawned server** — stdio MCP servers are launched by the client, so the
  serve process an operator watches in a terminal never receives the
  assistant's tool calls itself. Serve processes now share their live,
  counts-only session stats over an ephemeral per-process file under
  `.vibgrate/cache/serve-live/` (written by non-interactive serves, folded
  into the interactive display, swept on exit/staleness), and the dashboard
  notes how many assistant-spawned servers are online. Same privacy posture
  as the display itself: counts, tool names, and coarse client labels only —
  local, ephemeral, never uploaded.
- **The live `vg serve` status display now counts CLI calls too** — an agent
  that shells out to the CLI (`vg impact <name> --client=claude`) records into
  the local ledger from a separate process, which previously left the serve
  dashboard frozen at "waiting for your assistant's first tool call". The
  display now tails the ledger while serving and folds in CLI-sourced calls,
  with an mcp-vs-cli split in the header and honest avg-ms handling (CLI
  lines carry no wall time and are never counted as 0 ms). Counts only,
  in-process, nothing uploaded — same privacy posture as before.

- **Memory safeguards for the graph build** — a pathological corpus (a
  vendored 200 MB bundle, a million-file tree, a giant TypeScript program) can
  no longer OOM-kill `vg build` / `vg scan`. Files over a per-file size cap
  are skipped with a warning (they stay freshness-tracked, so auto-refresh
  never loops on them); a corpus file-count ceiling stops the build early with
  guidance instead of grinding toward a crash; the in-process TypeScript
  resolver — the largest single memory consumer — falls back to the heuristic
  rung past a TS/JS file cap; and a heap budget checked at phase boundaries
  turns an imminent, uncatchable V8 OOM into a catchable, actionable error
  (so a `scan --push` degrades to "map skipped" instead of dying). All limits
  are tunable via environment variables (`VG_MAX_FILE_BYTES`, `VG_MAX_FILES`,
  `VG_TSC_MAX_FILES`, `VG_MEMORY_BUDGET_MB`, `VG_JOBS`, `VG_WORKER_HEAP_MB`;
  `0` disables), documented under *Configuration → Resource safeguards* in
  DOCS.md. Skips are deterministic functions of the input, never of observed
  memory — identical input still yields a byte-identical `graph.json`.
- **Graph discovery now skips every package and lockfile surface the scanner
  skips** — the engine's walk previously pruned a much smaller directory set
  than the drift scanner, so dependency trees like `Pods/`, `deps/`,
  `bower_components/`, `.yarn/`, `DerivedData/` (and ~20 more) could be
  indexed as if they were first-party code. The graph's `SKIP_DIRS` is now a
  superset of the scanner's list, and a new `SKIP_FILES` set excludes
  lockfiles and generated dependency manifests (notably Yarn PnP's `.pnp.cjs`,
  which is JavaScript and could previously be parsed as a huge phantom
  module). A test asserts the graph's lists cover the scanner's, so the two
  walkers can never silently disagree about what is third-party.
- **The internal build suite now measures memory and throughput** — alongside
  the existing cold/incremental build times, determinism check, and token
  estimates, it reports peak RSS and peak heap sampled across the cold build,
  the heap retained by the loaded graph, serialized `graph.json` size and
  bytes-per-node, files/s and MB/s throughput, and the effective resource
  limits (`VG_MAX_FILE_BYTES` etc.) the run built under — all labelled
  approximate where GC timing makes them so. The graph artifact itself stays
  byte-deterministic; only the measurements of producing it vary. This is
  contributor tooling (`pnpm bench:suite`), not a `vg` subcommand — its
  figures are comparable before/after on one machine, never a public number.
- **The code map now keeps itself fresh** — `vg serve` (Vibgrate AI Context)
  and `vg ask` detect files that changed since the last build and rebuild the
  map incrementally before answering, so your AI always queries the code as it
  is now. The check is a cheap stat-only probe against a per-build freshness
  snapshot (no filesystem watcher, no daemon); touch-only changes such as a
  `git checkout` are recognized by content hash and never trigger a rebuild,
  and a rebuild whose corpus turns out unchanged leaves `graph.json`
  byte-identical (no git churn). Probes are debounced with a self-tuning
  cadence (2s floor, scaled to measured probe cost on large repos); rebuilds
  are single-flight and cross-process locked; `--no-refresh` (on `serve` and `ask`) opts out, and a
  custom `--graph` path implies it. `vg status` now reports exact per-file
  staleness (edits, adds, and removes) whenever a build has run on the machine,
  and `graph.json` is written atomically so a serving process can never read a
  half-written map.
- **Animated CLI demo in the README** — the "See it run" section now plays an
  animated terminal replay of `vg scan` (drift score, breakdown, and ranked
  priorities) directly on GitHub, so you can see the product before installing.
  The asset is a deterministic, regenerable SVG (`docs/demo/cli-demo.svg`,
  rebuilt with `pnpm demo:svg`).
- **`databaseSchema` extended scanner documented, capped, and now actually
  reaches Vibgrate Cloud** — the scanner (structural facts only, from Prisma/
  SQL migrations/`.sqlproj`/Drizzle/TypeORM; never a raw source line, query, or
  credential) is on by default and disabled per the [Database
  Schema](./DOCS.md#database-schema) docs via
  `scanners.databaseSchema.enabled: false`, same as any other extended
  scanner — it just wasn't written down before. Upload compaction now caps its
  models/fields/files (300 models, 100 fields/model, 5 files/model, 500
  scanned files) so a schema-heavy monorepo can't dominate the artifact
  payload the way uncapped scanners could. Separately, the server-side ingest
  schema was missing this field entirely, so `databaseSchema` was silently
  stripped on every `vg push` — the Cloud dashboard's database tab only ever
  had data for locally-viewed scans, never pushed ones. Both are fixed.

### Fixed

- **`vg update` no longer hangs after "Re-published the code map into the
  restarted daemon."** — the post-update rewarm asked the freshly restarted
  daemon to build the repo's semantic index and *waited for it*, so on a large
  repo with a cold vector cache the command sat on the socket for minutes (up
  to the client's 10-minute timeout) with no output, and the only way out was
  Ctrl-C. The daemon does that work in its own process regardless, so the
  rewarm now just kicks the build (`wait: false`) and returns; it reports
  "Semantic index warm again" when the on-disk cache covered it, and says the
  index is rebuilding in the background otherwise.
- **`vg update` now verifies the daemon it restarts is actually on the new
  build** — while the install had the socket free, another client (typically a
  VS Code extension bundling an older engine, or a long-lived `vg serve`)
  could bind *its* older vgd first, and the update reported "Restarted the vgd
  daemon on the new version" against that stale process; the very next
  `vg update` then found a stale daemon again. Every background daemon start
  now checks the build on the socket after it answers ping, force-retires an
  older squatter and retries (bounded), and reports honestly when an old
  client keeps winning. On Windows the update also starts the daemon back up
  itself after having stopped it to free its files, instead of leaving the
  socket free for an older client to claim.
- **No more stray Node console windows on Windows** — children spawned by
  console-less processes (the vgd daemon's embedding worker and background
  rebuilds, plus the git/ripgrep/npm probes they run) each popped a visible
  blank `node.exe`/console window on the desktop; closing one killed the
  embedding worker with `STATUS_CONTROL_C_EXIT` (exit code 3221225786) and
  took semantic search down with it. All background child processes are now
  spawned with hidden consoles (`windowsHide`), and the daemon itself gets a
  windowless console its whole subtree inherits.
- **A failed semantic index heals itself** — a slot whose build died (for
  example the killed embedding worker above) stayed `failed` forever with
  `vg daemon status` repeating the same error, because nothing ever retried
  it. The daemon now schedules a bounded automatic rebuild while it still has
  crash budget, so one external kill no longer permanently degrades semantic
  search to lexical.
- **A plan limit no longer blocks the scan itself** — a limit reported by scan
  preflight (repository cap, scan credits, VM minutes) used to abort before the
  scan ran, so a workspace at its repository cap could not use `vg` at all. The
  limit only gates ingestion, so it now only gates the push: the CLI warns with
  the server's reason and the upgrade link, disables the upload, runs the full
  local scan, and repeats the warning after the results so it isn't lost in the
  output. `--strict` keeps the previous hard failure for CI. Removing the
  mid-run exit on this path also fixes a Windows libuv abort seen when exiting
  with the progress UI's handles still open.

## [Initial public release] - 2026-06-25

The first public, Apache-2.0 release of the unified Vibgrate CLI. The command is
`vg`, with `vibgrate` as an alias — both run the same binary.

### Added

- **Deterministic code graph** — a no-API-key, fully local code graph with the
  `build`, `ask`, `show`, `impact`, `path`, `tree`, `hubs`, `areas`, and `map`
  verbs. The same input always produces the same `graph.json` via content-hashed
  IDs and stable sorting.
- **Vibgrate AI Context (local MCP server)** — `vg serve` exposes read-only
  tools so AI coding agents can query, over the Model Context Protocol, your code
  map, offline drift, local models, and version-correct library docs — all from
  your machine, reducing token cost versus dumping raw files.
- **Drift reporting** — `vg scan`, `vg report`, `vg baseline`, and `vg sbom` for
  tracking and reporting codebase and dependency drift.
- **Version-correct library documentation** — `vg lib` and `vg drift` inject
  documentation that matches the versions your project actually uses.
- **One-command agent install** — `vg install` sets up the CLI and MCP server
  across 21+ AI assistants.

[Unreleased]: https://github.com/vibgrate/cli/compare/v2026.625.0...HEAD
[Initial public release]: https://github.com/vibgrate/cli/releases/tag/v2026.625.0
