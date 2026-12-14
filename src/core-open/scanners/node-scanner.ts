// VENDORED from @vibgrate/core-open (packages/vibgrate-core-open) by
// scripts/vendor-core-open.mjs. Do not edit here — change the source package
// and re-run the vendor script. Apache-2.0.
import * as os from 'node:os';
import * as path from 'node:path';
import * as semver from 'semver';
import { findPackageJsonFiles, readJsonFile, readTextFile, pathExists, FileCache } from '../utils/fs.js';
import { directoryFallbackName, nonEmptyManifestString } from '../utils/root-package-identity.js';
import { rethrowLockfileParseError } from '../utils/lockfile-parse.js';
import { loadNpmLockIndex, type NpmLockIndex, type LockfileIo } from './npm-lockfile.js';
import { Semaphore } from '../utils/semaphore.js';
import { withTimeout } from '../utils/timeout.js';
import { NpmCache, npmInstallTarget, type NpmInstallTarget } from './npm-cache.js';
import { parse as parseYaml } from 'yaml';
import { classifyNpmVersionLag } from './npm-latest.js';
import { buildDependencyLicense, normalizeLicenseSourcePath } from '../licenses/dependency-license.js';
import { ageDaysBetween, daysToLibyears, aggregateLibyears } from '../scoring/libyear.js';
import { latestLts, runtimeEolStatus, extractCycle, eolDate } from '../runtimes/catalog.js';
import { BUNDLED_RUNTIME_CATALOG } from '../runtimes/snapshot.js';
import type { RuntimeCatalog } from '../runtimes/types.js';
import type {
  PackageJson,
  ProjectScan,
  DependencyRow,
  DepSection,
  DetectedFramework,
  ProjectReference,
} from '../types.js';
import { compareCodeUnits } from '../utils/code-unit.js';

const MS_PER_DAY = 86_400_000;
/** A package whose latest release is older than this is "abandoned" (no pulse) —
 *  driftscore-3.0 §2.1. ~24 months. */
const ABANDONED_MAX_DAYS = 730;

/** Node.js LTS codenames, keyed by the major version they name. */
const NODE_LTS_CODENAMES: Record<string, number> = {
  argon: 4,
  boron: 6,
  carbon: 8,
  dubnium: 10,
  erbium: 12,
  fermium: 14,
  gallium: 16,
  hydrogen: 18,
  iron: 20,
  jod: 22,
  krypton: 24,
};

/**
 * Normalize a Node version pin: `v20.11.1` → `20.11.1`, `20` → `20`.
 * `lts/<codename>` resolves only when the catalog carries that major;
 * anything else is skipped rather than guessed.
 */
export function normalizeNodePin(value: string, catalog: RuntimeCatalog): string | undefined {
  const token = value.trim();
  if (!token) return undefined;
  const lts = /^lts\/([a-z0-9]+)$/i.exec(token);
  if (lts) {
    const major = NODE_LTS_CODENAMES[lts[1]!.toLowerCase()];
    if (!major) return undefined;
    const known = catalog.products.nodejs?.cycles.some((cycle) => parseInt(cycle.cycle, 10) === major);
    return known ? String(major) : undefined;
  }
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/i.exec(token);
  if (!match) return undefined;
  return [match[1], match[2], match[3]]
    .filter((part): part is string => part !== undefined)
    .join('.');
}

/** First non-blank, non-comment line of `.nvmrc` / `.node-version`. */
function nodePinToken(content: string): string | undefined {
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (line) return line.split(/\s+/)[0];
  }
  return undefined;
}

async function readOptionalProjectFile(
  dir: string,
  name: string,
  cache: FileCache | undefined,
): Promise<string | undefined> {
  const filePath = path.join(dir, name);
  try {
    const exists = cache ? await cache.pathExists(filePath) : await pathExists(filePath);
    if (!exists) return undefined;
    return cache ? await cache.readTextFile(filePath) : await readTextFile(filePath);
  } catch {
    // An optional pin file must not fail the project scan.
    return undefined;
  }
}

