import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  assertLockfileText,
  lockfileKind,
  LockfileParseError,
  parseLockfileJson,
} from '../core-open/utils/lockfile-parse.js';
import { compareCodeUnits } from '../core-open/utils/code-unit.js';
import { inspectUtf8 } from '../core-open/utils/text-bytes.js';
import {
  emitUnknownOptionalLockfileWarnings,
  lockfileWarningPath,
  LockfileUnknownFields,
  noteComposerLock,
  noteNugetLock,
  notePackageLock,
  notePackageResolved,
  notePipfileLock,
  notePnpmLockText,
  notePubspecLockText,
  noteTomlLockText,
  noteYarnLockText,
  type TomlLockKind,
} from '../core-open/utils/lockfile-unknown.js';
import {
  digestFromCargoChecksum,
  digestFromComposerShasum,
  digestFromGoSumHash,
  digestFromNugetContentHash,
  digestsFromHashLabels,
  digestsFromSri,
  orderComponentDigests,
  type ComponentDigest,
} from './component-digests.js';
import type { DepRecord } from './drift.js';

/**
 * Read a lockfile that may be absent. A missing file is `undefined` (the
 * caller falls through). A truncated or invalid file throws
 * {@link LockfileParseError} — never a partial graph, and never the file's
 * contents (lockfiles can embed registry tokens).
 */
function readOptionalText(abs: string): string | undefined {
  try {
    const inspected = inspectUtf8(fs.readFileSync(abs));
    if (!inspected.ok) throw new LockfileParseError(abs, 'binary');
    return inspected.text;
  } catch (err) {
    if (err instanceof LockfileParseError) throw err;
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new LockfileParseError(abs, 'unreadable');
  }
}

function readCheckedText(root: string, file: string): string | undefined {
  const abs = path.join(root, file);
  const text = readOptionalText(abs);
  if (text === undefined) return undefined;
  const kind = lockfileKind(file);
  if (kind) assertLockfileText(abs, text, kind);
  return text;
}

function readCheckedJson(root: string, file: string): unknown | undefined {
  const abs = path.join(root, file);
  const text = readOptionalText(abs);
  if (text === undefined) return undefined;
  return parseLockfileJson(abs, text);
}

function tomlKind(file: string): TomlLockKind | undefined {
  if (file === 'Cargo.lock') return 'cargo';
  if (file === 'poetry.lock') return 'poetry';
  if (file === 'uv.lock') return 'uv';
  if (file === 'pdm.lock') return 'pdm';
  return undefined;
}

/** Record unknown optional keys on a lockfile that already parsed. */
function reportLockfileFields(root: string, file: string, fill: (rel: string, notes: LockfileUnknownFields) => void): void {
  const notes = new LockfileUnknownFields();
  fill(lockfileWarningPath(file, root), notes);
  emitUnknownOptionalLockfileWarnings(notes);
}

/**
 * Lockfile-pinned version resolution (VG-LIB-SUPERSET-PLAN A.2 / D13).
 *
 * The version we serve docs for should be the one your **lockfile** pins, not
 * whatever happens to be unpacked in `node_modules` (which is empty in CI / a
 * fresh clone). This reads the pin deterministically and offline. Where a lockfile
 * isn't present we return `undefined` and the caller falls back to the
 * installed tree, then the declared range — we never fabricate a version.
 * A file that exists but is truncated or syntactically invalid throws
 * {@link LockfileParseError} instead of pretending the pin is absent.
 *
 * npm covers `package-lock.json` and `npm-shrinkwrap.json` (v1/v2/v3, same JSON),
 * `pnpm-lock.yaml` (v6/v9) and `yarn.lock`. `package-lock.json` is preferred when
 * both npm JSON lockfiles are present. Other ecosystems follow the same shape and
 * return `undefined` until their parser lands — honest degradation, no false mismatch.
 */
export function lockfileVersion(root: string, ecosystem: DepRecord['ecosystem'], name: string): string | undefined {
  if (ecosystem === 'npm') return packageLockVersion(root, name) ?? pnpmLockVersion(root, name) ?? yarnLockVersion(root, name);
  if (ecosystem === 'pypi') return pypiLockVersion(root, name);
  if (ecosystem === 'rust') return tomlPackageLock(root, 'Cargo.lock', name, rustName);
  if (ecosystem === 'ruby') return gemfileLock(root, name);
  if (ecosystem === 'php') return composerLock(root, name);
  if (ecosystem === 'dotnet') return packagesLock(root, name);
  if (ecosystem === 'swift') return packageResolved(root, name);
  if (ecosystem === 'dart') return pubspecLock(root, name);
  if (ecosystem === 'java') return gradleLock(root, name);
  return undefined;
}

/** Gradle `gradle.lockfile` — lines `group:artifact:version=configurations…`. */
function gradleLock(root: string, name: string): string | undefined {
  const text = readCheckedText(root, 'gradle.lockfile');
  if (text === undefined) return undefined;
  const m = new RegExp(`^${escapeRegExp(name)}:([^=\\s]+)=`, 'm').exec(text);
  return m ? m[1] : undefined;
}

/** Swift `Package.resolved` — JSON pins (v2/v3 `pins[]`, v1 `object.pins[]`); match `identity`. */
function packageResolved(root: string, name: string): string | undefined {
  const parsed = readCheckedJson(root, 'Package.resolved');
  if (!parsed || typeof parsed !== 'object') return undefined;
  reportLockfileFields(root, 'Package.resolved', (rel, notes) => notePackageResolved(parsed, rel, notes));
  const data = parsed as {
    pins?: Array<{ identity?: string; package?: string; repositoryURL?: string; state?: { version?: string } }>;
    object?: { pins?: Array<{ identity?: string; package?: string; repositoryURL?: string; state?: { version?: string } }> };
  };
  const pins = data.pins ?? data.object?.pins;
  if (!Array.isArray(pins)) return undefined;
  const target = name.toLowerCase();
  for (const p of pins) {
    const id = (p.identity ?? p.package ?? '').toLowerCase();
    if (id === target && p.state?.version) return p.state.version;
    // v1 files carry only `package` (display name) and `repositoryURL`; the
    // identity is the last path segment of the URL, `.git` stripped, lower-cased.
    const urlIdentity = p.repositoryURL?.replace(/\/+$/, '').split('/').pop()?.replace(/\.git$/i, '').toLowerCase();
    if (urlIdentity && urlIdentity === target && p.state?.version) return p.state.version;
  }
  return undefined;
}

/** Dart `pubspec.lock` — YAML; each `  <name>:` block carries `version: "x.y.z"`. */
function pubspecLock(root: string, name: string): string | undefined {
  const text = readCheckedText(root, 'pubspec.lock');
  if (text === undefined) return undefined;
  reportLockfileFields(root, 'pubspec.lock', (rel, notes) => notePubspecLockText(text, rel, notes));
  let inPkg = false;
  let sdkSource = false;
  for (const line of text.split('\n')) {
    const key = /^  ([A-Za-z0-9_.]+):\s*$/.exec(line);
    if (key) {
      inPkg = key[1] === name;
      sdkSource = false;
      continue;
    }
    if (inPkg) {
      const sm = /^\s+source:\s*"?([^"\s]+)"?/.exec(line);
      if (sm) sdkSource = sm[1] === 'sdk';
      const vm = /^\s+version:\s*"?([^"\s]+)"?/.exec(line);
      if (vm) return sdkSource ? undefined : vm[1];
    }
  }
  return undefined;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Ruby `Gemfile.lock` — the `specs:` block lists `    name (1.2.3)` (4-space indent). */
