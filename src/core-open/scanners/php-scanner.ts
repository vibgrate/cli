// VENDORED from @vibgrate/core-open (packages/vibgrate-core-open) by
// scripts/vendor-core-open.mjs. Do not edit here — change the source package
// and re-run the vendor script. Apache-2.0.
import * as path from 'node:path';
import * as semver from 'semver';
import { FileCache, pathExists, readJsonFile, readTextFile } from '../utils/fs.js';
import { recordedSemver } from '../utils/recorded-semver.js';
import { LockfileParseError, rethrowLockfileParseError } from '../utils/lockfile-parse.js';
import { lockfileWarningPath, noteComposerLock, withLockfileNotes } from '../utils/lockfile-unknown.js';
import { withTimeout } from '../utils/timeout.js';
import { ComposerCache } from './composer-cache.js';
import { latestStable } from '../runtimes/catalog.js';
import { BUNDLED_RUNTIME_CATALOG } from '../runtimes/snapshot.js';
import type { RuntimeCatalog } from '../runtimes/types.js';
import type { ProjectScan, DependencyRow, DetectedFramework } from '../types.js';
import { compareCodeUnits } from '../utils/code-unit.js';

/** Well-known PHP frameworks / libraries to track */
const KNOWN_PHP_FRAMEWORKS: Record<string, string> = {
  // ── Web Frameworks ──
  'laravel/framework': 'Laravel',
  'symfony/symfony': 'Symfony',
  'symfony/http-foundation': 'Symfony HttpFoundation',
  'cakephp/cakephp': 'CakePHP',
  'yiisoft/yii2': 'Yii 2',
  'codeigniter4/framework': 'CodeIgniter',
  'slim/slim': 'Slim',
  'laminas/laminas-mvc': 'Laminas',

  // ── WordPress ──
  'roots/wordpress': 'WordPress',
  'johnpbloch/wordpress': 'WordPress Core',

  // ── Database & ORM ──
  'doctrine/orm': 'Doctrine ORM',
  'doctrine/dbal': 'Doctrine DBAL',
  'illuminate/database': 'Laravel Eloquent',
  'propel/propel': 'Propel',

  // ── Testing ──
  'phpunit/phpunit': 'PHPUnit',
  'pestphp/pest': 'Pest',
  'behat/behat': 'Behat',
  'codeception/codeception': 'Codeception',
  'mockery/mockery': 'Mockery',

  // ── HTTP Client ──
  'guzzlehttp/guzzle': 'Guzzle',
  'symfony/http-client': 'Symfony HttpClient',

  // ── Templating ──
  'twig/twig': 'Twig',
  'smarty/smarty': 'Smarty',
  'league/plates': 'Plates',

  // ── Authentication ──
  'firebase/php-jwt': 'PHP-JWT',
  'lcobucci/jwt': 'JWT',

  // ── API ──
  'league/fractal': 'Fractal',
  'api-platform/core': 'API Platform',

  // ── CLI ──
  'symfony/console': 'Symfony Console',

  // ── Logging ──
  'monolog/monolog': 'Monolog',

  // ── Utilities ──
  'nesbot/carbon': 'Carbon',
  'ramsey/uuid': 'UUID',
  'vlucas/phpdotenv': 'PHP dotenv',

  // ── Code Quality ──
  'phpstan/phpstan': 'PHPStan',
  'vimeo/psalm': 'Psalm',
  'friendsofphp/php-cs-fixer': 'PHP CS Fixer',
  'squizlabs/php_codesniffer': 'PHP_CodeSniffer',
};

interface PhpDependency {
  name: string;
  version: string;
  isDev: boolean;
}

/**
 * Parse composer.json to extract dependencies.
 */
async function parseComposerJson(filePath: string, cache?: FileCache): Promise<{
  phpVersion?: string;
  deps: PhpDependency[];
}> {
  const data = cache 
    ? await cache.readJsonFile(filePath)
    : await readJsonFile(filePath) as any;
  
  const deps = new Map<string, PhpDependency>();
  let phpVersion: string | undefined;

  // Prefer require.php (declared support range). When it is missing, fall back
  // to config.platform.php — many projects pin the deploy runtime there only (#647).
  if (data.require?.php) {
    phpVersion = data.require.php;
  } else if (typeof data.config?.platform?.php === 'string') {
    phpVersion = data.config.platform.php;
  }

  // Production rows are recorded first. A name that also appears in
  // `require-dev` stays a production row, and this declaration supplies the spec.
  if (data.require && typeof data.require === 'object') {
    for (const [name, version] of Object.entries(data.require)) {
      rememberComposerDep(deps, name, version, false);
    }
  }

  if (data['require-dev'] && typeof data['require-dev'] === 'object') {
    for (const [name, version] of Object.entries(data['require-dev'])) {
      rememberComposerDep(deps, name, version, true);
    }
  }

  return { phpVersion, deps: [...deps.values()] };
}