/**
 * Node version from `.tool-versions` (`nodejs 20.11.1` or `node 20.11.1`).
 * Comments and blank lines are ignored. Non-version tokens such as `system`
 * or `ref:...` are skipped unless `normalizeNodePin` maps them.
 */
function nodeVersionFromToolVersions(content: string, catalog: RuntimeCatalog): string | undefined {
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const tool = parts[0]!.toLowerCase();
    if (tool !== 'nodejs' && tool !== 'node') continue;
    for (const part of parts.slice(1)) {
      const pinned = normalizeNodePin(part, catalog);
      if (pinned) return pinned;
    }
  }
  return undefined;
}

/**
 * Runtime pin for a package without `engines.node`.
 * `volta.node` wins over `.nvmrc`, `.node-version`, and `.tool-versions`.
 * A value that cannot be mapped is skipped so a later signal can still apply.
 */
async function nodeRuntimeFromPins(
  pj: PackageJson,
  dir: string,
  cache: FileCache | undefined,
  catalog: RuntimeCatalog,
): Promise<string | undefined> {
  const voltaNode = (pj as PackageJson & { volta?: { node?: unknown } }).volta?.node;
  if (typeof voltaNode === 'string') {
    const pinned = normalizeNodePin(voltaNode, catalog);
    if (pinned) return pinned;
  }
  for (const file of ['.nvmrc', '.node-version']) {
    const content = await readOptionalProjectFile(dir, file, cache);
    if (content === undefined) continue;
    const token = nodePinToken(content);
    if (!token) continue;
    const pinned = normalizeNodePin(token, catalog);
    if (pinned) return pinned;
  }
  const toolVersions = await readOptionalProjectFile(dir, '.tool-versions', cache);
  if (toolVersions !== undefined) {
    const pinned = nodeVersionFromToolVersions(toolVersions, catalog);
    if (pinned) return pinned;
  }
  return undefined;
}

/** Well-known frameworks we detect and track */
const KNOWN_FRAMEWORKS: Record<string, string> = {
  // ── Frontend ──
  'react': 'React',
  'react-dom': 'React DOM',
  'vue': 'Vue',
  '@angular/core': 'Angular',
  'svelte': 'Svelte',
  'solid-js': 'Solid',
  'preact': 'Preact',
  'lit': 'Lit',
  'qwik': 'Qwik',
  'htmx.org': 'htmx',
  'alpinejs': 'Alpine.js',
  'stimulus': 'Stimulus',

  // ── Meta-frameworks ──
  'next': 'Next.js',
  'nuxt': 'Nuxt',
  '@remix-run/react': 'Remix',
  '@remix-run/node': 'Remix (Node)',
  'gatsby': 'Gatsby',
  'astro': 'Astro',
  '@sveltejs/kit': 'SvelteKit',
  '@analogjs/platform': 'Analog',
  '@tanstack/start': 'TanStack Start',

  // ── Backend ──
  'express': 'Express',
  'fastify': 'Fastify',
  '@nestjs/core': 'NestJS',
  'hono': 'Hono',
  'koa': 'Koa',
  '@hapi/hapi': 'Hapi',
  'restify': 'Restify',
  '@elysiajs/eden': 'Elysia',
  'elysia': 'Elysia',
  '@adonisjs/core': 'AdonisJS',
  'moleculer': 'Moleculer',
  '@feathersjs/feathers': 'Feathers',
  'sails': 'Sails',

  // ── Language & Runtime ──
  'typescript': 'TypeScript',

  // ── State Management ──
  'redux': 'Redux',
  '@reduxjs/toolkit': 'Redux Toolkit',
  'zustand': 'Zustand',
  'mobx': 'MobX',
  'jotai': 'Jotai',
  'recoil': 'Recoil',
  'pinia': 'Pinia',
  'vuex': 'Vuex',
  '@tanstack/react-query': 'TanStack Query',
  'swr': 'SWR',
  'xstate': 'XState',
  '@ngrx/store': 'NgRx',

  // ── ORM & Database ──
  'prisma': 'Prisma',
  'drizzle-orm': 'Drizzle',
  'typeorm': 'TypeORM',
  'sequelize': 'Sequelize',
  '@mikro-orm/core': 'MikroORM',
  'mongoose': 'Mongoose',
  'knex': 'Knex',
  'kysely': 'Kysely',
  'objection': 'Objection.js',

  // ── Bundlers ──
  'vite': 'Vite',
  'webpack': 'webpack',
  'rollup': 'Rollup',
  'esbuild': 'esbuild',
  'parcel': 'Parcel',
  'turbo': 'Turbo',
  'tsup': 'tsup',
  '@swc/core': 'SWC',
  'bun': 'Bun',

  // ── Testing ──
  'vitest': 'Vitest',
  'jest': 'Jest',
  '@playwright/test': 'Playwright',
  'cypress': 'Cypress',
  'mocha': 'Mocha',
  'ava': 'AVA',
  'storybook': 'Storybook',
  '@storybook/react': 'Storybook',
};