function gemfileLock(root: string, name: string): string | undefined {
  const text = readCheckedText(root, 'Gemfile.lock');
  if (text === undefined) return undefined;
  // Spec definitions are 4-space-indented with a concrete (digit-leading) version;
  // nested dep constraints (6-space) and the DEPENDENCIES list (2-space) don't match.
  // A `-<platform>` suffix (`nokogiri (1.16.2-x86_64-linux)`) is not part of the
  // version: RubyGems prerelease segments are dot-separated (`1.0.0.pre`), so a
  // dash always starts a platform and is dropped here.
  const m = gemfileSpecPattern(name).exec(text);
  return m ? m[1] : undefined;
}

/**
 * Version group of a Gemfile.lock spec line. The version stops at the first
 * `)` or `-`, and the optional platform group cannot overlap it, so the two
 * parts never compete over the same dashed text (no quadratic backtracking).
 * RubyGems prerelease segments are dot-separated (`1.0.0.pre`), so a dash
 * always starts a platform (`1.16.0-x86_64-linux` → `1.16.0`).
 */
const GEMFILE_SPEC_VERSION = String.raw`(\d[^)-]*)(?:-[^)]*)?`;

/**
 * The spec-line pattern for one gem. Shares {@link GEMFILE_SPEC_VERSION} with
 * the SBOM collector so a platform suffix is stripped the same way in both.
 */
export function gemfileSpecPattern(name: string): RegExp {
  return new RegExp(`^    ${escapeRegExp(name)} \\(${GEMFILE_SPEC_VERSION}\\)`, 'm');
}

/** One resolved spec: four-space indent, `name (version[-platform])`. */
const GEMFILE_SPEC_LINE = new RegExp(`^ {4}(\\S+) \\(${GEMFILE_SPEC_VERSION}\\)\\s*$`);

/**
 * True for Bundler's `remote: .` (the gem under development). A trailing
 * slash and a leading `./` are the same directory. Other path and git remotes
 * are real dependencies.
 */
function isBundlerProjectRemote(remote: string): boolean {
  const value = remote.trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/').replace(/\/+$/, '');
  return value === '.' || value === './';
}

/** PHP `composer.lock` — JSON `packages` / `packages-dev` arrays of `{ name, version }`. */
function composerLock(root: string, name: string): string | undefined {
  const parsed = readCheckedJson(root, 'composer.lock');
  if (!parsed || typeof parsed !== 'object') return undefined;
  reportLockfileFields(root, 'composer.lock', (rel, notes) => noteComposerLock(parsed, rel, notes));
  const data = parsed as Record<string, Array<{ name?: string; version?: string }>>;
  for (const section of ['packages', 'packages-dev']) {
    const arr = data[section];
    if (!Array.isArray(arr)) continue;
    const p = arr.find((x) => x && x.name === name);
    if (p && typeof p.version === 'string') return composerVersion(p.version);
  }
  return undefined;
}

/** .NET `packages.lock.json` — `dependencies.<framework>.<id>.resolved` (ids case-insensitive). */
function packagesLock(root: string, name: string): string | undefined {
  const parsed = readCheckedJson(root, 'packages.lock.json');
  if (!parsed || typeof parsed !== 'object') return undefined;
  reportLockfileFields(root, 'packages.lock.json', (rel, notes) => noteNugetLock(parsed, rel, notes));
  const data = parsed as { dependencies?: Record<string, Record<string, { resolved?: string }>> };
  const target = name.toLowerCase();
  for (const fw of Object.values(data.dependencies ?? {})) {
    if (!fw || typeof fw !== 'object') continue;
    for (const [id, v] of Object.entries(fw)) {
      if (id.toLowerCase() === target && v && typeof v.resolved === 'string') return v.resolved;
    }
  }
  return undefined;
}

/** PEP 503 name normalisation — names are case-insensitive and -/_/. are equivalent. */
function pep503(name: string): string {
  return name.trim().toLowerCase().replace(/[-_.]+/g, '-');
}

/** Crate names: case-insensitive on crates.io; published name used verbatim otherwise. */
function rustName(name: string): string {
  return name.trim().toLowerCase();
}

/** Python: `poetry.lock` / `uv.lock` (TOML `[[package]]`), then `Pipfile.lock` (JSON). */
function pypiLockVersion(root: string, name: string): string | undefined {
  return (
    tomlPackageLock(root, 'poetry.lock', name, pep503) ??
    tomlPackageLock(root, 'uv.lock', name, pep503) ??
    pipfileLock(root, name)
  );
}

/**
 * Parse a TOML lockfile of `[[package]]` tables (poetry, uv, and Cargo.lock share this shape) for
 * the pinned version, without a TOML dependency: split on the array-of-tables
 * header and match `name`/`version` string keys within a block.
 */
function tomlPackageLock(root: string, file: string, name: string, normalize: (s: string) => string): string | undefined {
  const text = readCheckedText(root, file);
  if (text === undefined) return undefined;
  const kind = tomlKind(file);
  if (kind) reportLockfileFields(root, file, (rel, notes) => noteTomlLockText(text, rel, notes, kind));
  const target = normalize(name);
  for (const block of text.split(/\[\[package\]\]/)) {
    const nm = /(?:^|\n)\s*name\s*=\s*"([^"]+)"/.exec(block);
    if (nm && normalize(nm[1]) === target) {
      const ver = /(?:^|\n)\s*version\s*=\s*"([^"]+)"/.exec(block);
      if (ver) return ver[1];
    }
  }
  return undefined;
}

/** Pipenv `Pipfile.lock` — JSON; versions look like `"==1.2.3"`. */
function pipfileLock(root: string, name: string): string | undefined {
  const parsed = readCheckedJson(root, 'Pipfile.lock');
  if (!parsed || typeof parsed !== 'object') return undefined;
  reportLockfileFields(root, 'Pipfile.lock', (rel, notes) => notePipfileLock(parsed, rel, notes));
  const data = parsed as Record<string, Record<string, { version?: string }>>;
  const target = pep503(name);
  for (const section of ['default', 'develop']) {
    const deps = data[section];
    if (!deps || typeof deps !== 'object') continue;
    for (const [k, v] of Object.entries(deps)) {
      if (pep503(k) === target && v && typeof v.version === 'string') {
        return v.version.replace(/^==/, '');
      }
    }
  }
  return undefined;
}

/**
 * Install mark from npm `package-lock.json` v2/v3 flags.
 * `dev` covers `dev: true` and `devOptional: true` (CycloneDX `excluded`).
 * `optional` is `optional: true` with neither of those set.
 * Omitted on a production install and on lockfiles that do not record flags.
 */
export type LockfileInstallScope = 'dev' | 'optional';

/**
 * Least restrictive install mark. An omitted mark is production and beats
 * `optional`, which beats `dev`. The two arguments are interchangeable.
 */
export function mergeLockScopes(
  a: LockfileInstallScope | undefined,
  b: LockfileInstallScope | undefined,
): LockfileInstallScope | undefined {
  if (a === undefined || b === undefined) return undefined;
  if (a === 'optional' || b === 'optional') return 'optional';
  return 'dev';
}

export interface LockfileComponent {
  package: string;
  version: string;
  /**
   * Package digests the lockfile recorded for this name and version.
   * Omitted when it recorded none. Sorted by algorithm name, then value.
   */
  digests?: ComponentDigest[];
  /**
   * npm v2/v3 install mark for this name and version, after merging every
   * install path. Omitted for production and for formats that do not record
   * `dev` / `optional` / `devOptional`.
   */
  lockScope?: LockfileInstallScope;
}

