// VENDORED from @vibgrate/core-open (packages/vibgrate-core-open) by
// scripts/vendor-core-open.mjs. Do not edit here — change the source package
// and re-run the vendor script. Apache-2.0.
import { realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import * as semver from 'semver';
import { readTextFile, readJsonFile, pathExists, FileCache } from '../utils/fs.js';
import { recordedSemver, splitBuildMetadata } from '../utils/recorded-semver.js';
import { rethrowLockfileParseError } from '../utils/lockfile-parse.js';
import { loadPythonLockIndex, type PythonLockIndex } from './python-lockfile.js';
import type { LockfileIo } from './npm-lockfile.js';
import { withTimeout } from '../utils/timeout.js';
import { PyPICache } from './pypi-cache.js';
import { latestStable, runtimeEolStatus, extractCycle, eolDate } from '../runtimes/catalog.js';
import { BUNDLED_RUNTIME_CATALOG } from '../runtimes/snapshot.js';
import type { RuntimeCatalog } from '../runtimes/types.js';
import type { ProjectScan, DependencyRow, DetectedFramework, DepSection } from '../types.js';
import { compareCodeUnits } from '../utils/code-unit.js';

/** Well-known Python frameworks / libraries to track */
const KNOWN_PYTHON_FRAMEWORKS: Record<string, string> = {
  // ── Web Frameworks ──
  'django': 'Django',
  'flask': 'Flask',
  'fastapi': 'FastAPI',
  'starlette': 'Starlette',
  'tornado': 'Tornado',
  'bottle': 'Bottle',
  'sanic': 'Sanic',
  'falcon': 'Falcon',
  'aiohttp': 'aiohttp',
  'quart': 'Quart',
  'litestar': 'Litestar',
  'robyn': 'Robyn',

  // ── ORM & Database ──
  'sqlalchemy': 'SQLAlchemy',
  'django-rest-framework': 'DRF',
  'djangorestframework': 'DRF',
  'peewee': 'Peewee',
  'tortoise-orm': 'Tortoise ORM',
  'sqlmodel': 'SQLModel',
  'pony': 'Pony ORM',
  'alembic': 'Alembic',
  'psycopg2': 'psycopg2',
  'psycopg2-binary': 'psycopg2',
  'psycopg': 'psycopg3',
  'asyncpg': 'asyncpg',
  'pymongo': 'PyMongo',
  'motor': 'Motor',
  'redis': 'redis-py',
  'celery': 'Celery',
  'boto3': 'AWS SDK (boto3)',
  'botocore': 'AWS SDK (botocore)',

  // ── Data Science & ML ──
  'numpy': 'NumPy',
  'pandas': 'pandas',
  'scipy': 'SciPy',
  'scikit-learn': 'scikit-learn',
  'tensorflow': 'TensorFlow',
  'torch': 'PyTorch',
  'keras': 'Keras',
  'matplotlib': 'Matplotlib',
  'seaborn': 'Seaborn',
  'plotly': 'Plotly',
  'polars': 'Polars',
  'dask': 'Dask',
  'xgboost': 'XGBoost',
  'lightgbm': 'LightGBM',
  'transformers': 'Transformers (HF)',
  'langchain': 'LangChain',
  'openai': 'OpenAI SDK',

  // ── Testing ──
  'pytest': 'pytest',
  'unittest2': 'unittest2',
  'nose2': 'nose2',
  'tox': 'tox',
  'hypothesis': 'Hypothesis',
  'factory-boy': 'factory_boy',
  'faker': 'Faker',
  'coverage': 'Coverage.py',
  'responses': 'responses',
  'httpx': 'HTTPX',

  // ── Async & Tasks ──
  'uvicorn': 'Uvicorn',
  'gunicorn': 'Gunicorn',
  'hypercorn': 'Hypercorn',
  'dramatiq': 'Dramatiq',
  'rq': 'RQ',
  'huey': 'Huey',

  // ── Auth & Security ──
  'pyjwt': 'PyJWT',
  'authlib': 'Authlib',
  'python-jose': 'python-jose',
  'passlib': 'Passlib',
  'cryptography': 'cryptography',

  // ── Serialization & Validation ──
  'pydantic': 'Pydantic',
  'marshmallow': 'Marshmallow',
  'attrs': 'attrs',
  'cerberus': 'Cerberus',
  'msgpack': 'msgpack',
  'protobuf': 'protobuf',

  // ── HTTP Clients ──
  'requests': 'Requests',
  'urllib3': 'urllib3',

  // ── DevOps & Infrastructure ──
  'ansible': 'Ansible',
  'fabric': 'Fabric',
  'invoke': 'Invoke',
  'paramiko': 'Paramiko',

  // ── Linting & Formatting ──
  'black': 'Black',
  'ruff': 'Ruff',
  'flake8': 'Flake8',
  'mypy': 'mypy',
  'pylint': 'Pylint',
  'isort': 'isort',
  'bandit': 'Bandit',

  // ── Logging & Observability ──
  'structlog': 'structlog',
  'loguru': 'Loguru',
  'sentry-sdk': 'Sentry SDK',
  'opentelemetry-api': 'OpenTelemetry',
  'prometheus-client': 'prometheus-client',
};

// Latest Python major.minor is resolved at scan time — see runtime-baselines.ts

interface PythonDependency {
  name: string;
  spec: string;
  /** Normalised name for PyPI lookup (lowercase, hyphens) */
  normalisedName: string;
  /**
   * Manifest section. Omitted means `dependencies`.
   * PEP 621 extras and a Poetry inline table with `optional = true`
   * both set `optionalDependencies` on this field.
   * PEP 735 dependency groups, Poetry dependency groups, the legacy
   * Poetry dev-dependencies table, Pipfile `[dev-packages]`, and a
   * requirements file whose name marks it as dev or test set
   * `devDependencies`.
   */
  section?: DepSection;
}

/**
 * Parse a PEP 508 requirement line:
 *   package==1.0.0
 *   package>=1.0,<2.0
 *   package~=1.0
 *   package[extras]==1.0
 *   package ; python_version >= "3.8"
 */
function parseRequirementLine(line: string): PythonDependency | null {
  // pip comments start after whitespace; URL fragments such as #egg= remain part of the spec.
  const trimmed = line.replace(/\s+#.*$/, '').trim();
  // `-r` / `-c` (and their long forms) name other files. They are followed by
  // the requirements loader, not parsed as packages.
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('-')) return null;

  // Strip environment markers (after ;)
  const withoutMarkers = trimmed.split(';')[0]!.trim();

  // Match package name (possibly with extras), then version spec
  const match = withoutMarkers.match(/^([A-Za-z0-9][-A-Za-z0-9_.]*[A-Za-z0-9]?)(?:\[.*?\])?\s*(.*)?$/);
  if (!match) return null;

  const rawName = match[1]!;
  const spec = (match[2] ?? '').trim();

  // Normalise: PEP 503 — lowercase, replace underscores/dots with hyphens
  const normalisedName = rawName.toLowerCase().replace(/[_.]+/g, '-');

  return { name: rawName, spec, normalisedName };
}

/**
 * Extract a pinned version from a PEP 508 spec.
 * Returns the version if pinned (==), or null otherwise.
 */
function extractPinnedVersion(spec: string): string | null {
  const match = spec.match(/^==\s*([^\s,;]+)/);
  return match?.[1] ?? null;
}

/**
 * Convert a PEP 440 version to semver where possible (best-effort).
 */
function pep440ToSemver(ver: string): string | null {
  const stripped = ver.replace(/^[vV]/, '').trim();
  // A `+local` suffix is build metadata, not a PEP 440 pre-release. Test the
  // numeric core only, or `+post.1` / `+build.7` is rejected or truncated.
  const { core, build } = splitBuildMetadata(stripped);
  if (/(?:a\d|b\d|rc\d|alpha|beta|dev|post)/i.test(core)) return null;
  const parts = core.split('.');
  while (parts.length < 3) parts.push('0');
  const v = parts.slice(0, 3).join('.');
  return recordedSemver(build ? `${v}${build}` : v);
}

// ── File parsers ──

/**
 * Section for a requirements file, from its base name.
 *
 * Segments are split on `-`, `_`, and `.`. A `dev` or `test` segment is a
 * development manifest: `requirements-dev.txt`, `requirements_dev.txt`,
 * `requirements-test.txt`, and `dev-requirements.txt`. `requirements.txt`
 * has neither segment and stays production. Which files are discovered or
 * read is a separate decision; this only classifies a file once it is parsed.
 */
export function requirementsManifestSection(fileName: string): DepSection {
  const base = path.basename(fileName).toLowerCase();
  const stem = base.endsWith('.txt') ? base.slice(0, -'.txt'.length) : base;
  for (const segment of stem.split(/[-_.]+/)) {
    if (segment === 'dev' || segment === 'test') return 'devDependencies';
  }
  return 'dependencies';
}

interface RequirementsLoad {
  deps: PythonDependency[];
  /** First exact `==` pin per normalised name, in file order. */
  pins: Map<string, string>;
}

function emptyRequirementsLoad(): RequirementsLoad {
  return { deps: [], pins: new Map() };
}

/**
 * A requirements line that names another file.
 *
 * Accepted forms: `-r <file>`, `-r<file>`, `--requirement <file>`,
 * `--requirement=<file>`, and the same four shapes for `-c` / `--constraint`.
 * A trailing comment introduced by whitespace is not part of the path.
 * Other options (`--index-url`, `-e`) are left untouched.
 */
function parseRequirementsDirective(line: string): { kind: 'requirement' | 'constraint'; file: string } | null {
  const trimmed = line.replace(/\s+#.*$/, '').trim();
  if (!trimmed.startsWith('-')) return null;

  let kind: 'requirement' | 'constraint' | undefined;
  let rawPath = '';
  const longOption = /^--(requirement|constraint)(?:=([^\s].*)|\s+([^\s].*))?$/.exec(trimmed);
  if (longOption) {
    kind = longOption[1] === 'requirement' ? 'requirement' : 'constraint';
    rawPath = (longOption[2] ?? longOption[3] ?? '').trim();
  } else {
    const shortOption = /^-(r|c)(?:\s+([^\s].*)|([^\s].*))$/.exec(trimmed);
    if (!shortOption) return null;
    kind = shortOption[1] === 'r' ? 'requirement' : 'constraint';
    rawPath = (shortOption[2] ?? shortOption[3] ?? '').trim();
  }

  const file = requirementDirectivePath(rawPath);
  if (!file || !kind) return null;
  return { kind, file };
}

/** Strip one matching pair of quotes around a directive path. */
function requirementDirectivePath(raw: string): string | null {
  let file = raw.trim();
  if (!file) return null;
  const quote = file[0];
  if ((quote === '"' || quote === "'") && file.length >= 2 && file.endsWith(quote)) {
    file = file.slice(1, -1).trim();
  }
  return file || null;
}

/**
 * True when `candidate` is the scan root or a path inside it.
 * Both arguments are absolute; `..` has already been collapsed.
 */
function isInsideScanRoot(rootDir: string, candidate: string): boolean {
  const root = path.resolve(rootDir);
  const resolved = path.resolve(candidate);
  if (resolved === root) return true;
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return resolved.startsWith(prefix);
}

/**
 * Absolute path of an included requirements file, or undefined when it
 * cannot be read. The lexical path and the symlink target must both stay
 * inside the scan root. A missing file, a directory, or a path that escapes
 * the root is skipped.
 */
async function resolveRequirementsInclude(
  includingFile: string,
  spec: string,
  rootDir: string,
): Promise<string | undefined> {
  const lexicalRoot = path.resolve(rootDir);
  const lexical = path.resolve(path.dirname(includingFile), spec);
  if (!isInsideScanRoot(lexicalRoot, lexical)) return undefined;
  try {
    // Compare canonical paths so a symlink in the temp directory (or the
    // scan root) does not look like an escape, while a symlink that points
    // outside the tree still does.
    const realRoot = await realpath(lexicalRoot);
    const real = await realpath(lexical);
    if (!isInsideScanRoot(realRoot, real)) return undefined;
    const info = await stat(real);
    if (!info.isFile()) return undefined;
    return real;
  } catch {
    return undefined;
  }
}

async function readRequirementsSource(
  filePath: string,
  cache: FileCache | undefined,
): Promise<string | undefined> {
  try {
    const exists = cache ? await cache.pathExists(filePath) : await pathExists(filePath);
    if (!exists) return undefined;
    return cache ? await cache.readTextFile(filePath) : await readTextFile(filePath);
  } catch {
    return undefined;
  }
}

function mergeConstraintPins(into: Map<string, string>, from: Map<string, string>): void {
  for (const [name, pin] of from) {
    if (!into.has(name)) into.set(name, pin);
  }
}

/** A requirement with no version of its own. A declared specifier is kept. */
function isUnpinnedRequirementSpec(spec: string): boolean {
  const trimmed = spec.trim();
  return trimmed === '' || trimmed === '*';
}

/**
 * Fill versions from constraint files. An exact pin is copied only onto a
 * requirement that does not already name a version. Constraint-only names
 * are not added here.
 */
function applyConstraintPins(deps: PythonDependency[], pins: Map<string, string>): PythonDependency[] {
  if (pins.size === 0) return deps;
  return deps.map((dep) => {
    if (!isUnpinnedRequirementSpec(dep.spec)) return dep;
    const pin = pins.get(dep.normalisedName);
    if (!pin) return dep;
    return { ...dep, spec: `==${pin}` };
  });
}

/**
 * Packages and constraint pins from one requirements file.
 *
 * `-r` / `--requirement` are followed relative to this file and inherit
 * `section` (the top-level manifest name decides dev versus production).
 * `-c` / `--constraint` contribute pins only. `visited` is the set of
 * `mode + path` values already entered from this top-level file, so a cycle
 * stops and a file reached twice in the same role is read once. The caller
 * marks `filePath` visited before parsing.
 */
async function parseRequirementsContent(
  filePath: string,
  content: string,
  rootDir: string,
  section: DepSection,
  mode: 'requirement' | 'constraint',
  visited: Set<string>,
  cache: FileCache | undefined,
): Promise<RequirementsLoad> {
  const deps: PythonDependency[] = [];
  const pins = new Map<string, string>();

  for (const line of content.split(/\r?\n/)) {
    const directive = parseRequirementsDirective(line);
    if (directive) {
      const childMode = mode === 'constraint' || directive.kind === 'constraint' ? 'constraint' : 'requirement';
      const child = await loadIncludedRequirements(
        filePath,
        directive.file,
        rootDir,
        section,
        childMode,
        visited,
        cache,
      );
      if (childMode === 'requirement') deps.push(...child.deps);
      mergeConstraintPins(pins, child.pins);
      continue;
    }

    const dep = parseRequirementLine(line);
    if (!dep) continue;
    if (mode === 'constraint') {
      const pin = extractPinnedVersion(dep.spec);
      if (pin !== null && !pins.has(dep.normalisedName)) pins.set(dep.normalisedName, pin);
      continue;
    }
    deps.push(section === 'dependencies' ? dep : { ...dep, section });
  }

  return { deps, pins };
}

async function loadIncludedRequirements(
  includingFile: string,
  spec: string,
  rootDir: string,
  section: DepSection,
  mode: 'requirement' | 'constraint',
  visited: Set<string>,
  cache: FileCache | undefined,
): Promise<RequirementsLoad> {
  const resolved = await resolveRequirementsInclude(includingFile, spec, rootDir);
  if (!resolved) return emptyRequirementsLoad();
  const visitKey = `${mode}\0${resolved}`;
  if (visited.has(visitKey)) return emptyRequirementsLoad();
  visited.add(visitKey);
  const content = await readRequirementsSource(resolved, cache);
  if (content === undefined) return emptyRequirementsLoad();
  return parseRequirementsContent(resolved, content, rootDir, section, mode, visited, cache);
}

/**
 * Requirements from a discovered manifest. Includes are followed from this
 * file. Constraint files fill in versions of unpinned requirements and never
 * add rows of their own. `section` comes from this file's name and applies
 * to every package reached through it.
 */
async function requirementsFromContent(
  filePath: string,
  content: string,
  rootDir: string,
  section: DepSection,
  cache: FileCache | undefined,
): Promise<PythonDependency[]> {
  const opened = path.resolve(filePath);
  // Includes record the canonical path. Use that same identity here so an
  // include that leads back to this manifest is the same visited entry.
  let identity = opened;
  try {
    identity = await realpath(opened);
  } catch {
    // The manifest was already read. Keep the opened path when it cannot
    // be canonicalised so a self-include still terminates.
  }
  const visited = new Set<string>([`requirement\0${identity}`]);
  const loaded = await parseRequirementsContent(
    opened,
    content,
    rootDir,
    section,
    'requirement',
    visited,
    cache,
  );
  return applyConstraintPins(loaded.deps, loaded.pins);
}

interface PyProjectToml {
  pythonVersion?: string;
  dependencies: PythonDependency[];
  projectName?: string;
}

function declaredSection(dep: PythonDependency): DepSection {
  return dep.section ?? 'dependencies';
}

/**
 * One row per normalised name.
 * `optionalDependencies` wins over a production listing. `devDependencies`
 * wins only when the name is not also in `dependencies` (including a
 * dev-only optional name). A name in a dependency group and an optional
 * extra, with no production row, is stored as `devDependencies`. A name
 * that also has a production row (`[project] dependencies` or a required
 * `[tool.poetry.dependencies]` entry) is stored as `dependencies`. When
 * that name is in all three sections, `optionalDependencies` wins, the
 * same way an extra that repeats a production requirement does.
 * Two optional rows keep the code-unit-smaller spec, then the smaller raw
 * name, so extra order does not matter. Two rows in any other winning
 * section keep the first one in the list the caller passes. The project
 * merge sorts that list by file path, so directory enumeration order does
 * not choose the row.
 */
function pickPythonDep(rows: PythonDependency[]): PythonDependency {
  if (rows.length === 1) return rows[0]!;
  const sections = new Set(rows.map(declaredSection));
  let winning: DepSection = 'dependencies';
  if (sections.has('devDependencies') && !sections.has('dependencies')) winning = 'devDependencies';
  else if (sections.has('optionalDependencies')) winning = 'optionalDependencies';

  const candidates = rows.filter((row) => declaredSection(row) === winning);
  if (candidates.length === 0) return rows[0]!;
  if (winning !== 'optionalDependencies') return candidates[0]!;
  return candidates.slice().sort((a, b) => {
    const bySpec = compareCodeUnits(a.spec, b.spec);
    if (bySpec !== 0) return bySpec;
    return compareCodeUnits(a.name, b.name);
  })[0]!;
}

function collapsePythonDeps(rows: PythonDependency[]): PythonDependency[] {
  const groups = new Map<string, PythonDependency[]>();
  const order: string[] = [];
  for (const row of rows) {
    const list = groups.get(row.normalisedName);
    if (list) list.push(row);
    else {
      groups.set(row.normalisedName, [row]);
      order.push(row.normalisedName);
    }
  }
  return order.map((key) => pickPythonDep(groups.get(key)!));
}

/** Body of a TOML table, up to the next header. The header line itself is excluded. */
function tomlTableBody(content: string, header: string): string | null {
  const escaped = header.replace(/\./g, '\\.');
  const re = new RegExp(`^[ \\t]*\\[\\s*${escaped}\\s*\\][^\\n]*(?:\\n|$)`, 'm');
  const match = re.exec(content);
  if (!match) return null;
  const after = content.slice(match.index + match[0].length);
  const next = after.search(/\n[ \t]*\[/);
  return next === -1 ? after : after.slice(0, next);
}

function skipTomlString(text: string, start: number): number {
  const quote = text[start]!;
  if (text.startsWith(quote + quote + quote, start)) {
    const end = text.indexOf(quote + quote + quote, start + 3);
    return end === -1 ? text.length : end + 3;
  }
  let i = start + 1;
  while (i < text.length) {
    if (quote === '"' && text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    if (text[i] === '\n') return i;
    i++;
  }
  return text.length;
}

/** Index of the `]` that closes an array starting at `start` (the first character inside the array). */
function indexOfClosingBracket(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '#') {
      const nl = text.indexOf('\n', i);
      i = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipTomlString(text, i);
      continue;
    }
    if (ch === ']') return i;
    i++;
  }
  return -1;
}

/** Index just past the `}` that closes an inline table whose `{` is at `start`. */
function skipTomlInlineTable(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '#') {
      const nl = text.indexOf('\n', i);
      i = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipTomlString(text, i);
      continue;
    }
    if (ch === '{') {
      i = skipTomlInlineTable(text, i);
      continue;
    }
    if (ch === '}') return i + 1;
    i++;
  }
  return text.length;
}