/**
 * pnpm catalogs from the root `pnpm-workspace.yaml`, read once per scan.
 * `defaultCatalog` answers `catalog:` and `catalog:default`. Named catalogs
 * answer `catalog:<name>`.
 */
interface PnpmCatalogs {
  defaultCatalog: ReadonlyMap<string, string>;
  named: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

const EMPTY_PNPM_CATALOGS: PnpmCatalogs = { defaultCatalog: new Map(), named: new Map() };

/** Dependency name → range. Non-strings are ignored; values are trimmed. */
function pnpmCatalogMap(value: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [name, spec] of Object.entries(value as Record<string, unknown>)) {
    if (typeof spec !== 'string') continue;
    const trimmed = spec.trim();
    if (!name || !trimmed) continue;
    out.set(name, trimmed);
  }
  return out;
}

/**
 * `catalog` is the default catalog. `catalogs.default` is the same catalog
 * written the other way; when the top-level field is absent, that map is the
 * default. Other `catalogs` keys are named catalogs (`catalog:legacy`).
 */
function pnpmCatalogsFromDoc(doc: unknown): PnpmCatalogs {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return EMPTY_PNPM_CATALOGS;
  const root = doc as Record<string, unknown>;
  const top = pnpmCatalogMap(root.catalog);
  const named = new Map<string, ReadonlyMap<string, string>>();
  let catalogsDefault = new Map<string, string>();
  const catalogsRaw = root.catalogs;
  if (catalogsRaw && typeof catalogsRaw === 'object' && !Array.isArray(catalogsRaw)) {
    for (const [name, body] of Object.entries(catalogsRaw as Record<string, unknown>)) {
      const map = pnpmCatalogMap(body);
      if (name === 'default') catalogsDefault = map;
      else if (map.size > 0) named.set(name, map);
    }
  }
  return { defaultCatalog: top.size > 0 ? top : catalogsDefault, named };
}

async function loadPnpmCatalogs(rootDir: string, cache?: FileCache): Promise<PnpmCatalogs> {
  const file = path.join(rootDir, 'pnpm-workspace.yaml');
  try {
    const exists = cache ? await cache.pathExists(file) : await pathExists(file);
    if (!exists) return EMPTY_PNPM_CATALOGS;
    const text = cache ? await cache.readTextFile(file) : await readTextFile(file);
    return pnpmCatalogsFromDoc(parseYaml(text));
  } catch {
    return EMPTY_PNPM_CATALOGS;
  }
}

/**
 * Resolve a `catalog:` / `catalog:<name>` spec to the range written in the
 * workspace catalog. `undefined` means the spec is not the catalog protocol.
 * `null` means it is, and the catalog has no usable entry for `pkg` (missing
 * catalog, missing key, or an entry that is itself `catalog:`).
 * `catalog:` and `catalog:default` both use the default catalog.
 */