/**
 * The full resolved dependency graph a lockfile encodes: every package
 * (`components`), which `name@version` key each of them actually resolves
 * its own dependencies to (`edges`), and which `name@version` keys the
 * project itself depends on directly (`rootDependsOn`).
 *
 * `edges` is `undefined` when the format doesn't give us real resolved
 * edges to work with (currently: pnpm and yarn, and npm's older v1 lockfile
 * shape) — the component list is still complete, we just can't say which
 * transitive package pulled in which. Never fabricate an edge: a consumer
 * building a dependency graph or purl-based match needs `undefined` to mean
 * "not tracked", not "no dependencies".
 */
export interface LockfileGraph {
  components: LockfileComponent[];
  edges: Map<string, string[]> | undefined;
  rootDependsOn: string[];
  /** Which registry these components resolve against; `undefined` means the npm family (the historical default, still keyed by `npmLockGraph`/`pnpmLockTree`/`yarnLockTree`). */
  ecosystem?: DepRecord['ecosystem'];
  /**
   * True for npm `package-lock.json` v2/v3. Those entries record `dev`,
   * `optional`, and `devOptional`, so a component with no `lockScope` is a
   * production install. Other lockfiles leave this unset; a missing
   * `lockScope` there means the format does not say.
   */
  recordsInstallScope?: boolean;
}

/**
 * Enumerate every package a JS lockfile actually resolves — the full
 * transitive tree, not just the names declared in package.json.
 *
 * `lockfileVersion` above answers a narrower question ("what version does
 * *this* declared dependency resolve to") and stays a point lookup by
 * design. An SBOM needs the opposite shape: the whole installed graph, since
 * that is what a vulnerability scanner or supply-chain review actually
 * walks. Tries `package-lock.json` (or `npm-shrinkwrap.json` when that file is
 * absent), `pnpm-lock.yaml`, `yarn.lock`,
 * `Cargo.lock`, `go.sum`, `poetry.lock`, `uv.lock`, `Pipfile.lock`, `Gemfile.lock`,
 * `composer.lock`, `packages.lock.json`, then `pubspec.lock`, and returns
 * `undefined` when none is present. A lockfile that exists but is
 * truncated or invalid throws
 * {@link LockfileParseError} — a partial prefix is not a graph.
 */
export function fullDependencyTree(root: string): LockfileComponent[] | undefined {
  return fullDependencyGraph(root)?.components;
}

/** Same lockfile search as `fullDependencyTree`, but keeps resolved dependency edges where available. */
export function fullDependencyGraph(root: string): LockfileGraph | undefined {
  return (
    npmLockGraph(root) ??
    componentsOnly(pnpmLockTree(root)) ??
    componentsOnly(yarnLockTree(root)) ??
    componentsOnly(cargoLockTree(root), 'rust') ??
    componentsOnly(goSumTree(root), 'go') ??
    componentsOnly(poetryLikeLockTree(root, 'poetry.lock'), 'pypi') ??
    componentsOnly(poetryLikeLockTree(root, 'uv.lock'), 'pypi') ??
    pipfileLockGraph(root) ??
    componentsOnly(gemfileLockTree(root), 'ruby') ??
    composerLockGraph(root) ??
    packagesLockGraph(root) ??
    componentsOnly(pubspecLockTree(root), 'dart') ??
    componentsOnly(mixLockTree(root), 'hex')
  );
}

/** `Pipfile.lock` components, with `develop`-only rows marked `lockScope: 'dev'`. */
function pipfileLockGraph(root: string): LockfileGraph | undefined {
  const graph = componentsOnly(pipfileLockTree(root), 'pypi');
  return graph ? { ...graph, recordsInstallScope: true } : undefined;
}

/** `composer.lock` records `packages` vs `packages-dev`, so its rows carry an install mark. */
function composerLockGraph(root: string): LockfileGraph | undefined {
  const graph = componentsOnly(composerLockTree(root), 'php');
  return graph ? { ...graph, recordsInstallScope: true } : undefined;
}

function componentsOnly(components: LockfileComponent[] | undefined, ecosystem?: DepRecord['ecosystem']): LockfileGraph | undefined {
  return components ? { components, edges: undefined, rootDependsOn: [], ecosystem } : undefined;
}

function sortComponents(map: Map<string, LockfileComponent>): LockfileComponent[] {
  return [...map.values()].sort((a, b) => a.package.localeCompare(b.package) || a.version.localeCompare(b.version));
}

/**
 * One component per name and version. A second install path of the same
 * version adds its digests; it does not add a second row. Digests are
 * ordered here so a later reader does not depend on lockfile key order.
 *
 * `installScope` is set by the npm v2/v3 reader. `'production'` is an
 * explicit path with no flags and clears a stricter mark from another path.
 * Omitting it means this caller does not record flags, so a mark already
 * stored on the component stays. The merge is least-restrictive, so path
 * order does not change the result.
 */
function rememberComponent(
  map: Map<string, LockfileComponent>,
  component: LockfileComponent,
  installScope?: LockfileInstallScope | 'production',
): void {
  const key = `${component.package}@${component.version}`;
  const existing = map.get(key);
  const digests = orderComponentDigests([...(existing?.digests ?? []), ...(component.digests ?? [])]);
  const next: LockfileComponent = { package: component.package, version: component.version };
  if (digests.length) next.digests = digests;
  const scope = rememberedLockScope(Boolean(existing), existing?.lockScope, installScope);
  if (scope) next.lockScope = scope;
  map.set(key, next);
}

function rememberedLockScope(
  hasExisting: boolean,
  existingScope: LockfileInstallScope | undefined,
  installScope: LockfileInstallScope | 'production' | undefined,
): LockfileInstallScope | undefined {
  if (installScope === undefined) return existingScope;
  const incoming = installScope === 'production' ? undefined : installScope;
  if (!hasExisting) return incoming;
  return mergeLockScopes(existingScope, incoming);
}

/**
 * One `packages` entry. `dev: true` is the dev tree, including an optional
 * dependency of a development dependency. `devOptional: true` is the same
 * development mark: CycloneDX has no combined value, and a manifest row that
 * is both dev and optional is already `excluded`. `optional: true` alone is
 * the optional tree. Anything else is production.
 */
function npmPackageLockScope(entry: NpmV2Package): LockfileInstallScope | 'production' {
  if (entry.dev === true || entry.devOptional === true) return 'dev';
  if (entry.optional === true) return 'optional';
  return 'production';
}

function uniqSorted(keys: string[]): string[] {
  return [...new Set(keys)].sort();
}