function collectQuotedStrings(body: string, out: string[]): void {
  let i = 0;
  while (i < body.length) {
    const ch = body[i]!;
    if (ch === '#') {
      const nl = body.indexOf('\n', i);
      i = nl === -1 ? body.length : nl + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (body.startsWith(ch + ch + ch, i)) {
        const end = body.indexOf(ch + ch + ch, i + 3);
        if (end === -1) return;
        out.push(body.slice(i + 3, end));
        i = end + 3;
        continue;
      }
      let j = i + 1;
      let value = '';
      while (j < body.length) {
        if (ch === '"' && body[j] === '\\') {
          const escaped = body[j + 1];
          if (escaped === undefined) break;
          value += escaped;
          j += 2;
          continue;
        }
        if (body[j] === ch || body[j] === '\n') break;
        value += body[j];
        j++;
      }
      out.push(value);
      i = body[j] === ch ? j + 1 : j;
      continue;
    }
    i++;
  }
}

/**
 * Requirement strings from every array in a TOML table body.
 * A `]` inside a quoted requirement (an extra marker) does not end the array.
 * Comments are skipped.
 */
function requirementStringsFromTomlArrays(section: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < section.length) {
    const ch = section[i]!;
    if (ch === '#') {
      const nl = section.indexOf('\n', i);
      i = nl === -1 ? section.length : nl + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipTomlString(section, i);
      continue;
    }
    if (ch === '[') {
      const end = indexOfClosingBracket(section, i + 1);
      if (end === -1) break;
      collectQuotedStrings(section.slice(i + 1, end), out);
      i = end + 1;
      continue;
    }
    i++;
  }
  return out;
}