/**
 * Composer's platform packages, which are not on Packagist: `php` and its variants, `hhvm`,
 * `ext-*`, `lib-*`, `composer`, `composer-plugin-api` and `composer-runtime-api`.
 * Matches the same names as Composer's `PlatformRepository::PLATFORM_PACKAGE_REGEX`, written so the
 * `ext-`/`lib-` part cannot backtrack: a separator is required between two runs of letters and digits.
 */
const COMPOSER_PLATFORM_PACKAGE =
  /^(?:php(?:-64bit|-ipv6|-zts|-debug)?|hhvm|(?:ext|lib)-[a-z0-9]+(?:[_.-][a-z0-9]+)*|composer(?:-(?:plugin|runtime)-api)?)$/i;

export function isComposerPlatformPackage(name: string): boolean {
  return COMPOSER_PLATFORM_PACKAGE.test(name);
}

/** Skip platform requirements. A name in both tables is stored once, as production. */
function rememberComposerDep(
  deps: Map<string, PhpDependency>,
  name: string,
  version: unknown,
  isDev: boolean,
): void {
  if (isComposerPlatformPackage(name)) return;
  const row: PhpDependency = { name, version: String(version), isDev };
  const existing = deps.get(name);
  if (!existing) {
    deps.set(name, row);
    return;
  }
  if (existing.isDev && !isDev) deps.set(name, row);
}

/**
 * Parse composer.lock to get exact resolved versions.
 */
async function parseComposerLock(filePath: string, cache?: FileCache): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  
  let data: { packages?: Array<{ name?: string; version?: string }>; 'packages-dev'?: Array<{ name?: string; version?: string }> };
  try {
    data = cache
      ? await cache.readJsonFile(filePath)
      : await readJsonFile(filePath);
  } catch (err) {
    rethrowLockfileParseError(err);
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return resolved;
    throw new LockfileParseError(filePath, 'JSON');
  }

  try {
    withLockfileNotes(undefined, (bucket) => {
      noteComposerLock(data, lockfileWarningPath(filePath), bucket);
      // Parse packages
      for (const pkg of (data.packages ?? []) as Array<{ name?: string; version?: string }>) {
        if (pkg.name && pkg.version) {
          resolved.set(pkg.name, pkg.version);
        }
      }

      // Parse dev packages
      for (const pkg of (data['packages-dev'] ?? []) as Array<{ name?: string; version?: string }>) {
        if (pkg.name && pkg.version) {
          resolved.set(pkg.name, pkg.version);
        }
      }
      return resolved;
    });
  } catch (err) {
    rethrowLockfileParseError(err);
    throw new LockfileParseError(filePath, 'JSON');
  }
  
  return resolved;
}

/**
 * Extract PHP version number from constraint string.
 * Examples:
 *   "^8.2" → "8.2"
 *   ">=8.1" → "8.1"
 *   "8.3.*" → "8.3"
 */
function extractPhpVersion(constraint: string): string | undefined {
  const match = constraint.match(/(\d+)\.(\d+)/);
  return match?.[0];
}

/**
 * A phpenv or asdf version token: `8.3`, `8.3.12`, or a tagged release such
 * as `8.4.0RC1`, with an optional leading `v` dropped. `system`, `latest` and
 * a bare major such as `8` do not match, since the runtime is major.minor.
 */
const PHP_PIN_VERSION = /^v?(\d+\.\d+(?:\.\d+)?(?:(?:alpha|beta|RC)\d+)?)$/i;

function phpPinVersion(token: string): string | undefined {
  return PHP_PIN_VERSION.exec(token)?.[1];
}

/** Non-blank, non-comment lines, with an end-of-line `#` comment removed. */
function phpPinFileLines(content: string): string[] {
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const lines: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (line) lines.push(line);
  }
  return lines;
}

/**
 * Runtime from a phpenv `.php-version` file.
 * Only the first non-blank, non-comment line is read. A non-version value
 * such as `system` yields no runtime.
 */
export function phpVersionFromPhpVersionFile(content: string): string | undefined {
  const line = phpPinFileLines(content)[0];
  if (!line) return undefined;
  return phpPinVersion(line.split(/\s+/)[0]!);
}