interface NpmV2Package {
  name?: string;
  version?: string;
  integrity?: string;
  dev?: boolean;
  optional?: boolean;
  devOptional?: boolean;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

/**
 * npm JSON lockfile to read. `package-lock.json` wins when it is present, including
 * when it has no usable versions; `npm-shrinkwrap.json` is the same document under
 * the filename npm publishes with a package.
 */
function npmPackageLockFile(root: string): 'package-lock.json' | 'npm-shrinkwrap.json' | undefined {
  if (fs.existsSync(path.join(root, 'package-lock.json'))) return 'package-lock.json';
  if (fs.existsSync(path.join(root, 'npm-shrinkwrap.json'))) return 'npm-shrinkwrap.json';
  return undefined;
}

/**
 * npm `package-lock.json` / `npm-shrinkwrap.json` v2/v3 `packages` map, falling back to v1's nested
 * `dependencies` tree (which carries no resolvable edges — see
 * `LockfileGraph.edges`).
 *
 * v2/v3 stores every resolved package once, keyed by its install path
 * (`node_modules/a/node_modules/b`), plus each package's own *declared*
 * dependency ranges. To turn that into resolved edges we replay npm's own
 * lookup: walk from a package's install path up through each ancestor's
 * `node_modules/<name>`, same as Node's `require` resolution, and take the
 * first match — that is what "hoisting" means, and it's exactly what
 * `packages` encodes without needing a second (real) install.
 */
function npmLockGraph(root: string): LockfileGraph | undefined {
  const file = npmPackageLockFile(root);
  if (!file) return undefined;
  const parsed = readCheckedJson(root, file);
  if (!parsed || typeof parsed !== 'object') return undefined;
  reportLockfileFields(root, file, (rel, notes) => notePackageLock(parsed, rel, notes));
  const data = parsed as {
    packages?: Record<string, NpmV2Package>;
    dependencies?: Record<string, { version?: string; dependencies?: Record<string, unknown> }>;
  };

  if (!data.packages || typeof data.packages !== 'object') {
    if (!data.dependencies || typeof data.dependencies !== 'object') return undefined;
    const out = new Map<string, LockfileComponent>();
    walkNpmV1Tree(data.dependencies, out);
    return componentsOnly(out.size ? sortComponents(out) : undefined);
  }

  const packages = data.packages;
  const keyOf = new Map<string, string>(); // install path → "name@version"
  const components = new Map<string, LockfileComponent>();
  for (const [p, val] of Object.entries(packages)) {
    if (!p) continue; // "" is the root project itself
    const m = /node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(p);
    const version = val?.version;
    if (m && typeof version === 'string') {
      // npm's aliased installs (`"foo-cjs": "npm:foo@^1.0.0"`) key the
      // package by its install-path segment ("foo-cjs") but record the real
      // registry name in `name` ("foo") — use that when present, or the SBOM
      // reports a component/purl for a package that doesn't exist on npm.
      const name = typeof val?.name === 'string' ? val.name : m[1];
      const key = `${name}@${version}`;
      keyOf.set(p, key);
      const digests = digestsFromSri(typeof val?.integrity === 'string' ? val.integrity : undefined);
      rememberComponent(components, { package: name, version, ...(digests.length ? { digests } : {}) }, npmPackageLockScope(val));
    }
  }
  if (!components.size) return undefined;

  const resolveInstallPath = (fromPath: string, name: string): string | undefined => {
    let base = fromPath;
    for (;;) {
      const candidate = base ? `${base}/node_modules/${name}` : `node_modules/${name}`;
      if (packages[candidate]) return candidate;
      if (!base) return undefined;
      const cut = base.lastIndexOf('/node_modules/');
      base = cut === -1 ? '' : base.slice(0, cut);
    }
  };

  const edges = new Map<string, string[]>();
  let rootDependsOn: string[] = [];
  for (const [p, val] of Object.entries(packages)) {
    const names = Object.keys({ ...val?.dependencies, ...val?.optionalDependencies, ...val?.peerDependencies });
    if (!names.length) continue;
    const childKeys = names
      .map((name) => resolveInstallPath(p, name))
      .map((childPath) => (childPath ? keyOf.get(childPath) : undefined))
      .filter((k): k is string => Boolean(k));
    if (!childKeys.length) continue;
    if (p === '') {
      rootDependsOn = uniqSorted(childKeys);
    } else {
      const fromKey = keyOf.get(p);
      if (fromKey) edges.set(fromKey, uniqSorted(childKeys));
    }
  }

  return { components: sortComponents(components), edges, rootDependsOn, recordsInstallScope: true };
}

function walkNpmV1Tree(
  deps: Record<string, { version?: string; integrity?: string; dependencies?: Record<string, unknown> }>,
  out: Map<string, LockfileComponent>,
): void {
  for (const [name, val] of Object.entries(deps)) {
    if (typeof val?.version === 'string') {
      const digests = digestsFromSri(typeof val.integrity === 'string' ? val.integrity : undefined);
      rememberComponent(out, { package: name, version: val.version, ...(digests.length ? { digests } : {}) });
    }
    if (val?.dependencies && typeof val.dependencies === 'object') {
      walkNpmV1Tree(val.dependencies as Record<string, { version?: string; integrity?: string; dependencies?: Record<string, unknown> }>, out);
    }
  }
}

/**
 * `pnpm-lock.yaml` `packages:` section — every resolved package, v9-style
 * (`name@version:` / `'@scope/name@version':`) and v6-style
 * (`/name/version:` / `/@scope/name/version:`), peer suffixes stripped.
 */
function pnpmLockTree(root: string): LockfileComponent[] | undefined {
  const text = readCheckedText(root, 'pnpm-lock.yaml');
  if (text === undefined) return undefined;
  reportLockfileFields(root, 'pnpm-lock.yaml', (rel, notes) => notePnpmLockText(text, rel, notes));
  const section = sectionOf(text, 'packages');
  if (!section) return undefined;
  const out = new Map<string, LockfileComponent>();
  const v9 = /^ {2}'?(@[^/'\n]+\/[^@/'\n]+|[^@/'\n]+)@([^:'\n(]+)(?:\([^)]*\))?'?:\s*$/;
  const v6 = /^ {2}\/(@[^/'\n]+\/[^@/'\n]+|[^@/'\n]+)\/([^:'\n(]+)(?:\([^)]*\))?:\s*$/;
  let current: LockfileComponent | undefined;
  for (const line of section.split('\n')) {
    const header = v9.exec(line) ?? v6.exec(line);
    if (header) {
      const name = header[1];
      const version = header[2].trim();
      if (name && version) {
        rememberComponent(out, { package: name, version });
        current = out.get(`${name}@${version}`);
      } else {
        current = undefined;
      }
      continue;
    }
    if (!current) continue;
    const integ = /integrity:\s*(?:"([^"]+)"|([^,}\n]+))/.exec(line);
    const raw = (integ?.[1] ?? integ?.[2] ?? '').trim();
    if (!raw) continue;
    const digests = digestsFromSri(raw);
    if (digests.length) rememberComponent(out, { package: current.package, version: current.version, digests });
  }
  return out.size ? sortComponents(out) : undefined;
}

/** `yarn.lock` — every block's header name(s) paired with its resolved `version`. */
function yarnLockTree(root: string): LockfileComponent[] | undefined {
  const text = readCheckedText(root, 'yarn.lock');
  if (text === undefined) return undefined;
  reportLockfileFields(root, 'yarn.lock', (rel, notes) => noteYarnLockText(text, rel, notes));
  const out = new Map<string, LockfileComponent>();
  let pendingNames: string[] = [];
  let pendingDigests: ComponentDigest[] = [];
  let open: Array<{ package: string; version: string }> = [];
  const integrityOf = (line: string): ComponentDigest[] => {
    const integ = /^\s+integrity:?\s+(.+?)\s*$/.exec(line);
    if (!integ) return [];
    return digestsFromSri(integ[1].replace(/^"|"$/g, ''));
  };
  for (const line of text.split('\n')) {
    if (line && !/^\s/.test(line) && !line.startsWith('#')) {
      const specs = line
        .replace(/:\s*$/, '')
        .split(',')
        .map((spec) => spec.trim().replace(/^"|"$/g, ''));

      // Yarn Berry workspace root (e.g. "my-app@workspace:.") is the project,
      // not a registry package — never emit it as an SBOM component.
      const allWorkspace = specs.length > 0 && specs.every((spec) => {
        const parsed = splitYarnDescriptor(spec);
        return parsed?.range.startsWith('workspace:');
      });

      if (allWorkspace) {
        pendingNames = [];
        pendingDigests = [];
        open = [];
      } else {
        pendingNames = specs
          .map((spec) => yarnHeaderRealName(spec))
          .filter((n): n is string => Boolean(n));
        pendingDigests = [];
        open = [];
      }
    } else if (pendingNames.length) {
      const m = /^\s+version:?\s+"?([^"\s]+)"?/.exec(line);
      if (m) {
        open = [];
        for (const name of pendingNames) {
          rememberComponent(out, {
            package: name,
            version: m[1],
            ...(pendingDigests.length ? { digests: pendingDigests } : {}),
          });
          open.push({ package: name, version: m[1] });
        }
        pendingNames = [];
        pendingDigests = [];
        continue;
      }
      const early = integrityOf(line);
      if (early.length) pendingDigests = early;
    } else if (open.length) {
      const digests = integrityOf(line);
      if (!digests.length) continue;
      for (const item of open) rememberComponent(out, { ...item, digests });
    }
  }
  return out.size ? sortComponents(out) : undefined;
}