/**
 * PEP 735 group names: lowercase, and each run of `-`, `_`, or `.` becomes
 * one `-`. `Dev_Tools` and `dev-tools` are the same group.
 */
function normaliseDependencyGroupName(name: string): string {
  return name.trim().toLowerCase().replace(/[-_.]+/g, '-');
}

function skipTomlWsAndComments(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '#') {
      const nl = text.indexOf('\n', i);
      i = nl === -1 ? text.length : nl + 1;
      continue;
    }
    break;
  }
  return i;
}

/** A TOML basic or literal string starting at `start`. `next` is past the closer. */
function readTomlStringAt(text: string, start: number): { value: string; next: number } | null {
  const quote = text[start];
  if (quote !== '"' && quote !== "'") return null;
  if (text.startsWith(quote + quote + quote, start)) {
    const end = text.indexOf(quote + quote + quote, start + 3);
    if (end === -1) return { value: text.slice(start + 3), next: text.length };
    return { value: text.slice(start + 3, end), next: end + 3 };
  }
  let j = start + 1;
  let value = '';
  while (j < text.length) {
    if (quote === '"' && text[j] === '\\') {
      const escaped = text[j + 1];
      if (escaped === undefined) break;
      value += escaped;
      j += 2;
      continue;
    }
    if (text[j] === quote) return { value, next: j + 1 };
    if (text[j] === '\n') break;
    value += text[j]!;
    j++;
  }
  return { value, next: j };
}

function readBareTomlKey(text: string, start: number): { value: string; next: number } | null {
  let j = start;
  while (j < text.length) {
    const ch = text[j]!;
    const ok =
      (ch >= 'A' && ch <= 'Z') ||
      (ch >= 'a' && ch <= 'z') ||
      (ch >= '0' && ch <= '9') ||
      ch === '_' ||
      ch === '-';
    if (!ok) break;
    j++;
  }
  if (j === start) return null;
  return { value: text.slice(start, j), next: j };
}

/** Group name at `start`: a bare key, a quoted key, or dotted segments of those. */
function readDependencyGroupKey(text: string, start: number): { raw: string; next: number } | null {
  const parts: string[] = [];
  let i = start;
  while (i < text.length) {
    i = skipTomlWsAndComments(text, i);
    if (i >= text.length) break;
    const ch = text[i]!;
    let segment: string;
    if (ch === '"' || ch === "'") {
      const read = readTomlStringAt(text, i);
      if (!read) return null;
      segment = read.value;
      i = read.next;
    } else {
      const bare = readBareTomlKey(text, i);
      if (!bare) break;
      segment = bare.value;
      i = bare.next;
    }
    parts.push(segment);
    const after = skipTomlWsAndComments(text, i);
    if (text[after] === '.') {
      i = after + 1;
      continue;
    }
    return { raw: parts.join('.'), next: i };
  }
  return null;
}