function resolvePnpmCatalogSpec(pkg: string, spec: string, catalogs: PnpmCatalogs): string | null | undefined {
  const match = /^catalog:(.*)$/.exec(spec.trim());
  if (!match) return undefined;
  const catalogName = match[1].trim();
  const map =
    catalogName === '' || catalogName === 'default'
      ? catalogs.defaultCatalog
      : catalogs.named.get(catalogName);
  if (!map) return null;
  const range = map.get(pkg);
  if (!range || range.startsWith('catalog:')) return null;
  return range;
}

/**
 * Spec the registry and the lockfile should see. Catalog protocol is replaced
 * by the catalog range first, so `npm:` aliases inside a catalog still parse.
 * `unresolved` keeps a catalog dependency on the report when it has no version.
 */
function installTargetForSpec(
  pkg: string,
  spec: string,
  catalogs: PnpmCatalogs,
):
  | { kind: 'skip' }
  | { kind: 'unresolved' }
  | { kind: 'registry'; lockSpec: string; target: NpmInstallTarget } {
  const catalogSpec = resolvePnpmCatalogSpec(pkg, spec, catalogs);
  // Missing catalog entry: keep the row, with no version to score.
  if (catalogSpec === null) return { kind: 'unresolved' };
  const lockSpec = catalogSpec ?? spec;
  const target = npmInstallTarget(pkg, lockSpec);
  if (!target) {
    // A catalog entry that is not a registry range (file:, git:, workspace:)
    // still has to stay visible. Other non-registry specs are unchanged.
    return catalogSpec != null ? { kind: 'unresolved' } : { kind: 'skip' };
  }
  return { kind: 'registry', lockSpec, target };
}