/**
 * Split a yarn descriptor (`name@range`) into its two halves. The separator
 * is the first `@` *after* a leading scope segment, not the last `@` in the
 * string — an aliased descriptor (`string-width-cjs@npm:string-width@^4.2.3`)
 * has a second `@` further in (inside the `npm:` payload), and taking the
 * last one would fold the `npm:` prefix into the "name" half instead of
 * separating it out.
 */
function splitYarnDescriptor(spec: string): { name: string; range: string } | undefined {
  const searchFrom = spec.startsWith('@') ? spec.indexOf('/') + 1 : 0;
  const at = spec.indexOf('@', searchFrom);
  if (at <= 0) return undefined;
  return { name: spec.slice(0, at), range: spec.slice(at + 1) };
}

/**
 * A yarn.lock header entry's real registry name. Normally the descriptor's
 * own name, but an aliased install (`"foo-cjs@npm:foo@^1.0.0"`, classic and
 * Berry syntax alike) is yarn's own way of writing npm's
 * `"foo-cjs": "npm:foo@^1.0.0"` — the range names the real package, and
 * reporting the alias `foo-cjs` as the component would fabricate a package
 * that doesn't exist on the registry (same failure mode `npmLockGraph`'s
 * alias handling above exists to avoid).
 */
function yarnHeaderRealName(spec: string): string | undefined {
  const parsed = splitYarnDescriptor(spec);
  if (!parsed) return undefined;
  if (!parsed.range.startsWith('npm:')) return parsed.name;
  // Yarn Berry writes every plain npm dependency as `name@npm:<range>` —
  // that's not aliasing, just its normal descriptor syntax, and a semver
  // range never contains '@'. Only `npm:<realName>@<range>` (the payload
  // itself splits into a name and a range) is an actual rename.
  const target = splitYarnDescriptor(parsed.range.slice(4));
  return target ? target.name : parsed.name;
}

/**
 * `Cargo.lock` — every `[[package]]` table's `name`/`version` pair. No
 * dependency edges: a crate's `dependencies = [...]` entries can be
 * version-disambiguated ("syn 2.0.119") or bare ("memchr") when only one
 * version of that crate is present, and resolving the bare form correctly
 * needs the same edge bookkeeping `npmLockGraph` does for npm — not worth
 * duplicating for a components-only SBOM listing.
 *
 * Only registry and git crates carry a `source = "..."` key; the crate being
 * scanned, path dependencies and workspace members do not. Those are not
 * crates.io components, so a block without `source` is skipped (see #512).
 */
function cargoLockTree(root: string): LockfileComponent[] | undefined {
  const text = readCheckedText(root, 'Cargo.lock');
  if (text === undefined) return undefined;
  reportLockfileFields(root, 'Cargo.lock', (rel, notes) => noteTomlLockText(text, rel, notes, 'cargo'));
  const out = new Map<string, LockfileComponent>();
  for (const block of text.split(/\[\[package\]\]/)) {
    const nm = /(?:^|\n)\s*name\s*=\s*"([^"]+)"/.exec(block);
    const ver = /(?:^|\n)\s*version\s*=\s*"([^"]+)"/.exec(block);
    if (!nm || !ver) continue;
    // Root crates, path dependencies and workspace members have no `source`.
    // Listing them would claim a local project is a crates.io component.
    if (!/(?:^|\n)\s*source\s*=\s*"/.test(block)) continue;
    const sum = /(?:^|\n)\s*checksum\s*=\s*"([^"]+)"/.exec(block);
    const digests = digestFromCargoChecksum(sum?.[1]);
    rememberComponent(out, { package: nm[1], version: ver[1], ...(digests.length ? { digests } : {}) });
  }
  return out.size ? sortComponents(out) : undefined;
}

/**
 * `go.sum` — every `<module> <version> <hash>` line pins a resolved module;
 * each module appears twice (the module zip hash and a `/go.mod` hash for
 * its manifest), so only the bare (non-`/go.mod`) line is kept. The zip
 * `h1:` value is that component's SHA-256 digest. The `/go.mod` hash is a
 * different artifact and is not a second digest. No edges: go.sum records
 * the flattened build list, not which module required which.
 *
 * `go.work` is intentionally not read: a workspace layout does not change
 * what each module's `go.sum` claims, so the scanned module directory is
 * the resolution unit. A tree with only `go.work` (no `go.sum`) resolves
 * to nothing. Both are pinned by tests (see #512).
 */
function goSumTree(root: string): LockfileComponent[] | undefined {
  const text = readCheckedText(root, 'go.sum');
  if (text === undefined) return undefined;
  const out = new Map<string, LockfileComponent>();
  for (const line of text.split('\n')) {
    // Each module has two lines — `module version h1:...` (the module zip)
    // and `module version/go.mod h1:...` (just its manifest). Skip the
    // `/go.mod` one or its suffix ends up folded into the captured version.
    const m = /^(\S+)\s+(v\S+)\s+(h1:\S+)/.exec(line.trim());
    if (!m || m[2].endsWith('/go.mod')) continue;
    const [, name, version, hash] = m;
    const digests = digestFromGoSumHash(hash);
    rememberComponent(out, { package: name, version, ...(digests.length ? { digests } : {}) });
  }
  return out.size ? sortComponents(out) : undefined;
}

/**
 * True when a `[[package]]` block's `source` records an editable install
 * (`source = { editable = … }`) or a virtual / workspace member
 * (`source = { virtual = … }`). Both the inline-table form uv.lock emits and
 * the `[package.source]` sub-table form are recognised. Such entries are
 * local projects, not registry packages, so they must not appear in the SBOM.
 */
function hasEditableOrVirtualSource(block: string): boolean {
  if (/(?:^|\n)\s*source\s*=\s*\{\s*(editable|virtual)\s*=/.test(block)) return true;
  const subTable = /(?:^|\n)\s*\[\s*package\s*\.\s*source\s*\]/m.exec(block);
  if (!subTable) return false;
  return /(?:^|\n)\s*(?:editable|virtual)\s*=\s*"/m.test(block.slice(subTable.index + subTable[0].length));
}

/**
 * `Gemfile.lock` — every resolved gem under `GEM`, `PATH`, and `GIT`
 * `specs:` blocks. Spec lines are indented four spaces (`name (version)`);
 * their dependency constraints are indented six spaces and are not versions,
 * so this collector does not turn them into edges.
 *
 * A `PATH` or `GIT` source with `remote: .` is the project being locked, not
 * a registry component, and is skipped. Other path and git gems are kept:
 * they are installed dependencies, with the same `pkg:gem` identity as a
 * rubygems.org gem. Platform suffixes are stripped with
 * {@link GEMFILE_SPEC_VERSION}, matching {@link gemfileLock}.
 */
function gemfileLockTree(root: string): LockfileComponent[] | undefined {
  const text = readCheckedText(root, 'Gemfile.lock');
  if (text === undefined) return undefined;
  const out = new Map<string, LockfileComponent>();
  let section: 'GEM' | 'PATH' | 'GIT' | 'skip' = 'skip';
  let remote = '';
  let inSpecs = false;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (/^\S/.test(line)) {
      section = line === 'GEM' || line === 'PATH' || line === 'GIT' ? line : 'skip';
      remote = '';
      inSpecs = false;
      continue;
    }
    if (section === 'skip') continue;
    const remoteLine = /^ {2}remote:\s*(.*)$/.exec(line);
    if (remoteLine) {
      remote = remoteLine[1] ?? '';
      inSpecs = false;
      continue;
    }
    if (/^ {2}specs:\s*$/.test(line)) {
      inSpecs = true;
      continue;
    }
    if (!inSpecs) continue;
    const spec = GEMFILE_SPEC_LINE.exec(line);
    if (!spec) continue;
    if ((section === 'PATH' || section === 'GIT') && isBundlerProjectRemote(remote)) continue;
    rememberComponent(out, { package: spec[1]!, version: spec[2]! });
  }
  return out.size ? sortComponents(out) : undefined;
}