/**
 * Runtime from an asdf `.tool-versions` `php` entry.
 * The first version token on that line wins (`php 8.3.12 8.2.20` →
 * `8.3.12`). A non-version token such as `system` is skipped. A later
 * `php` line is used only when the earlier one has no version token.
 */
export function phpVersionFromToolVersions(content: string): string | undefined {
  for (const line of phpPinFileLines(content)) {
    const parts = line.split(/\s+/);
    if (parts[0]!.toLowerCase() !== 'php') continue;
    for (const part of parts.slice(1)) {
      const pin = phpPinVersion(part);
      if (pin) return pin;
    }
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
 * Interpreter pin for a project whose composer.json declares neither
 * `require.php` nor `config.platform.php`. `.php-version` wins over
 * `.tool-versions`.
 */
async function phpRuntimeFromPinFiles(
  dir: string,
  cache: FileCache | undefined,
): Promise<string | undefined> {
  const phpVersionFile = await readOptionalProjectFile(dir, '.php-version', cache);
  if (phpVersionFile !== undefined) {
    const pinned = phpVersionFromPhpVersionFile(phpVersionFile);
    if (pinned) return pinned;
  }
  const toolVersions = await readOptionalProjectFile(dir, '.tool-versions', cache);
  if (toolVersions === undefined) return undefined;
  return phpVersionFromToolVersions(toolVersions);
}

// ── PHP project file names ──

const PHP_MANIFEST_FILES = new Set([
  'composer.json',
]);

/**
 * Discover and scan all PHP projects in the workspace.
 */
export async function scanPhpProjects(
  rootDir: string,
  composerCache: ComposerCache,
  cache?: FileCache,
  projectScanTimeout?: number,
  catalog: RuntimeCatalog = BUNDLED_RUNTIME_CATALOG,
): Promise<ProjectScan[]> {
  // Find composer.json files
  const manifestFiles = cache
    ? await cache.findFiles(rootDir, (name) => PHP_MANIFEST_FILES.has(name))
    : await findPhpManifests(rootDir);

  const results: ProjectScan[] = [];
  const STUCK_TIMEOUT_MS = projectScanTimeout ?? cache?.projectScanTimeout ?? 180_000;

  for (const manifestFile of manifestFiles) {
    const dir = path.dirname(manifestFile);
    try {
      const scanPromise = scanOnePhpProject(dir, manifestFile, rootDir, composerCache, cache, catalog);
      const result = await withTimeout(scanPromise, STUCK_TIMEOUT_MS);
      if (result.ok) {
        results.push(result.value);
      } else {
        const relPath = path.relative(rootDir, dir);
        if (cache) cache.addStuckPath(relPath || '.');
        console.error(`Timeout scanning PHP project ${dir} (>${STUCK_TIMEOUT_MS / 1000}s) — skipped`);
        if (cache?.shouldShowTimeoutHint()) {
          console.error(`  Tip: increase projectScanTimeout in vibgrate.config.ts (or --project-scan-timeout <seconds>) for large projects`);
        }
      }
    } catch (e: unknown) {
      rethrowLockfileParseError(e);
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`Error scanning PHP project ${dir}: ${msg}`);
    }
  }

  return results;
}

async function findPhpManifests(rootDir: string): Promise<string[]> {
  const { findFiles } = await import('../utils/fs.js');
  return findFiles(rootDir, (name) => PHP_MANIFEST_FILES.has(name));
}

async function scanOnePhpProject(
  dir: string,
  manifestFile: string,
  rootDir: string,
  composerCache: ComposerCache,
  cache: FileCache | undefined,
  catalog: RuntimeCatalog,
): Promise<ProjectScan> {
  const relDir = path.relative(rootDir, dir) || '.';
  const projectName = path.basename(dir === rootDir ? rootDir : dir);
  
  const { phpVersion: composerPhpVersion, deps: allDeps } = await parseComposerJson(manifestFile, cache);
  // require.php and config.platform.php win. A project that pins the
  // interpreter only in phpenv's .php-version or asdf's .tool-versions
  // otherwise reports no runtime and no runtime lag (#710).
  const phpVersionConstraint = composerPhpVersion || await phpRuntimeFromPinFiles(dir, cache);
  
  // Try to read composer.lock for exact versions
  const lockPath = path.join(dir, 'composer.lock');
  let resolvedVersions = new Map<string, string>();
  try {
    resolvedVersions = await parseComposerLock(lockPath, cache);
  } catch (err) {
    rethrowLockfileParseError(err);
  }
  
  // Packagist lookups and drift buckets stay on production rows.
  // Development rows are still emitted, and they do not change those buckets.
  const prodDeps = allDeps.filter(d => !d.isDev);
  
  // Determine PHP runtime version lag
  let runtimeMajorsBehind: number | undefined;
  let runtimeLatest: string | undefined;
  let phpVersion: string | undefined;

  if (phpVersionConstraint) {
    phpVersion = extractPhpVersion(phpVersionConstraint);
    if (phpVersion) {
      const verMatch = phpVersion.match(/(\d+)\.(\d+)/);
      if (verMatch) {
        const reqMajor = parseInt(verMatch[1]!, 10);
        const reqMinor = parseInt(verMatch[2]!, 10);
        const latestPhp = latestStable(catalog, 'php');
        if (latestPhp) {
          if (reqMajor === latestPhp.major) {
            runtimeMajorsBehind = Math.max(0, latestPhp.minor - reqMinor);
          } else if (reqMajor < latestPhp.major) {
            runtimeMajorsBehind = latestPhp.minor + (latestPhp.major - reqMajor) * 10;
          }
          runtimeLatest = `${latestPhp.major}.${latestPhp.minor}`;
        }
      }
    }
  }

  // Resolve dependencies
  const dependencies: DependencyRow[] = [];
  const frameworks: DetectedFramework[] = [];
  const buckets = { current: 0, oneBehind: 0, twoPlusBehind: 0, unknown: 0 };

  // Fetch all metadata in parallel
  const metaPromises = prodDeps.map(async (dep) => {
    const meta = await composerCache.get(dep.name);
    return { dep, meta };
  });

  const resolved = await Promise.all(metaPromises);

  for (const { dep, meta } of resolved) {
    // Use resolved version if available
    const resolvedVersionStr = resolvedVersions.get(dep.name);
    const resolvedVersion = resolvedVersionStr ? recordedSemver(resolvedVersionStr) : null;
    const latestStable = meta.latestStableOverall;

    let majorsBehind: number | null = null;
    let drift: DependencyRow['drift'] = 'unknown';

    if (resolvedVersion && latestStable) {
      const currentMajor = semver.major(resolvedVersion);
      const latestMajor = semver.major(latestStable);
      majorsBehind = latestMajor - currentMajor;

      if (majorsBehind === 0) {
        drift = semver.eq(resolvedVersion, latestStable) ? 'current' : 'minor-behind';
      } else if (majorsBehind > 0) {
        drift = 'major-behind';
      } else {
        drift = 'current'; // somehow ahead
      }

      if (majorsBehind <= 0) buckets.current++;
      else if (majorsBehind === 1) buckets.oneBehind++;
      else buckets.twoPlusBehind++;
    } else {
      buckets.unknown++;
    }

    dependencies.push({
      package: dep.name,
      section: 'dependencies',
      currentSpec: dep.version,
      resolvedVersion,
      latestStable,
      majorsBehind,
      drift,
    });

    // Development packages are not production frameworks.
    if (dep.name in KNOWN_PHP_FRAMEWORKS) {
      frameworks.push({
        name: KNOWN_PHP_FRAMEWORKS[dep.name]!,
        currentVersion: resolvedVersion,
        latestVersion: latestStable,
        majorsBehind,
      });
    }
  }

  for (const dep of allDeps) {
    if (!dep.isDev) continue;
    const resolvedVersionStr = resolvedVersions.get(dep.name);
    const resolvedVersion = resolvedVersionStr ? recordedSemver(resolvedVersionStr) : null;
    dependencies.push({
      package: dep.name,
      section: 'devDependencies',
      currentSpec: dep.version,
      resolvedVersion,
      latestStable: null,
      majorsBehind: null,
      drift: 'unknown',
    });
  }

  // Sort: worst drift first
  dependencies.sort((a, b) => {
    const order = { 'major-behind': 0, 'minor-behind': 1, 'current': 2, 'unknown': 3 };
    const diff = (order[a.drift] ?? 9) - (order[b.drift] ?? 9);
    if (diff !== 0) return diff;
    return compareCodeUnits(a.package, b.package);
  });

  // Count files
  let fileCount: number | undefined;
  try {
    fileCount = cache ? await cache.countFilesUnder(rootDir, dir) : undefined;
  } catch { /* ignore */ }

  return {
    type: 'php',
    path: relDir,
    name: projectName,
    runtime: phpVersion,
    runtimeLatest,
    runtimeMajorsBehind,
    frameworks,
    dependencies,
    dependencyAgeBuckets: buckets,
    fileCount,
  };
}