export async function scanNodeProjects(
  rootDir: string,
  npmCache: NpmCache,
  cache?: FileCache,
  projectScanTimeout?: number,
  catalog: RuntimeCatalog = BUNDLED_RUNTIME_CATALOG,
): Promise<ProjectScan[]> {
  const packageJsonFiles = cache
    ? await cache.findPackageJsonFiles(rootDir)
    : await findPackageJsonFiles(rootDir);
  const results: ProjectScan[] = [];

  // Build a map of package names to paths for workspace dependency resolution
  const packageNameToPath = new Map<string, string>();

  // ── Detect root-level package manager ──
  // Priority: 1) corepack `packageManager` field, 2) workspace config file, 3) lockfile
  let detectedPackageManager: string | undefined;
  try {
    const _pathExists = cache ? (p: string) => cache.pathExists(p) : pathExists;

    // 1. Check corepack field in root package.json
    const rootPkgPath = path.join(rootDir, 'package.json');
    if (await _pathExists(rootPkgPath)) {
      try {
        const rootPkg: PackageJson = cache
          ? await cache.readJsonFile<PackageJson>(rootPkgPath)
          : await readJsonFile<PackageJson>(rootPkgPath);
        if (rootPkg.packageManager) {
          const pm = rootPkg.packageManager.split('@')[0]?.toLowerCase();
          if (pm && ['pnpm', 'yarn', 'npm', 'bun'].includes(pm)) {
            detectedPackageManager = pm;
          }
        }
      } catch { /* ignore */ }
    }

    // 2. Workspace config file (pnpm-workspace.yaml → pnpm)
    if (!detectedPackageManager) {
      if (await _pathExists(path.join(rootDir, 'pnpm-workspace.yaml'))) {
        detectedPackageManager = 'pnpm';
      }
    }

    // 3. Lockfile presence
    if (!detectedPackageManager) {
      if (await _pathExists(path.join(rootDir, 'pnpm-lock.yaml'))) {
        detectedPackageManager = 'pnpm';
      } else if (await _pathExists(path.join(rootDir, 'yarn.lock'))) {
        detectedPackageManager = 'yarn';
      } else if (await _pathExists(path.join(rootDir, 'package-lock.json'))) {
        detectedPackageManager = 'npm';
      } else if (
        // Bun 1.2+ writes the text `bun.lock` by default; older releases wrote binary `bun.lockb`.
        (await _pathExists(path.join(rootDir, 'bun.lock'))) ||
        (await _pathExists(path.join(rootDir, 'bun.lockb')))
      ) {
        detectedPackageManager = 'bun';
      }
    }
  } catch { /* detection is best-effort */ }

  // ── Parse the root lockfile once ──
  // A lockfile gives each dependency's EXACT installed version, which is more accurate than the
  // registry's best-match for the declared range and is the only source of a resolved version when
  // offline. One root lockfile covers a whole (mono)repo, so parse it once and share it.
  const lockIo: LockfileIo = {
    exists: (p) => (cache ? cache.pathExists(p) : pathExists(p)),
    readText: (p) => (cache ? cache.readTextFile(p) : readTextFile(p)),
    readJson: <T>(p: string) => (cache ? cache.readJsonFile<T>(p) : readJsonFile<T>(p)),
  };
  const lockIndex = await loadNpmLockIndex(rootDir, lockIo).catch((err: unknown) => {
    rethrowLockfileParseError(err);
    return null;
  });

  // One root catalog for the whole scan. `catalog:` is not a semver range, so
  // resolving it here is what lets those dependencies be scored at all.
  const pnpmCatalogs = await loadPnpmCatalogs(rootDir, cache);

  const STUCK_TIMEOUT_MS = projectScanTimeout ?? cache?.projectScanTimeout ?? 180_000;
  const cores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length || 4;
  const projectConcurrency = Math.max(2, Math.min(16, cores * 2));
  const projectSem = new Semaphore(projectConcurrency);

  // ── Pre-warm npm cache ──
  // Collect ALL npm package names across every package.json up-front and
  // prefetch their registry metadata in bulk *before* entering the
  // per-project timeout loop.  Without this, projects with many deps
  // (e.g. 70+ packages) can spend the entire timeout budget on `npm view`
  // network calls and get auto-excluded even though they aren't stuck.
  const allNpmPkgs = new Set<string>();
  await Promise.all(packageJsonFiles.map(async (pjPath) => {
    try {
      const pj: PackageJson = cache
        ? await cache.readJsonFile<PackageJson>(pjPath)
        : await readJsonFile<PackageJson>(pjPath);
      const depSections = [pj.dependencies, pj.devDependencies, pj.peerDependencies, pj.optionalDependencies];
      for (const deps of depSections) {
        if (!deps) continue;
        for (const [pkg, spec] of Object.entries(deps)) {
          const resolved = installTargetForSpec(pkg, spec, pnpmCatalogs);
          if (resolved.kind === 'registry') allNpmPkgs.add(resolved.target.registryName);
        }
      }
    } catch {
      // Ignore unreadable package.json — scanOnePackageJson will handle errors
    }
  }));

  if (allNpmPkgs.size > 0) {
    try {
      await npmCache.prefetch([...allNpmPkgs]);
    } catch {
      // Best-effort — per-project scans will retry individually
    }
  }

  const scannedProjects = await Promise.all(packageJsonFiles.map(async (pjPath) => projectSem.run(async () => {
    try {
      const scanPromise = scanOnePackageJson(pjPath, rootDir, npmCache, cache, catalog, lockIndex, pnpmCatalogs);
      const result = await withTimeout(scanPromise, STUCK_TIMEOUT_MS);
      if (result.ok) {
        return result.value;
      }

      // Timed out — record stuck path for auto-exclude
      const relPath = path.relative(rootDir, path.dirname(pjPath));
      if (cache) {
        cache.addStuckPath(relPath || '.');
      }
      console.error(`Timeout scanning ${pjPath} (>${STUCK_TIMEOUT_MS / 1000}s) — skipped`);
      if (cache?.shouldShowTimeoutHint()) {
        console.error(`  Tip: increase projectScanTimeout in vibgrate.config.ts (or --project-scan-timeout <seconds>) for large projects`);
      }
      return null;
    } catch (e: unknown) {
      rethrowLockfileParseError(e);
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`Error scanning ${pjPath}: ${msg}`);
      return null;
    }
  })));

  for (const project of scannedProjects) {
    if (!project) continue;
    results.push(project);
    packageNameToPath.set(project.name, project.path);
  }

  // Resolve workspace dependencies: find dependencies that reference other local packages
  for (const project of results) {
    const workspaceRefs: ProjectReference[] = [];

    for (const dep of project.dependencies) {
      // Check if this dependency is another project in the workspace
      const depPath = packageNameToPath.get(dep.package);
      if (depPath && depPath !== project.path) {
        workspaceRefs.push({
          path: depPath,
          name: dep.package,
          refType: 'workspace',
        });
      }
    }

    if (workspaceRefs.length > 0) {
      project.projectReferences = workspaceRefs;
    }

    // Attach the detected root-level package manager to every project
    if (detectedPackageManager) {
      project.packageManager = detectedPackageManager;
    }
  }

  // A directory that has a lockfile and no package.json is still a project:
  // the lockfile is the install. Direct importer rows go on the project;
  // every other resolved package is added later as a vulnerability target.
  if (results.length === 0 && lockIndex && (lockIndex.directs().length > 0 || lockIndex.graph().nodes.size > 0)) {
    const directs = lockIndex.directs();
    results.push({
      type: 'node',
      path: '.',
      name: directoryFallbackName(rootDir),
      ...(detectedPackageManager ? { packageManager: detectedPackageManager } : {}),
      frameworks: [],
      dependencies: directs.map((row) => ({
        package: row.name,
        section: 'dependencies' as const,
        currentSpec: row.version,
        resolvedVersion: row.version,
        latestStable: null,
        latestSatisfying: null,
        majorsBehind: null,
        drift: 'unknown' as const,
      })),
      dependencyAgeBuckets: { current: 0, oneBehind: 0, twoPlusBehind: 0, unknown: directs.length },
      dependencyCount: directs.length,
    });
  }

  return results;
}