/**
 * `poetry.lock` / `uv.lock` — same `[[package]]` TOML shape as `Cargo.lock`
 * (see `tomlPackageLock`, which does the equivalent point lookup), collected
 * in full for the SBOM's transitive component list.
 */
function poetryLikeLockTree(root: string, file: string): LockfileComponent[] | undefined {
  const text = readCheckedText(root, file);
  if (text === undefined) return undefined;
  const kind = tomlKind(file);
  if (kind) reportLockfileFields(root, file, (rel, notes) => noteTomlLockText(text, rel, notes, kind));
  const out = new Map<string, LockfileComponent>();
  for (const block of text.split(/\[\[package\]\]/)) {
    const nm = /(?:^|\n)\s*name\s*=\s*"([^"]+)"/.exec(block);
    const ver = /(?:^|\n)\s*version\s*=\s*"([^"]+)"/.exec(block);
    if (!nm || !ver) continue;
    // uv.lock records the project itself (and virtual workspace members)
    // with an editable or virtual source — those are not PyPI packages and
    // must not pollute the SBOM.
    if (hasEditableOrVirtualSource(block)) continue;
    const digests = digestsFromHashLabels(block);
    rememberComponent(out, { package: nm[1], version: ver[1], ...(digests.length ? { digests } : {}) });
  }
  return out.size ? sortComponents(out) : undefined;
}

/**
 * `Pipfile.lock` — JSON `default` and `develop` maps. Versions are written
 * `==1.2.3`; the leading `==` is not part of the installed version. `hashes`
 * are `sha256:<hex>` labels and become component digests. An editable install
 * and a path entry are local trees, not PyPI packages, and are skipped (they
 * have no registry version). A name that appears only under `develop` is a
 * development component (`lockScope: 'dev'`). The same name under `default` stays production,
 * whichever section is listed first. No edges: the file does not record which
 * package required which.
 */
function pipfileLockTree(root: string): LockfileComponent[] | undefined {
  const parsed = readCheckedJson(root, 'Pipfile.lock');
  if (!parsed || typeof parsed !== 'object') return undefined;
  reportLockfileFields(root, 'Pipfile.lock', (rel, notes) => notePipfileLock(parsed, rel, notes));
  const data = parsed as Record<string, unknown>;
  const out = new Map<string, LockfileComponent>();
  const productionNames = new Set<string>();
  collectPipfileSection(data.default, false, out, productionNames);
  collectPipfileSection(data.develop, true, out, productionNames);
  return out.size ? sortComponents(out) : undefined;
}

function collectPipfileSection(
  section: unknown,
  develop: boolean,
  out: Map<string, LockfileComponent>,
  productionNames: Set<string>,
): void {
  if (!section || typeof section !== 'object' || Array.isArray(section)) return;
  const deps = section as Record<string, unknown>;
  for (const name of Object.keys(deps).sort()) {
    const entry = deps[name];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const version = pipfileRegistryVersion(record);
    if (!version) continue;
    const normalised = pep503(name);
    if (!develop) productionNames.add(normalised);
    const digests = pipfileDigests(record.hashes);
    const development = develop && !productionNames.has(normalised);
    rememberPipfileComponent(out, { package: name, version, ...(digests.length ? { digests } : {}) }, development);
  }
}

/** Registry pin from one Pipfile.lock entry. Editable and path installs are not pins. */
function pipfileRegistryVersion(entry: Record<string, unknown>): string | undefined {
  if (entry.editable === true) return undefined;
  if (typeof entry.path === 'string') return undefined;
  if (typeof entry.version !== 'string') return undefined;
  const version = entry.version.replace(/^==/, '').trim();
  return version.length > 0 ? version : undefined;
}

/** `hashes: ["sha256:<hex>", ...]` — the same label shape poetry.lock stores on `hash`. */
function pipfileDigests(hashes: unknown): ComponentDigest[] {
  if (!Array.isArray(hashes)) return [];
  const lines: string[] = [];
  for (const hash of hashes) {
    if (typeof hash !== 'string' || hash.includes('"') || hash.includes('\n')) continue;
    lines.push(`hash = "${hash}"`);
  }
  return digestsFromHashLabels(lines.join('\n'));
}

/**
 * One row per name and version. `default` is applied first, so a later
 * `develop` copy of that name and version does not become a development row.
 * A `develop` copy whose name is already in `default` at another version is
 * passed as production. Digests from both rows are kept and ordered.
 */
function rememberPipfileComponent(out: Map<string, LockfileComponent>, component: LockfileComponent, development: boolean): void {
  const key = `${component.package}@${component.version}`;
  const existing = out.get(key);
  const digests = orderComponentDigests([...(existing?.digests ?? []), ...(component.digests ?? [])]);
  const next: LockfileComponent = { package: component.package, version: component.version };
  if (digests.length) next.digests = digests;
  if (existing ? existing.lockScope === 'dev' && development : development) next.lockScope = 'dev';
  out.set(key, next);
}

/**
 * Composer writes a leading `v` on tagged versions (`v6.4.1`). The installed
 * version, `lockfileVersion`, and the purl omit that one prefix. A branch
 * version such as `dev-main` is kept as written.
 */
function composerVersion(version: string): string {
  return version.replace(/^v/, '');
}

/**
 * `composer.lock` — every `packages` and `packages-dev` entry's `name` and
 * `version`. `packages-dev` rows are development components. `dist.shasum`
 * is the dist archive's SHA-1 when it is 40 hex characters. `require` is
 * not an edge: the map is a constraint, not the resolved package it selected.
 * A truncated or invalid file throws {@link LockfileParseError} from
 * `readCheckedJson`, the same as every other JSON lockfile.
 */
function composerLockTree(root: string): LockfileComponent[] | undefined {
  const parsed = readCheckedJson(root, 'composer.lock');
  if (!parsed || typeof parsed !== 'object') return undefined;
  reportLockfileFields(root, 'composer.lock', (rel, notes) => noteComposerLock(parsed, rel, notes));
  const data = parsed as { packages?: unknown; 'packages-dev'?: unknown };
  const out = new Map<string, LockfileComponent>();
  collectComposerSection(data.packages, false, out);
  collectComposerSection(data['packages-dev'], true, out);
  return out.size ? sortComponents(out) : undefined;
}

function collectComposerSection(entries: unknown, development: boolean, out: Map<string, LockfileComponent>): void {
  if (!Array.isArray(entries)) return;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const pkg = entry as { name?: unknown; version?: unknown; dist?: unknown };
    if (typeof pkg.name !== 'string' || pkg.name === '' || typeof pkg.version !== 'string') continue;
    const version = composerVersion(pkg.version);
    if (version === '') continue;
    const digests = digestFromComposerShasum(composerDistShasum(pkg.dist));
    rememberComposerComponent(out, { package: pkg.name, version, ...(digests.length ? { digests } : {}) }, development);
  }
}