/** Inner text of an inline table whose `{` is at `openBrace`. */
function inlineTableInner(text: string, openBrace: number): { inner: string; next: number } | null {
  const next = skipTomlInlineTable(text, openBrace);
  if (next <= openBrace + 1 || text[next - 1] !== '}') return null;
  return { inner: text.slice(openBrace + 1, next - 1), next };
}

/** The string value of `include-group` in an inline table body, if that key is set. */
function includeGroupTarget(inner: string): string | null {
  let i = 0;
  while (i < inner.length) {
    i = skipTomlWsAndComments(inner, i);
    if (i >= inner.length) return null;
    const ch = inner[i]!;
    if (ch === '"' || ch === "'") {
      const read = readTomlStringAt(inner, i);
      if (!read || read.next <= i) return null;
      i = read.next;
      continue;
    }
    const bare = readBareTomlKey(inner, i);
    if (!bare) {
      i++;
      continue;
    }
    let j = skipTomlWsAndComments(inner, bare.next);
    if (inner[j] !== '=') {
      i = bare.next;
      continue;
    }
    j = skipTomlWsAndComments(inner, j + 1);
    if (inner[j] === '"' || inner[j] === "'") {
      const read = readTomlStringAt(inner, j);
      if (!read) return null;
      if (bare.value === 'include-group') return read.value;
      i = read.next;
      continue;
    }
    i = j > bare.next ? j : bare.next;
  }
  return null;
}

interface DependencyGroupEntry {
  kind: 'requirement' | 'include';
  value: string;
}

/** Items of a dependency-group array whose `[` is at `openBracket`. */
function parseDependencyGroupArray(
  text: string,
  openBracket: number,
): { entries: DependencyGroupEntry[]; next: number } {
  const entries: DependencyGroupEntry[] = [];
  let i = openBracket + 1;
  while (i < text.length) {
    const before = i;
    i = skipTomlWsAndComments(text, i);
    if (i >= text.length) break;
    const ch = text[i]!;
    if (ch === ']') return { entries, next: i + 1 };
    if (ch === ',') {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const read = readTomlStringAt(text, i);
      if (!read || read.next <= i) break;
      if (read.value.trim()) entries.push({ kind: 'requirement', value: read.value });
      i = read.next;
      continue;
    }
    if (ch === '{') {
      const table = inlineTableInner(text, i);
      if (!table) break;
      const include = includeGroupTarget(table.inner);
      if (include !== null && include.trim()) entries.push({ kind: 'include', value: include });
      i = table.next;
      continue;
    }
    // Unrecognised token. Step forward so whitespace before it cannot spin.
    i = i > before ? i + 1 : before + 1;
  }
  return { entries, next: i };
}

/**
 * `[dependency-groups]` assignments in file order. Names are normalised.
 * A repeated normalised name appends its entries, so both spellings contribute.
 */
function parseDependencyGroupTable(section: string): { order: string[]; groups: Map<string, DependencyGroupEntry[]> } {
  const groups = new Map<string, DependencyGroupEntry[]>();
  const order: string[] = [];
  let i = 0;
  while (i < section.length) {
    const start = skipTomlWsAndComments(section, i);
    if (start >= section.length) break;
    const named = readDependencyGroupKey(section, start);
    if (!named) {
      i = start + 1;
      continue;
    }
    let j = skipTomlWsAndComments(section, named.next);
    if (section[j] !== '=') {
      i = j > start ? j : start + 1;
      continue;
    }
    j = skipTomlWsAndComments(section, j + 1);
    if (section[j] !== '[') {
      i = j > start ? j : start + 1;
      continue;
    }
    const array = parseDependencyGroupArray(section, j);
    const norm = normaliseDependencyGroupName(named.raw);
    if (norm) {
      const list = groups.get(norm);
      if (list) list.push(...array.entries);
      else {
        groups.set(norm, [...array.entries]);
        order.push(norm);
      }
    }
    i = array.next > start ? array.next : start + 1;
  }
  return { order, groups };
}

/**
 * Requirement strings for every dependency group, with `{include-group}`
 * expanded in place. Names are normalised before lookup. A cycle stops at
 * the repeated group and writes one warning for that cycle; the groups'
 * own requirement strings are still returned. The include is not a package.
 */
function dependencyGroupRequirementStrings(section: string): string[] {
  const { order, groups } = parseDependencyGroupTable(section);
  const memo = new Map<string, string[]>();
  const warned = new Set<string>();

  function expand(name: string, stack: string[]): string[] {
    const norm = normaliseDependencyGroupName(name);
    if (!norm) return [];
    const seenAt = stack.indexOf(norm);
    if (seenAt !== -1) {
      const key = stack.slice(seenAt).sort(compareCodeUnits).join(', ');
      if (!warned.has(key)) {
        warned.add(key);
        console.warn(
          `[dependency-groups] include cycle detected (${key}); the repeated include was not followed`,
        );
      }
      return [];
    }
    const cached = memo.get(norm);
    if (cached) return cached;
    const entries = groups.get(norm);
    if (!entries) return [];
    stack.push(norm);
    const out: string[] = [];
    for (const entry of entries) {
      if (entry.kind === 'requirement') out.push(entry.value);
      else out.push(...expand(entry.value, stack));
    }
    stack.pop();
    memo.set(norm, out);
    return out;
  }

  const requirements: string[] = [];
  for (const name of order) requirements.push(...expand(name, []));
  return requirements;
}

/**
 * True when a Poetry inline table sets `optional = true`.
 * `optional = false` and a quoted version spec stay required.
 */
function poetryInlineOptional(line: string): boolean {
  const table = /\{([^}]*)\}/.exec(line);
  if (!table?.[1]) return false;
  return /(?:^|[,{\s])optional\s*=\s*true\b/.test(table[1]);
}

/** Bodies of every TOML table whose header matches `header` (the inside of `[...]`). */
function tomlBodiesForHeader(content: string, header: string): string[] {
  const re = new RegExp(`^[ \\t]*\\[\\s*${header}\\s*\\]`, 'gm');
  const bodies: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    const headerEnd = match.index + match[0].length;
    const nl = content.indexOf('\n', headerEnd);
    if (nl === -1) {
      bodies.push('');
      continue;
    }
    const rest = content.slice(nl + 1);
    const next = rest.search(/^[ \t]*\[/m);
    bodies.push(next === -1 ? rest : rest.slice(0, next));
  }
  return bodies;
}

/**
 * A TOML string value: basic (`"..."`) or literal (`'...'`), either one
 * triple-quoted too. Each of the four alternatives captures the text between
 * its quotes, so a match fills exactly one of four consecutive groups.
 */
const TOML_STRING = String.raw`"""([\s\S]+?)"""|'''([\s\S]+?)'''|"([^"]+)"|'([^']+)'`;

/** The value of the TOML_STRING alternative that matched, starting at group `first`. */
function tomlStringGroup(match: RegExpMatchArray, first: number): string | undefined {
  for (let group = first; group < first + 4; group++) {
    if (match[group] !== undefined) return match[group];
  }
  return undefined;
}

const PYPROJECT_NAME = new RegExp(String.raw`^\s*name\s*=\s*(?:${TOML_STRING})`, 'm');
const PYPROJECT_REQUIRES_PYTHON = new RegExp(String.raw`^\s*requires-python\s*=\s*(?:${TOML_STRING})`, 'm');
// Groups: 1 = key, 2-5 = `name = "version"`, 6-9 = `{ version = "..." }`.
const POETRY_DEPENDENCY_ROW = new RegExp(
  String.raw`^\s*([A-Za-z0-9][-A-Za-z0-9_.]*)\s*=\s*(?:${TOML_STRING}|{.*?version\s*=\s*(?:${TOML_STRING}).*?})`,
);

/**
 * Poetry `name = "version"` and `name = { version = "..." }` rows.
 * The `python` key is never a package. On the main dependencies table it
 * records the project Python version. On a dev table it is ignored, so a
 * group constraint does not replace `requires-python` or the main table.
 * `optional = true` is read only on the main table. A dev table stores
 * every other row as `devDependencies`, including an inline `optional = true`.
 */