async function scanOnePackageJson(
  packageJsonPath: string,
  rootDir: string,
  npmCache: NpmCache,
  cache: FileCache | undefined,
  catalog: RuntimeCatalog,
  lockIndex: NpmLockIndex | null = null,
  pnpmCatalogs: PnpmCatalogs = EMPTY_PNPM_CATALOGS,
): Promise<ProjectScan> {
  const pj = cache
    ? await cache.readJsonFile<PackageJson>(packageJsonPath)
    : await readJsonFile<PackageJson>(packageJsonPath);
  const absProjectPath = path.dirname(packageJsonPath);
  const projectPath = path.relative(rootDir, absProjectPath) || '.';
  const manifestPath = normalizeLicenseSourcePath(path.relative(rootDir, packageJsonPath));

  // Detect Node runtime version. `engines.node` wins; otherwise fall back to
  // volta, then the version files many repos use to pin the runtime.
  const nodeEngine = pj.engines?.node || await nodeRuntimeFromPins(pj, absProjectPath, cache, catalog);
  let runtimeLatest: string | undefined;
  let runtimeMajorsBehind: number | undefined;
  let runtimeEol: boolean | null | undefined;
  let runtimeEolDate: string | undefined;

  if (nodeEngine) {
    const latest = latestLts(catalog, 'nodejs');
    const parsed = semver.minVersion(nodeEngine);
    if (latest && parsed) {
      const currentMajor = semver.major(parsed);
      runtimeLatest = `${latest.major}.0.0`;
      runtimeMajorsBehind = Math.max(0, latest.major - currentMajor);
    }
    runtimeEol = runtimeEolStatus(catalog, 'node', nodeEngine);
    const cycle = extractCycle('node', nodeEngine);
    if (cycle) runtimeEolDate = eolDate(catalog, 'nodejs', cycle);
  }

  // Collect dependencies from all sections
  const sections: { name: DepSection; deps?: Record<string, string> }[] = [
    { name: 'dependencies', deps: pj.dependencies },
    { name: 'devDependencies', deps: pj.devDependencies },
    { name: 'peerDependencies', deps: pj.peerDependencies },
    { name: 'optionalDependencies', deps: pj.optionalDependencies },
  ];

  const dependencies: DependencyRow[] = [];
  const frameworks: DetectedFramework[] = [];
  const buckets = { current: 0, oneBehind: 0, twoPlusBehind: 0, unknown: 0 };

  // Collect all dep promises first for parallel resolution.
  // An `npm:` alias fetches the target package and satisfies the target range;
  // the row still uses the manifest key and the original spec text.
  // A pnpm `catalog:` spec is replaced by its catalog range before that, and
  // `currentSpec` stays the text written in package.json. A catalog spec with
  // no entry stays on the report with an unknown version.
  const depEntries: {
    pkg: string;
    section: DepSection;
    spec: string;
    lockSpec: string;
    registryName: string;
    range: string;
    registryPackage?: string;
  }[] = [];
  const unresolvedCatalog: { pkg: string; section: DepSection; spec: string }[] = [];
  for (const s of sections) {
    if (!s.deps) continue;
    for (const [pkg, spec] of Object.entries(s.deps)) {
      const resolved = installTargetForSpec(pkg, spec, pnpmCatalogs);
      if (resolved.kind === 'unresolved') {
        unresolvedCatalog.push({ pkg, section: s.name, spec });
        continue;
      }
      if (resolved.kind === 'skip') continue;
      depEntries.push({ pkg, section: s.name, spec, lockSpec: resolved.lockSpec, ...resolved.target });
    }
  }

  // Warm cache in batch to reduce npm process/network overhead.
  await npmCache.prefetch(depEntries.map((entry) => entry.registryName));

  // Resolve metadata from cache (misses transparently fetch as needed).
  const metaPromises = depEntries.map(async (entry) => {
    const meta = await npmCache.get(entry.registryName);
    return { ...entry, meta };
  });

  const resolved = await Promise.all(metaPromises);

  for (const { pkg, section, spec, meta, range: declaredRange, registryPackage, registryName, lockSpec } of resolved) {
    // Latest stable release that still satisfies the declared range — the best
    // version an install could bring in without editing the manifest. Aliases
    // satisfy the target range (`^4.2.0`), not the raw `npm:` text. Catalog
    // specs satisfy the range from pnpm-workspace.yaml, not `catalog:`.
    const latestSatisfying = meta.stableVersions.length > 0
      ? semver.maxSatisfying(meta.stableVersions, declaredRange) ?? null
      : null;
    // Prefer the lockfile's EXACT installed version (authoritative + works
    // offline) — but only while it still satisfies the declared range. Once the
    // user edits the spec past the lock (bumped package.json, not yet
    // installed), the lock entry describes the OLD dependency; keeping it would
    // freeze the reported drift until the next install. An unparseable range
    // keeps the lock (satisfaction is undecidable, and the lock is still the
    // installed truth).
    // Lockfiles key an alias by the manifest name (`node_modules/<alias>`,
    // `alias@npm:target@range`), so resolve with that name and the spec the
    // installer used. For a catalog dependency that spec is the resolved range.
    const lockedVersion = lockIndex?.resolve(pkg, lockSpec) ?? null;
    const range = semver.validRange(declaredRange);
    const lockUsable =
      !!lockedVersion &&
      !!semver.valid(lockedVersion) &&
      (!range || semver.satisfies(lockedVersion, range, { includePrerelease: true }));
    const resolvedVersion = lockUsable ? lockedVersion : latestSatisfying;

    const lag = classifyNpmVersionLag(resolvedVersion, meta.latestStableOverall);
    const latestStable = lag.reportedLatest;
    const majorsBehind = lag.majorsBehind;
    const drift: DependencyRow['drift'] = lag.drift;
    if (lag.bucket === 'current') buckets.current++;
    else if (lag.bucket === 'oneBehind') buckets.oneBehind++;
    else if (lag.bucket === 'twoPlusBehind') buckets.twoPlusBehind++;
    else buckets.unknown++;

    const ageDays = ageDaysBetween(resolvedVersion, latestStable, meta.releaseDates);
    const libyears = daysToLibyears(ageDays);

    // Abandonment (driftscore-3.0 §6.1): the *latest* release itself is old — the
    // package has stopped moving ("no pulse"), even if you're on that latest
    // version. Uses the registry publish dates already fetched for libyears, so
    // there is no extra request. Fires the abandoned floor (drift ≥ 50).
    const latestIso = latestStable ? meta.releaseDates?.[latestStable] : undefined;
    let abandoned = false;
    if (latestIso) {
      const publishedMs = Date.parse(latestIso);
      if (!Number.isNaN(publishedMs)) {
        abandoned = (Date.now() - publishedMs) / MS_PER_DAY > ABANDONED_MAX_DAYS;
      }
    }

    dependencies.push({
      package: pkg,
      section,
      currentSpec: spec,
      resolvedVersion,
      latestStable,
      latestSatisfying,
      majorsBehind,
      drift,
      license: buildDependencyLicense(meta.license, 'registry', manifestPath),
      ageDays,
      libyears,
      ...(abandoned ? { abandoned: true } : {}),
      ...(registryPackage ? { registryPackage } : {}),
    });

    // Detect known frameworks from the package that is actually installed.
    if (registryName in KNOWN_FRAMEWORKS) {
      frameworks.push({
        name: KNOWN_FRAMEWORKS[registryName]!,
        currentVersion: resolvedVersion,
        latestVersion: latestStable,
        majorsBehind,
      });
    }
  }

  // Catalog protocol with no resolvable range: keep the dependency visible.
  for (const entry of unresolvedCatalog) {
    dependencies.push({
      package: entry.pkg,
      section: entry.section,
      currentSpec: entry.spec,
      resolvedVersion: null,
      latestStable: null,
      majorsBehind: null,
      drift: 'unknown',
      license: buildDependencyLicense(null, 'none', manifestPath),
    });
    buckets.unknown++;
  }

  // Record workspace: protocol dependencies (not resolved via npm registry,
  // but needed so the workspace-reference resolution loop can discover edges)
  for (const s of sections) {
    if (!s.deps) continue;
    for (const [pkg, spec] of Object.entries(s.deps)) {
      if (!spec.trim().startsWith('workspace:')) continue;
      dependencies.push({
        package: pkg,
        section: s.name,
        currentSpec: spec,
        resolvedVersion: null,
        latestStable: null,
        majorsBehind: null,
        drift: 'unknown',
        license: buildDependencyLicense(null, 'none', manifestPath),
      });
      buckets.unknown++;
    }
  }

  // Sort: worst drift first
  dependencies.sort((a, b) => {
    const order = { 'major-behind': 0, 'minor-behind': 1, 'current': 2, 'unknown': 3 };
    const diff = (order[a.drift] ?? 9) - (order[b.drift] ?? 9);
    if (diff !== 0) return diff;
    return compareCodeUnits(a.package, b.package);
  });

  // Count files in project directory (use cached walk to avoid redundant I/O)
  let fileCount: number | undefined;
  try {
    fileCount = cache
      ? await cache.countFilesUnder(rootDir, absProjectPath)
      : undefined;
  } catch {
    // Ignore file count errors
  }

  return {
    type: 'node',
    path: projectPath,
    name: nonEmptyManifestString(pj.name) ?? directoryFallbackName(absProjectPath),
    runtime: nodeEngine,
    runtimeLatest,
    runtimeMajorsBehind,
    runtimeEol,
    runtimeEolDate,
    frameworks,
    dependencies,
    dependencyAgeBuckets: buckets,
    libyears: aggregateLibyears(dependencies.map((d) => d.libyears)) ?? undefined,
    fileCount,
  };
}