function composerDistShasum(dist: unknown): string | undefined {
  if (!dist || typeof dist !== 'object') return undefined;
  const shasum = (dist as { shasum?: unknown }).shasum;
  return typeof shasum === 'string' ? shasum : undefined;
}

/**
 * One row per name and version. `packages` is applied first, so a package
 * that also appears under `packages-dev` stays a production component.
 * Digests from both rows are kept and ordered.
 */
function rememberComposerComponent(out: Map<string, LockfileComponent>, component: LockfileComponent, development: boolean): void {
  const key = `${component.package}@${component.version}`;
  const existing = out.get(key);
  const digests = orderComponentDigests([...(existing?.digests ?? []), ...(component.digests ?? [])]);
  const next: LockfileComponent = { package: component.package, version: component.version };
  if (digests.length) next.digests = digests;
  // `packages` is not a development row. A later `packages-dev` copy of the
  // same name and version does not turn it into one.
  if (existing ? existing.lockScope === 'dev' && development : development) next.lockScope = 'dev';
  out.set(key, next);
}

interface NugetLockEntry {
  type?: unknown;
  resolved?: unknown;
  contentHash?: unknown;
  dependencies?: unknown;
}

/** Code-unit minimum. Empty when `values` is empty. */
function codeUnitMin(values: Iterable<string>): string {
  let best: string | undefined;
  for (const value of values) {
    if (best === undefined || value < best) best = value;
  }
  return best ?? '';
}

/**
 * A NuGet dependency spec that names a version already resolved in this
 * lockfile. Exact versions are used as written. A range contributes its
 * lower bound only when that bound is itself a resolved version here.
 */
function nugetDependencyVersion(spec: string, versions: ReadonlySet<string> | undefined): string | undefined {
  if (!versions || versions.size === 0) return undefined;
  const trimmed = spec.trim();
  if (versions.has(trimmed)) return trimmed;
  const exact = /^\[([^,\]\s]+)\]$/.exec(trimmed);
  if (exact?.[1] && versions.has(exact[1])) return exact[1];
  const lower = /^\[([^,\]\s]+)\s*,/.exec(trimmed);
  if (lower?.[1] && versions.has(lower[1])) return lower[1];
  return undefined;
}

/**
 * NuGet `packages.lock.json` — every `Direct` and `Transitive` package under
 * `dependencies.<framework>.<id>`. `Project` entries are project references,
 * not registry packages, so they are skipped even when they carry a
 * `resolved` string. The version is `resolved`. `contentHash` is the nupkg's
 * base64 SHA-512.
 *
 * Package ids are case-insensitive. The same id and version under more than
 * one target framework is one component. The kept spelling is the code-unit
 * minimum of the spellings in the file, so framework order does not change
 * the row. Two resolved versions stay two components.
 *
 * Each entry's `dependencies` map is an edge when the value is that
 * package's resolved version, or a NuGet range whose lower bound is a
 * resolved version in this file. A name that is not in the file is not an
 * edge. `Direct` entries are the project's own dependencies (`rootDependsOn`).
 */
function packagesLockGraph(root: string): LockfileGraph | undefined {
  const parsed = readCheckedJson(root, 'packages.lock.json');
  if (!parsed || typeof parsed !== 'object') return undefined;
  reportLockfileFields(root, 'packages.lock.json', (rel, notes) => noteNugetLock(parsed, rel, notes));
  const frameworks = (parsed as { dependencies?: unknown }).dependencies;
  if (!frameworks || typeof frameworks !== 'object' || Array.isArray(frameworks)) return undefined;

  interface Acc {
    ids: Set<string>;
    direct: boolean;
    digests: ComponentDigest[];
    deps: Map<string, { id: string; spec: string }>;
  }

  const groups = new Map<string, Acc>();
  for (const framework of Object.keys(frameworks).sort(compareCodeUnits)) {
    const packages = (frameworks as Record<string, unknown>)[framework];
    if (!packages || typeof packages !== 'object' || Array.isArray(packages)) continue;
    for (const id of Object.keys(packages).sort(compareCodeUnits)) {
      const entry = (packages as Record<string, NugetLockEntry>)[id];
      if (!entry || typeof entry !== 'object') continue;
      if (entry.type !== 'Direct' && entry.type !== 'Transitive') continue;
      if (typeof entry.resolved !== 'string') continue;
      const version = entry.resolved.trim();
      if (!version) continue;
      const key = `${id.toLowerCase()}\0${version}`;
      let acc = groups.get(key);
      if (!acc) {
        acc = { ids: new Set(), direct: false, digests: [], deps: new Map() };
        groups.set(key, acc);
      }
      acc.ids.add(id);
      if (entry.type === 'Direct') acc.direct = true;
      if (typeof entry.contentHash === 'string') acc.digests.push(...digestFromNugetContentHash(entry.contentHash));
      const declared = entry.dependencies;
      if (!declared || typeof declared !== 'object' || Array.isArray(declared)) continue;
      for (const [depId, spec] of Object.entries(declared)) {
        if (!depId || typeof spec !== 'string' || !spec.trim()) continue;
        const depKey = `${depId.toLowerCase()}\0${spec.trim()}`;
        if (!acc.deps.has(depKey)) acc.deps.set(depKey, { id: depId, spec: spec.trim() });
      }
    }
  }
  if (!groups.size) return undefined;

  const versionsById = new Map<string, Set<string>>();
  const nameByKey = new Map<string, string>();
  for (const [key, acc] of groups) {
    const name = codeUnitMin(acc.ids);
    nameByKey.set(key, name);
    const sep = key.indexOf('\0');
    const lower = key.slice(0, sep);
    const version = key.slice(sep + 1);
    const versions = versionsById.get(lower) ?? new Set<string>();
    versions.add(version);
    versionsById.set(lower, versions);
  }

  const components = new Map<string, LockfileComponent>();
  const edges = new Map<string, string[]>();
  const rootDependsOn: string[] = [];
  for (const key of [...groups.keys()].sort(compareCodeUnits)) {
    const acc = groups.get(key)!;
    const name = nameByKey.get(key)!;
    const version = key.slice(key.indexOf('\0') + 1);
    const digests = orderComponentDigests(acc.digests);
    rememberComponent(components, { package: name, version, ...(digests.length ? { digests } : {}) });
    const componentKey = `${name}@${version}`;
    if (acc.direct) rootDependsOn.push(componentKey);
    const childKeys: string[] = [];
    for (const dep of acc.deps.values()) {
      const resolved = nugetDependencyVersion(dep.spec, versionsById.get(dep.id.toLowerCase()));
      if (!resolved) continue;
      const depName = nameByKey.get(`${dep.id.toLowerCase()}\0${resolved}`);
      if (!depName) continue;
      childKeys.push(`${depName}@${resolved}`);
    }
    edges.set(componentKey, uniqSorted(childKeys));
  }

  return {
    components: sortComponents(components),
    edges,
    rootDependsOn: uniqSorted(rootDependsOn),
    ecosystem: 'dotnet',
  };
}

/**
 * `pubspec.lock` sources that are packages the project installs. `hosted`
 * is pub.dev or another pub server. `git` keeps its `pkg:pub` identity, the
 * same way a git gem keeps `pkg:gem`. `sdk` entries (`flutter`,
 * `flutter_test`, the `0.0.0` pins) come with the SDK, and `path` entries are
 * local packages, so neither is a component. An entry with any other source,
 * or none, is skipped.
 */
const PUBSPEC_LOCK_COMPONENT_SOURCES: ReadonlySet<string> = new Set(['hosted', 'git']);