function appendPoetryDependencyTable(
  body: string,
  rows: PythonDependency[],
  result: PyProjectToml,
  dev: boolean,
): void {
  for (const line of body.split('\n')) {
    const kv = line.match(POETRY_DEPENDENCY_ROW);
    if (!kv) continue;
    const name = kv[1]!;
    const quoted = tomlStringGroup(kv, 2);
    const inline = tomlStringGroup(kv, 6);
    if (name.toLowerCase() === 'python') {
      if (!dev) result.pythonVersion = quoted ?? inline;
      continue;
    }
    const ver = quoted ?? inline ?? '';
    const normalisedName = name.toLowerCase().replace(/[_.]+/g, '-');
    const spec = ver ? `==${ver}` : '';
    // Quoted specs stay required. `optional = true` is read only from an
    // inline table on `[tool.poetry.dependencies]`
    // (`psycopg = { version = "^3.1", optional = true }`).
    const optional = !dev && inline !== undefined && poetryInlineOptional(line);
    rows.push({
      name,
      spec,
      normalisedName,
      ...(dev ? { section: 'devDependencies' as const } : {}),
      ...(optional ? { section: 'optionalDependencies' as const } : {}),
    });
  }
}

/**
 * Very lightweight TOML parser — handles the subset we care about:
 * [project] name, requires-python, dependencies array,
 * [project.optional-dependencies] extra arrays,
 * [dependency-groups] requirement arrays (PEP 735),
 * [tool.poetry.dependencies],
 * [tool.poetry.group.<name>.dependencies],
 * and the legacy [tool.poetry.dev-dependencies] table.
 *
 * `{include-group = "..."}` expands to that group's requirements in this
 * file. Group names are normalised (lowercase; runs of `-`, `_`, and `.`
 * collapse to `-`). An include cycle stops with one warning. A `python`
 * key is not a package. We don't pull in a full TOML parser to keep deps minimal.
 */
function parsePyprojectToml(content: string): PyProjectToml {
  const result: PyProjectToml = { dependencies: [] };
  const rows: PythonDependency[] = [];

  // Extract project name
  const nameMatch = content.match(PYPROJECT_NAME);
  if (nameMatch) result.projectName = tomlStringGroup(nameMatch, 1);

  // Extract requires-python
  const pyVerMatch = content.match(PYPROJECT_REQUIRES_PYTHON);
  if (pyVerMatch) result.pythonVersion = tomlStringGroup(pyVerMatch, 1);

  // Parse [project] dependencies = [...]
  const depsBlockMatch = content.match(/^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m);
  if (depsBlockMatch) {
    // Requirement strings in either quote style, as in the extras tables.
    const requirements: string[] = [];
    collectQuotedStrings(depsBlockMatch[1]!, requirements);
    for (const requirement of requirements) {
      const dep = parseRequirementLine(requirement);
      if (dep) rows.push(dep);
    }
  }

  // Parse [tool.poetry.dependencies]. The header is not a suffix of
  // [tool.poetry.group.<name>.dependencies] (`tool.poetry.dependencies`
  // does not occur in `tool.poetry.group.`).
  const poetrySection = content.match(/\[tool\.poetry\.dependencies\]([\s\S]*?)(?=\n\s*\[|\n*$)/);
  if (poetrySection) appendPoetryDependencyTable(poetrySection[1]!, rows, result, false);

  // PEP 621 extras. Every extra is optional, including one named `dev`.
  const optionalSection = tomlTableBody(content, 'project.optional-dependencies');
  if (optionalSection) {
    for (const requirement of requirementStringsFromTomlArrays(optionalSection)) {
      const dep = parseRequirementLine(requirement);
      if (dep) rows.push({ ...dep, section: 'optionalDependencies' });
    }
  }

  // PEP 735. `{include-group}` is expanded in this file. Each group's own
  // requirement strings are still read. A cycle warns once and stops.
  const groupSection = tomlTableBody(content, 'dependency-groups');
  if (groupSection) {
    for (const requirement of dependencyGroupRequirementStrings(groupSection)) {
      const dep = parseRequirementLine(requirement);
      if (dep) rows.push({ ...dep, section: 'devDependencies' });
    }
  }

  // Poetry groups, then the legacy dev-dependencies table. Same simple
  // `name = "version"` / `{ version = "..." }` forms as the main table.
  const poetryGroupHeader =
    'tool\\.poetry\\.group\\.(?:"[^"\\n]+"|\'[^\'\\n]+\'|[A-Za-z0-9_-]+)\\.dependencies';
  for (const body of tomlBodiesForHeader(content, poetryGroupHeader)) {
    appendPoetryDependencyTable(body, rows, result, true);
  }
  for (const body of tomlBodiesForHeader(content, 'tool\\.poetry\\.dev-dependencies')) {
    appendPoetryDependencyTable(body, rows, result, true);
  }

  result.dependencies = collapsePythonDeps(rows);
  return result;
}

function parsePipfileTable(body: string, section?: DepSection): PythonDependency[] {
  const deps: PythonDependency[] = [];
  for (const line of body.split('\n')) {
    const kv = line.match(/^\s*([A-Za-z0-9][-A-Za-z0-9_.]*)\s*=\s*(?:"([^"]+)"|{.*?version\s*=\s*"([^"]+)".*?}|\*|"[*]")/);
    if (!kv) continue;
    const name = kv[1]!;
    const ver = kv[2] ?? kv[3] ?? '';
    const normalisedName = name.toLowerCase().replace(/[_.]+/g, '-');
    const dep: PythonDependency = { name, spec: ver || '*', normalisedName };
    deps.push(section ? { ...dep, section } : dep);
  }
  return deps;
}

/**
 * Runtime declared by a Pipfile's `[requires]` table.
 * `python_full_version` wins over `python_version`. An empty value is ignored.
 */
function pipfilePythonVersion(content: string): string | undefined {
  const requires = tomlTableBody(content, 'requires');
  if (!requires) return undefined;
  const full = requires.match(/^\s*python_full_version\s*=\s*["']([^"']+)["']/m)?.[1]?.trim();
  if (full) return full;
  const partial = requires.match(/^\s*python_version\s*=\s*["']([^"']+)["']/m)?.[1]?.trim();
  return partial || undefined;
}

function parsePipfile(content: string): PythonDependency[] {
  const deps: PythonDependency[] = [];
  // [packages] is production. The pattern does not match `[dev-packages]`.
  const packagesMatch = content.match(/\[packages\]([\s\S]*?)(?=\n\s*\[|\n*$)/);
  if (packagesMatch) deps.push(...parsePipfileTable(packagesMatch[1]!));

  const devMatch = content.match(/\[dev-packages\]([\s\S]*?)(?=\n\s*\[|\n*$)/);
  if (devMatch) deps.push(...parsePipfileTable(devMatch[1]!, 'devDependencies'));

  return deps;
}

/**
 * Split a comma-separated requirement list such as `requests>=2.31, flask>=3.0`.
 * A comma only separates requirements when a package name follows it, so the
 * commas inside one specifier (`flask>=3.0,<4`) or its extras (`pkg[a,b]`) stay.
 */
function splitRequirementList(line: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '[') depth++;
    else if (ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]!))) break;
    else if (ch === ',' && depth === 0 && /^\s*[A-Za-z0-9]/.test(line.slice(i + 1))) {
      parts.push(line.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(line.slice(start));
  return parts;
}

/**
 * PEP 508 marker variables. setuptools splits a one-line extras value at `;`,
 * so `bar;python_version<"4"` leaves the marker as a part of its own.
 */
const PEP508_MARKER_PART =
  /^(?:python_(?:full_)?version|os_name|sys_platform|platform_(?:release|system|version|machine|python_implementation)|implementation_(?:name|version)|extra)\b/;

/**
 * Requirement strings from the body of a `setup.cfg` `[options.extras_require]`
 * section, read the way setuptools reads it. A `name = value` line starts an
 * extra and a more deeply indented line continues it. A value that spans lines
 * holds one requirement per line, and a one-line value holds `;`-separated
 * requirements. Full-line comments are skipped. Extra names are not packages.
 */
function setupCfgExtrasRequirements(body: string): string[] {
  const values: string[][] = [];
  let current: string[] | null = null;
  let keyIndent = 0;
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const indent = line.length - line.trimStart().length;
    if (current && indent > keyIndent) {
      current.push(trimmed);
      continue;
    }
    current = null;
    const delimiter = trimmed.search(/[=:]/);
    if (delimiter <= 0) continue;
    keyIndent = indent;
    current = [trimmed.slice(delimiter + 1).trim()];
    values.push(current);
  }
  const requirements: string[] = [];
  for (const parts of values) {
    const items = parts.length > 1 ? parts : parts[0]!.split(';');
    for (const item of items) {
      const requirement = item.trim();
      if (!requirement || requirement.startsWith('#')) continue;
      if (parts.length === 1 && PEP508_MARKER_PART.test(requirement)) continue;
      requirements.push(requirement);
    }
  }
  return requirements;
}