/**
 * `pubspec.lock` `packages:` — every locked package with a component source
 * and a `version`. Package keys sit at two spaces and their fields at four,
 * so the nested `description` map (six spaces) and the `sdks:` block are not
 * read as packages. Any other two-space line ends the open entry, so its
 * fields are not written onto the package before it. `dependency: "direct dev"` is not an install mark: pub
 * writes `transitive` for every indirect package, whichever direct package
 * pulled it in, so development marks come from `pubspec.yaml`. The file
 * records no edges. A truncated or invalid file throws
 * {@link LockfileParseError} from `readCheckedText`.
 */
function pubspecLockTree(root: string): LockfileComponent[] | undefined {
  const text = readCheckedText(root, 'pubspec.lock');
  if (text === undefined) return undefined;
  reportLockfileFields(root, 'pubspec.lock', (rel, notes) => notePubspecLockText(text, rel, notes));
  const section = sectionOf(text, 'packages');
  if (!section) return undefined;
  const out = new Map<string, LockfileComponent>();
  let name: string | undefined;
  let source: string | undefined;
  let version: string | undefined;
  const flush = (): void => {
    if (name && version && source && PUBSPEC_LOCK_COMPONENT_SOURCES.has(source)) {
      rememberComponent(out, { package: name, version });
    }
  };
  // A CRLF line still matches: `\s*$` takes the trailing `\r`.
  for (const line of section.split('\n')) {
    if (/^ {2}\S/.test(line)) {
      flush();
      name = /^ {2}([A-Za-z0-9_.]+):\s*$/.exec(line)?.[1];
      source = undefined;
      version = undefined;
      continue;
    }
    if (!name) continue;
    const field = /^ {4}(source|version):\s*(?:"([^"\s]+)"|'([^'\s]+)'|([^"'\s#]+))\s*(?:#.*)?$/.exec(line);
    if (!field) continue;
    const value = field[2] ?? field[3] ?? field[4];
    if (field[1] === 'source') source = value;
    else version = value;
  }
  flush();
  return out.size ? sortComponents(out) : undefined;
}

/**
 * A `mix.lock` Hex entry, `"app": {:hex, :package, "version", ...}`. The
 * key is the app name; the first atom is the Hex package.
 */
const MIX_LOCK_HEX_ENTRY = /"\w+":\s*\{\s*:hex\s*,\s*:(\w+)\s*,\s*"([^"]+)"/g;

/**
 * `mix.lock` — Mix writes one `"app": {...}` entry per locked dependency. A
 * `:hex` entry is a Hex package and becomes a component named by that
 * package, the name the Elixir scanner reports (it reads `hex:` renames), so
 * a dependency the scan declared at that version stays one direct row. The
 * key is not used: a renamed dependency's key is an app name, not a package
 * on Hex. `:git` entries are not
 * registry packages, and `path:` and `in_umbrella:` dependencies are never
 * written to the file. The requirement list inside an entry is not read as
 * edges. A truncated or invalid file throws {@link LockfileParseError} from
 * `readCheckedText`.
 */
function mixLockTree(root: string): LockfileComponent[] | undefined {
  const text = readCheckedText(root, 'mix.lock');
  if (text === undefined) return undefined;
  const out = new Map<string, LockfileComponent>();
  for (const entry of text.matchAll(MIX_LOCK_HEX_ENTRY)) {
    rememberComponent(out, { package: entry[1]!, version: entry[2]! });
  }
  return out.size ? sortComponents(out) : undefined;
}

/** npm `package-lock.json` or `npm-shrinkwrap.json` — JSON, deterministic, no dependency. */
function packageLockVersion(root: string, name: string): string | undefined {
  const file = npmPackageLockFile(root);
  if (!file) return undefined;
  const parsed = readCheckedJson(root, file);
  if (!parsed || typeof parsed !== 'object') return undefined;
  reportLockfileFields(root, file, (rel, notes) => notePackageLock(parsed, rel, notes));
  const data = parsed as { packages?: Record<string, { version?: string }>; dependencies?: Record<string, { version?: string }> };
  // v2/v3: packages keyed by install path; the top-level dep is "node_modules/<name>".
  const top = data.packages?.[`node_modules/${name}`]?.version;
  if (typeof top === 'string') return top;
  // v1: flat dependencies map.
  const v1 = data.dependencies?.[name]?.version;
  return typeof v1 === 'string' ? v1 : undefined;
}

/**
 * `pnpm-lock.yaml` (v6 and v9) — the direct dependency's resolved version.
 *
 * pnpm is not a niche case: this repository is itself pnpm-only, so until this
 * existed every `resolveVersion` here reported no lockfile pin and fell through
 * to the installed tree — precisely the fallback this module exists to avoid,
 * because `node_modules` is empty in CI and on a fresh clone.
 *
 * Read from `importers`, not `packages`: the importer block records what this
 * project actually depends on, while `packages` lists the whole transitive
 * graph and can hold several versions of one name. Parsed by hand, like every
 * other reader here — a lockfile is megabytes and only one line is wanted.
 */
function pnpmLockVersion(root: string, name: string): string | undefined {
  const text = readCheckedText(root, 'pnpm-lock.yaml');
  if (text === undefined) return undefined;
  reportLockfileFields(root, 'pnpm-lock.yaml', (rel, notes) => notePnpmLockText(text, rel, notes));
  const importers = sectionOf(text, 'importers');
  if (!importers) return undefined;
  // Entries look like:
  //     commander:
  //       specifier: ^15.0.0
  //       version: 15.0.0(peer@1.2.3)
  // The name may be quoted when scoped ('@scope/pkg':).
  const key = escapeRegExp(name);
  const re = new RegExp(`^\\s+'?${key}'?:\\s*$\\n\\s+specifier:.*$\\n\\s+version:\\s*(\\S+)\\s*$`, 'm');
  const m = re.exec(importers);
  if (!m?.[1]) return undefined;
  // Strip pnpm's peer-suffix — `15.0.0(zod@4.4.3)` is still version 15.0.0.
  const version = m[1].replace(/\(.*$/, '').trim();
  return version || undefined;
}

/** The body of a top-level YAML block, up to the next column-0 key. */
function sectionOf(text: string, key: string): string | undefined {
  const start = new RegExp(`^${key}:\\s*$`, 'm').exec(text);
  if (!start) return undefined;
  const from = start.index + start[0].length;
  const next = /^\S[^\n]*:\s*$/m.exec(text.slice(from));
  return next ? text.slice(from, from + next.index) : text.slice(from);
}

/**
 * `yarn.lock` — a custom text format. Each block opens with one or more
 * comma-separated `name@range` specifiers (possibly quoted) and ends with an
 * indented `version "x.y.z"`. We find the block whose header names our package and
 * return its version. Scoped names (`@scope/pkg@range`) are handled via lastIndexOf.
 */
function yarnLockVersion(root: string, name: string): string | undefined {
  const text = readCheckedText(root, 'yarn.lock');
  if (text === undefined) return undefined;
  reportLockfileFields(root, 'yarn.lock', (rel, notes) => noteYarnLockText(text, rel, notes));
  let inBlock = false;
  for (const line of text.split('\n')) {
    if (line && !/^\s/.test(line) && !line.startsWith('#')) {
      inBlock = headerNamesPackage(line, name);
    } else if (inBlock) {
      const m = /^\s+version:?\s+"?([^"\s]+)"?/.exec(line);
      if (m) return m[1];
    }
  }
  return undefined;
}

function headerNamesPackage(header: string, name: string): boolean {
  return header
    .replace(/:\s*$/, '')
    .split(',')
    .some((spec) => {
      const s = spec.trim().replace(/^"|"$/g, '');
      return splitYarnDescriptor(s)?.name === name;
    });
}