function parseSetupCfg(content: string): { deps: PythonDependency[]; pythonVersion?: string; name?: string } {
  const result: { deps: PythonDependency[]; pythonVersion?: string; name?: string } = { deps: [] };

  // Extract name from [metadata] section
  const metadataSection = content.match(/\[metadata\]([\s\S]*?)(?=\n\s*\[|\n*$)/);
  if (metadataSection) {
    const nameMatch = metadataSection[1]!.match(/^\s*name\s*=\s*(.+)$/m);
    if (nameMatch) result.name = nameMatch[1]!.trim();
  }

  // Extract python_requires from [options] section
  const optionsSection = content.match(/\[options\]([\s\S]*?)(?=\n\s*\[|\n*$)/);
  if (optionsSection) {
    const pyReqMatch = optionsSection[1]!.match(/^\s*python_requires\s*=\s*(.+)$/m);
    if (pyReqMatch) result.pythonVersion = pyReqMatch[1]!.trim();

    // Parse install_requires: a value on the same line as the key (one
    // requirement or a comma-separated list), indented continuation lines, or both.
    // A continuation line must be indented, so the next unindented key after a
    // blank line is not read as a requirement.
    const installReqMatch = optionsSection[1]!.match(/install_requires[ \t]*=[ \t]*([^\n]*)((?:\n(?:[ \t]*\n)*[ \t]+\S[^\n]*)*)/);
    if (installReqMatch) {
      const lines = [installReqMatch[1]!, ...installReqMatch[2]!.split('\n')];
      for (const line of lines) {
        for (const requirement of splitRequirementList(line)) {
          const dep = parseRequirementLine(requirement);
          if (dep) result.deps.push(dep);
        }
      }
    }
  }

  // [options.extras_require]. Every extra is optional. A name that
  // install_requires also lists stays a production row with that spec.
  const extrasSection = content.match(/\[options\.extras_require\]([\s\S]*?)(?=\n\s*\[|\n*$)/);
  if (extrasSection) {
    const production = new Set(result.deps.map((dep) => dep.normalisedName));
    for (const requirement of setupCfgExtrasRequirements(extrasSection[1]!)) {
      const dep = parseRequirementLine(requirement);
      if (dep && !production.has(dep.normalisedName)) {
        result.deps.push({ ...dep, section: 'optionalDependencies' });
      }
    }
  }

  return result;
}

type SetupPyToken = { kind: 'name' | 'string' | 'punctuation'; value: string; line: number };

function decodeSetupPyString(raw: string, prefix: string): string | undefined {
  const bodyStart = prefix.length + (raw[prefix.length] === raw[prefix.length + 1] ? 3 : 1);
  const delimiterLength = bodyStart - prefix.length;
  const body = raw.slice(bodyStart, -delimiterLength);
  if (prefix.toLowerCase().includes('r')) return body;

  let value = '';
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== '\\') {
      value += body[i];
      continue;
    }

    const escaped = body[++i];
    if (escaped === undefined) return undefined;
    const escapes: Record<string, string> = {
      '\\': '\\',
      "'": "'",
      '"': '"',
      a: '\x07',
      b: '\b',
      f: '\f',
      n: '\n',
      r: '\r',
      t: '\t',
      v: '\v',
    };
    if (!(escaped in escapes)) return undefined;
    value += escapes[escaped]!;
  }
  return value;
}

function setupPyTokens(content: string): SetupPyToken[] {
  const tokens: SetupPyToken[] = [];
  let line = 1;
  for (let i = 0; i < content.length;) {
    const char = content[i]!;
    if (/\s/.test(char)) {
      if (char === '\n') line++;
      i++;
      continue;
    }
    if (char === '#') {
      while (i < content.length && content[i] !== '\n') i++;
      continue;
    }

    let prefix = '';
    let quoteAt = i;
    if (char !== "'" && char !== '"') {
      const prefixMatch = content.slice(i).match(/^([A-Za-z]+)(?=['"])/);
      if (prefixMatch) {
        prefix = prefixMatch[1]!;
        quoteAt += prefix.length;
      }
    }
    if (content[quoteAt] === "'" || content[quoteAt] === '"') {
      const quote = content[quoteAt]!;
      const delimiter = content.slice(quoteAt, quoteAt + 3) === quote.repeat(3) ? quote.repeat(3) : quote;
      let end = quoteAt + delimiter.length;
      while (end < content.length) {
        if (content[end] === '\\') {
          if (content[end + 1] === '\n') line++;
          end += 2;
        } else if (content.slice(end, end + delimiter.length) === delimiter) {
          break;
        } else {
          if (content[end] === '\n') line++;
          end++;
        }
      }
      const closed = end < content.length;
      const raw = content.slice(i, closed ? end + delimiter.length : end);
      const staticPrefix = ['', 'r', 'u', 'ur', 'ru'].includes(prefix.toLowerCase());
      const value = closed && staticPrefix ? decodeSetupPyString(raw, prefix) : undefined;
      tokens.push({ kind: value === undefined ? 'punctuation' : 'string', value: value ?? raw, line });
      i = closed ? end + delimiter.length : end;
      continue;
    }

    const nameMatch = content.slice(i).match(/^[A-Za-z_]\w*/);
    if (nameMatch) {
      tokens.push({ kind: 'name', value: nameMatch[0], line });
      i += nameMatch[0].length;
      continue;
    }
    tokens.push({ kind: 'punctuation', value: char, line });
    i++;
  }
  return tokens;
}

function splitSetupPyItems(tokens: SetupPyToken[]): SetupPyToken[][] | undefined {
  const items: SetupPyToken[][] = [];
  let item: SetupPyToken[] = [];
  const stack: string[] = [];
  for (const token of tokens) {
    if (token.value === ',' && stack.length === 0) {
      if (item.length) items.push(item);
      item = [];
      continue;
    }
    if (['(', '[', '{'].includes(token.value)) stack.push(token.value);
    else if ([')', ']', '}'].includes(token.value)) {
      const expected = token.value === ')' ? '(' : token.value === ']' ? '[' : '{';
      if (stack.pop() !== expected) return undefined;
    }
    item.push(token);
  }
  if (stack.length) return undefined;
  if (item.length) items.push(item);
  return items;
}

function setupPyStringList(tokens: SetupPyToken[]): string[] | undefined {
  if (tokens.length === 1 && tokens[0]!.kind === 'string') return [tokens[0]!.value];
  if (tokens[0]?.value !== '[' || tokens[tokens.length - 1]?.value !== ']') return undefined;
  const items = splitSetupPyItems(tokens.slice(1, -1));
  if (!items) return undefined;
  const values: string[] = [];
  for (const item of items) {
    if (item.length !== 1 || item[0]!.kind !== 'string') return undefined;
    values.push(item[0]!.value);
  }
  return values;
}

function setupPyExtras(tokens: SetupPyToken[]): Array<[string, string[]]> | undefined {
  if (tokens[0]?.value !== '{' || tokens[tokens.length - 1]?.value !== '}') return undefined;
  const entries = splitSetupPyItems(tokens.slice(1, -1));
  if (!entries) return undefined;
  const result: Array<[string, string[]]> = [];
  for (const entry of entries) {
    const colon = entry.findIndex((token) => token.value === ':');
    if (colon !== 1 || entry[0]!.kind !== 'string') continue;
    const requirements = setupPyStringList(entry.slice(colon + 1));
    if (requirements) result.push([entry[0]!.value, requirements]);
  }
  return result;
}

function setupPyCall(tokens: SetupPyToken[]): SetupPyToken[][] | undefined {
  let importedSetup: string | undefined;
  for (let i = 0; i + 2 < tokens.length; i++) {
    if (
      tokens[i]!.value !== 'from' ||
      tokens[i + 1]!.value !== 'setuptools' ||
      tokens[i + 2]!.value !== 'import'
    ) continue;
    for (let j = i + 3; j < tokens.length && tokens[j]!.line === tokens[i]!.line; j++) {
      if (tokens[j]!.value === ';') break;
      if (tokens[j]!.kind === 'name' && tokens[j]!.value === 'setup') {
        importedSetup = tokens[j + 1]?.value === 'as' ? tokens[j + 2]?.value : 'setup';
        break;
      }
    }
  }

  for (let i = 0; i + 1 < tokens.length; i++) {
    const token = tokens[i]!;
    const setuptoolsCall =
      i >= 2 &&
      tokens[i - 2]!.value === 'setuptools' &&
      tokens[i - 1]!.value === '.' &&
      (i < 3 || tokens[i - 3]!.value !== '.');
    const importedCall = token.value === importedSetup && (i === 0 || tokens[i - 1]!.value !== '.');
    if (
      token.kind !== 'name' ||
      tokens[i + 1]!.value !== '(' ||
      (!setuptoolsCall && !importedCall)
    ) continue;

    let depth = 1;
    let end = i + 2;
    for (; end < tokens.length && depth > 0; end++) {
      if (tokens[end]!.value === '(') depth++;
      else if (tokens[end]!.value === ')') depth--;
    }
    if (depth !== 0) return undefined;
    return splitSetupPyItems(tokens.slice(i + 2, end - 1));
  }
  return undefined;
}

function parseSetupPy(content: string): { deps: PythonDependency[]; pythonVersion?: string; name?: string } {
  const call = setupPyCall(setupPyTokens(content));
  const result: { deps: PythonDependency[]; pythonVersion?: string; name?: string } = { deps: [] };
  if (!call) return result;

  const production: PythonDependency[] = [];
  const extras: Array<[string, string[]]> = [];
  for (const argument of call) {
    if (argument[0]?.kind !== 'name' || argument[1]?.value !== '=') continue;
    const key = argument[0].value;
    const value = argument.slice(2);
    if (key === 'name' && value.length === 1 && value[0]!.kind === 'string') {
      result.name = value[0]!.value;
    } else if (key === 'python_requires' && value.length === 1 && value[0]!.kind === 'string') {
      result.pythonVersion = value[0]!.value;
    } else if (key === 'install_requires') {
      const requirements = setupPyStringList(value);
      for (const requirement of requirements ?? []) {
        const dep = parseRequirementLine(requirement);
        if (dep) production.push(dep);
      }
    } else if (key === 'extras_require') {
      for (const extra of setupPyExtras(value) ?? []) {
        extras.push(extra);
      }
    }
  }

  for (const dep of production) {
    result.deps.push(dep);
  }
  const productionNames = new Set(production.map((dep) => dep.normalisedName));
  for (const [, requirements] of extras) {
    for (const requirement of requirements) {
      const dep = parseRequirementLine(requirement);
      if (dep && !productionNames.has(dep.normalisedName)) {
        result.deps.push({ ...dep, section: 'optionalDependencies' });
      }
    }
  }
  return result;
}

/**
 * A pyenv or asdf version token.
 * `system`, `latest`, and a virtualenv name do not match, so they stay
 * absent instead of being stored as a runtime.
 * A leading `v` is dropped. `3.12.4` is kept as `3.12.4`.
 */
const PYTHON_PIN_VERSION = /^(?:v)?(\d+(?:\.\d+){0,3})((?:a|b|rc)\d+|t)?$/i;

function pythonPinVersion(token: string): string | undefined {
  const match = PYTHON_PIN_VERSION.exec(token);
  if (!match) return undefined;
  return `${match[1]}${match[2] ?? ''}`;
}

/** Non-blank, non-comment lines, with an end-of-line `#` comment removed. */
function pinFileLines(content: string): string[] {
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const lines: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (line) lines.push(line);
  }
  return lines;
}

/**
 * Runtime from a pyenv `.python-version` file.
 * Only the first non-blank, non-comment line is read. A non-version value
 * (`system`, a virtualenv name) yields no runtime.
 */
export function pythonVersionFromPythonVersionFile(content: string): string | undefined {
  const line = pinFileLines(content)[0];
  if (!line) return undefined;
  return pythonPinVersion(line.split(/\s+/)[0]!);
}

/**
 * Runtime from an asdf `.tool-versions` `python` entry.
 * The first version token on that line wins (`python 3.12.4 3.11.9` →
 * `3.12.4`). A non-version token such as `system` is skipped. A later
 * `python` line is used only when the earlier one has no version token.
 */
export function pythonVersionFromToolVersions(content: string): string | undefined {
  for (const line of pinFileLines(content)) {
    const parts = line.split(/\s+/);
    if (parts[0]!.toLowerCase() !== 'python') continue;
    for (const part of parts.slice(1)) {
      const pin = pythonPinVersion(part);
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
 * Interpreter pin for a project whose manifests do not declare one.
 * `.python-version` wins over `.tool-versions`.
 */
async function pythonRuntimeFromPinFiles(
  dir: string,
  cache: FileCache | undefined,
): Promise<string | undefined> {
  const pythonVersionFile = await readOptionalProjectFile(dir, '.python-version', cache);
  if (pythonVersionFile !== undefined) {
    const pinned = pythonVersionFromPythonVersionFile(pythonVersionFile);
    if (pinned) return pinned;
  }
  const toolVersions = await readOptionalProjectFile(dir, '.tool-versions', cache);
  if (toolVersions === undefined) return undefined;
  return pythonVersionFromToolVersions(toolVersions);
}

// ── Python project file names ──

const PYTHON_MANIFEST_FILES = new Set([
  'requirements.txt',
  'requirements-dev.txt',
  'requirements_dev.txt',
  'requirements-test.txt',
  'dev-requirements.txt',
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'Pipfile',
]);

/** Keep requirements-file discovery and parsing in sync. */
function isRequirementsFile(name: string): boolean {
  return name === 'dev-requirements.txt' || /^requirements.*\.txt$/.test(name);
}

/**
 * Discover and scan all Python projects in the workspace.
 */
export async function scanPythonProjects(
  rootDir: string,
  pypiCache: PyPICache,
  cache?: FileCache,
  projectScanTimeout?: number,
  catalog: RuntimeCatalog = BUNDLED_RUNTIME_CATALOG,
): Promise<ProjectScan[]> {
  // Find Python manifest files
  const manifestFiles = cache
    ? await cache.findFiles(rootDir, (name) => PYTHON_MANIFEST_FILES.has(name) || isRequirementsFile(name))
    : await findPythonManifests(rootDir);

  // Group manifests by directory to form "projects"
  const projectDirs = new Map<string, string[]>();
  for (const f of manifestFiles) {
    const dir = path.dirname(f);
    if (!projectDirs.has(dir)) projectDirs.set(dir, []);
    projectDirs.get(dir)!.push(f);
  }

  const results: ProjectScan[] = [];
  const STUCK_TIMEOUT_MS = projectScanTimeout ?? cache?.projectScanTimeout ?? 180_000;

  for (const [dir, files] of projectDirs) {
    try {
      const scanPromise = scanOnePythonProject(dir, files, rootDir, pypiCache, cache, catalog);
      const result = await withTimeout(scanPromise, STUCK_TIMEOUT_MS);
      if (result.ok) {
        results.push(result.value);
      } else {
        const relPath = path.relative(rootDir, dir);
        if (cache) cache.addStuckPath(relPath || '.');
        console.error(`Timeout scanning Python project ${dir} (>${STUCK_TIMEOUT_MS / 1000}s) — skipped`);
        if (cache?.shouldShowTimeoutHint()) {
          console.error(`  Tip: increase projectScanTimeout in vibgrate.config.ts (or --project-scan-timeout <seconds>) for large projects`);
        }
      }
    } catch (e: unknown) {
      rethrowLockfileParseError(e);
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`Error scanning Python project ${dir}: ${msg}`);
    }
  }

  return results;
}

async function findPythonManifests(rootDir: string): Promise<string[]> {
  // Import findFiles dynamically to avoid circular deps
  const { findFiles } = await import('../utils/fs.js');
  return findFiles(rootDir, (name) => PYTHON_MANIFEST_FILES.has(name) || isRequirementsFile(name));
}

async function scanOnePythonProject(
  dir: string,
  manifestFiles: string[],
  rootDir: string,
  pypiCache: PyPICache,
  cache: FileCache | undefined,
  catalog: RuntimeCatalog,
): Promise<ProjectScan> {
  const relDir = path.relative(rootDir, dir) || '.';
  let projectName = path.basename(dir === rootDir ? rootDir : dir);
  let projectNamePriority = 0;
  let pythonVersion: string | undefined;
  let pythonVersionPriority = 0;
  // Every manifest row is kept until `pickPythonDep` chooses one per name.
  // Path order, not directory enumeration order, decides which row of the
  // winning section is first. Production beats development.
  const sourced: Array<{ path: string; dep: PythonDependency }> = [];

  for (const f of manifestFiles) {
    const fileName = path.basename(f);
    const content = cache ? await cache.readTextFile(f) : await readTextFile(f);

    if (fileName === 'pyproject.toml') {
      const parsed = parsePyprojectToml(content);
      if (parsed.projectName) {
        projectName = parsed.projectName;
        projectNamePriority = 3;
      }
      if (parsed.pythonVersion) {
        pythonVersion = parsed.pythonVersion;
        pythonVersionPriority = 4;
      }
      for (const dep of parsed.dependencies) sourced.push({ path: f, dep });
    } else if (fileName === 'setup.cfg') {
      const parsed = parseSetupCfg(content);
      if (parsed.name && projectNamePriority < 2) {
        projectName = parsed.name;
        projectNamePriority = 2;
      }
      if (parsed.pythonVersion && pythonVersionPriority < 3) {
        pythonVersion = parsed.pythonVersion;
        pythonVersionPriority = 3;
      }
      for (const dep of parsed.deps) sourced.push({ path: f, dep });
    } else if (fileName === 'setup.py') {
      const parsed = parseSetupPy(content);
      if (parsed.name && projectNamePriority < 1) {
        projectName = parsed.name;
        projectNamePriority = 1;
      }
      if (parsed.pythonVersion && pythonVersionPriority < 2) {
        pythonVersion = parsed.pythonVersion;
        pythonVersionPriority = 2;
      }
      for (const dep of parsed.deps) sourced.push({ path: f, dep });
    } else if (fileName === 'Pipfile') {
      const parsedVersion = pipfilePythonVersion(content);
      if (parsedVersion && pythonVersionPriority < 1) {
        pythonVersion = parsedVersion;
        pythonVersionPriority = 1;
      }
      for (const dep of parsePipfile(content)) sourced.push({ path: f, dep });
    } else if (isRequirementsFile(fileName)) {
      const section = requirementsManifestSection(fileName);
      const deps = await requirementsFromContent(f, content, rootDir, section, cache);
      for (const dep of deps) sourced.push({ path: f, dep });
    }
  }

  const pyprojectNames = new Set(
    sourced
      .filter((row) => path.basename(row.path) === 'pyproject.toml')
      .map((row) => row.dep.normalisedName),
  );
  const setupCfgNames = new Set(
    sourced
      .filter((row) => path.basename(row.path) === 'setup.cfg')
      .map((row) => row.dep.normalisedName),
  );
  const selectedRows = sourced.filter((row) => {
    if (path.basename(row.path) !== 'setup.py') return true;
    return !pyprojectNames.has(row.dep.normalisedName) && !setupCfgNames.has(row.dep.normalisedName);
  });
  selectedRows.sort((a, b) => compareCodeUnits(a.path, b.path));
  const allDeps = new Map<string, PythonDependency>();
  for (const dep of collapsePythonDeps(selectedRows.map((row) => row.dep))) {
    allDeps.set(dep.normalisedName, dep);
  }

  // requires-python, Poetry's python dependency, setup.cfg python_requires,
  // and a Pipfile [requires] table already won above. A requirements-only
  // project often pins the interpreter in pyenv's .python-version, or in
  // asdf's .tool-versions, and otherwise reports no runtime and no runtime lag.
  if (!pythonVersion) {
    pythonVersion = await pythonRuntimeFromPinFiles(dir, cache);
  }

  // Determine Python runtime version lag
  let runtimeMajorsBehind: number | undefined;
  let runtimeLatest: string | undefined;
  let runtimeEol: boolean | null | undefined;
  let runtimeEolDate: string | undefined;

  if (pythonVersion) {
    // Extract minimum required version from specifier (e.g. ">=3.9" → 3.9)
    const verMatch = pythonVersion.match(/(\d+)\.(\d+)/);
    if (verMatch) {
      const reqMajor = parseInt(verMatch[1]!, 10);
      const reqMinor = parseInt(verMatch[2]!, 10);
      const LATEST_PYTHON_MINOR = latestStable(catalog, 'python');
      if (LATEST_PYTHON_MINOR) {
        if (reqMajor === LATEST_PYTHON_MINOR.major) {
          runtimeMajorsBehind = Math.max(0, LATEST_PYTHON_MINOR.minor - reqMinor);
        } else if (reqMajor < LATEST_PYTHON_MINOR.major) {
          // Python 2 is very behind
          runtimeMajorsBehind = LATEST_PYTHON_MINOR.minor + (LATEST_PYTHON_MINOR.major - reqMajor) * 10;
        }
        runtimeLatest = `${LATEST_PYTHON_MINOR.major}.${LATEST_PYTHON_MINOR.minor}`;
      }
    }
    runtimeEol = runtimeEolStatus(catalog, 'python', pythonVersion);
    const cycle = extractCycle('python', pythonVersion);
    if (cycle) runtimeEolDate = eolDate(catalog, 'python', cycle);
  }

  // A lockfile (poetry.lock / uv.lock / pdm.lock / Pipfile.lock) pins the exact resolved version of
  // every dependency — the only source of a resolved version when the manifest declares a range
  // rather than `==`. It sits beside the manifest, so load it from this project's directory.
  const lockIo: LockfileIo = {
    exists: (p) => (cache ? cache.pathExists(p) : pathExists(p)),
    readText: (p) => (cache ? cache.readTextFile(p) : readTextFile(p)),
    readJson: <T>(p: string) => (cache ? cache.readJsonFile<T>(p) : readJsonFile<T>(p)),
  };
  const lockIndex: PythonLockIndex | null = await loadPythonLockIndex(dir, lockIo).catch((err: unknown) => {
    rethrowLockfileParseError(err);
    return null;
  });

  // Resolve dependencies against PyPI
  const dependencies: DependencyRow[] = [];
  const frameworks: DetectedFramework[] = [];
  const buckets = { current: 0, oneBehind: 0, twoPlusBehind: 0, unknown: 0 };

  // Fetch all metadata in parallel
  const depEntries = [...allDeps.values()];
  const metaPromises = depEntries.map(async (dep) => {
    const meta = await pypiCache.get(dep.normalisedName);
    return { dep, meta };
  });

  const resolved = await Promise.all(metaPromises);

  for (const { dep, meta } of resolved) {
    // Prefer the lockfile's exact version; otherwise fall back to a `==`-pinned spec.
    const locked = lockIndex?.resolve(dep.normalisedName) ?? null;
    const pinnedVersion = locked ?? extractPinnedVersion(dep.spec);
    const resolvedVersion = pinnedVersion ? pep440ToSemver(pinnedVersion) : null;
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
      section: dep.section ?? 'dependencies',
      currentSpec: dep.spec || '*',
      resolvedVersion,
      latestStable,
      majorsBehind,
      drift,
    });

    // Detect known frameworks
    if (dep.normalisedName in KNOWN_PYTHON_FRAMEWORKS) {
      frameworks.push({
        name: KNOWN_PYTHON_FRAMEWORKS[dep.normalisedName]!,
        currentVersion: resolvedVersion,
        latestVersion: latestStable,
        majorsBehind,
      });
    }
  }

  // Sort: worst drift first
  dependencies.sort((a, b) => {
    const order = { 'major-behind': 0, 'minor-behind': 1, 'current': 2, 'unknown': 3 };
    const diff = (order[a.drift] ?? 9) - (order[b.drift] ?? 9);
    if (diff !== 0) return diff;
    return compareCodeUnits(a.package, b.package);
  });

  // Count files (use cached walk to avoid redundant I/O)
  let fileCount: number | undefined;
  try {
    fileCount = cache
      ? await cache.countFilesUnder(rootDir, dir)
      : undefined;
  } catch { /* ignore */ }

  return {
    type: 'python',
    path: relDir,
    name: projectName,
    runtime: pythonVersion,
    runtimeLatest,
    runtimeMajorsBehind,
    runtimeEol,
    runtimeEolDate,
    frameworks,
    dependencies,
    dependencyAgeBuckets: buckets,
    fileCount,
  };
}
