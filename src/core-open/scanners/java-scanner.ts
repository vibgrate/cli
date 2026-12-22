// VENDORED from @vibgrate/core-open (packages/vibgrate-core-open) by
// scripts/vendor-core-open.mjs. Do not edit here — change the source package
// and re-run the vendor script. Apache-2.0.
import { realpath } from 'node:fs/promises';
import * as path from 'node:path';
import * as semver from 'semver';
import { XMLParser } from 'fast-xml-parser';
import { readTextFile, readJsonFile, pathExists, FileCache } from '../utils/fs.js';
import { recordedSemver, splitBuildMetadata } from '../utils/recorded-semver.js';
import { withTimeout } from '../utils/timeout.js';
import { MavenCache } from './maven-cache.js';
import { rethrowLockfileParseError } from '../utils/lockfile-parse.js';
import { loadGradleLockIndex, type GradleLockIndex } from './gradle-lockfile.js';
import {
  gradleCatalogUses,
  loadGradleVersionCatalog,
  type GradleVersionCatalog,
} from './gradle-version-catalog.js';
import type { LockfileIo } from './npm-lockfile.js';
import { latestLts, runtimeEolStatus, extractCycle, eolDate } from '../runtimes/catalog.js';
import { BUNDLED_RUNTIME_CATALOG } from '../runtimes/snapshot.js';
import type { RuntimeCatalog } from '../runtimes/types.js';
import type { ProjectScan, DependencyRow, DepSection, DetectedFramework, ProjectReference } from '../types.js';
import { compareCodeUnits } from '../utils/code-unit.js';
import { resolveMavenProperty, seedMavenProjectProperties } from '../utils/maven-properties.js';

// Element text stays a string. As a number, `<version>1.10</version>` would be 1.1.
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
});

/** Well-known Java frameworks and libraries to track */
const KNOWN_JAVA_FRAMEWORKS: Record<string, string> = {
  // ── Spring ──
  'org.springframework.boot:spring-boot-starter-web': 'Spring Boot Web',
  'org.springframework.boot:spring-boot-starter': 'Spring Boot',
  'org.springframework.boot:spring-boot-starter-data-jpa': 'Spring Data JPA',
  'org.springframework.boot:spring-boot-starter-security': 'Spring Security',
  'org.springframework.boot:spring-boot-starter-webflux': 'Spring WebFlux',
  'org.springframework.boot:spring-boot-starter-actuator': 'Spring Actuator',
  'org.springframework.boot:spring-boot-starter-test': 'Spring Boot Test',
  'org.springframework:spring-core': 'Spring Framework',
  'org.springframework:spring-web': 'Spring Web',
  'org.springframework:spring-webmvc': 'Spring MVC',
  'org.springframework.cloud:spring-cloud-starter-netflix-eureka-client': 'Spring Cloud Eureka',
  'org.springframework.cloud:spring-cloud-starter-gateway': 'Spring Cloud Gateway',
  'org.springframework.kafka:spring-kafka': 'Spring Kafka',

  // ── Jakarta / Java EE ──
  'jakarta.platform:jakarta.jakartaee-api': 'Jakarta EE',
  'jakarta.servlet:jakarta.servlet-api': 'Jakarta Servlet',
  'javax.servlet:javax.servlet-api': 'Java Servlet (Legacy)',

  // ── Micronaut ──
  'io.micronaut:micronaut-core': 'Micronaut',
  'io.micronaut:micronaut-http-server-netty': 'Micronaut HTTP',

  // ── Quarkus ──
  'io.quarkus:quarkus-core': 'Quarkus',
  'io.quarkus:quarkus-resteasy': 'Quarkus RESTEasy',
  'io.quarkus:quarkus-resteasy-reactive': 'Quarkus RESTEasy Reactive',

  // ── Vert.x ──
  'io.vertx:vertx-core': 'Vert.x',
  'io.vertx:vertx-web': 'Vert.x Web',

  // ── ORM & Database ──
  'org.hibernate.orm:hibernate-core': 'Hibernate',
  'org.hibernate:hibernate-core': 'Hibernate',
  'org.mybatis:mybatis': 'MyBatis',
  'org.mybatis.spring.boot:mybatis-spring-boot-starter': 'MyBatis Spring Boot',
  'org.jooq:jooq': 'jOOQ',
  'org.flywaydb:flyway-core': 'Flyway',
  'org.liquibase:liquibase-core': 'Liquibase',
  'com.zaxxer:HikariCP': 'HikariCP',
  'org.postgresql:postgresql': 'PostgreSQL JDBC',
  'com.mysql:mysql-connector-j': 'MySQL Connector',
  'mysql:mysql-connector-java': 'MySQL Connector (Legacy)',
  'com.oracle.database.jdbc:ojdbc11': 'Oracle JDBC',
  'org.mongodb:mongodb-driver-sync': 'MongoDB Driver',
  'io.lettuce:lettuce-core': 'Lettuce (Redis)',
  'redis.clients:jedis': 'Jedis (Redis)',

  // ── Messaging ──
  'org.apache.kafka:kafka-clients': 'Apache Kafka',
  'com.rabbitmq:amqp-client': 'RabbitMQ Client',
  'software.amazon.awssdk:sqs': 'AWS SQS',
  'software.amazon.awssdk:sns': 'AWS SNS',

  // ── HTTP & API ──
  'com.squareup.okhttp3:okhttp': 'OkHttp',
  'com.squareup.retrofit2:retrofit': 'Retrofit',
  'org.apache.httpcomponents.client5:httpclient5': 'Apache HttpClient 5',
  'io.grpc:grpc-netty': 'gRPC',
  'com.graphql-java:graphql-java': 'GraphQL Java',
  'com.netflix.graphql.dgs:graphql-dgs-spring-boot-starter': 'Netflix DGS',

  // ── JSON ──
  'com.fasterxml.jackson.core:jackson-databind': 'Jackson',
  'com.google.code.gson:gson': 'Gson',

  // ── Testing ──
  'junit:junit': 'JUnit 4',
  'org.junit.jupiter:junit-jupiter': 'JUnit 5',
  'org.junit.jupiter:junit-jupiter-api': 'JUnit 5',
  'org.mockito:mockito-core': 'Mockito',
  'org.assertj:assertj-core': 'AssertJ',
  'org.testcontainers:testcontainers': 'Testcontainers',
  'io.rest-assured:rest-assured': 'REST Assured',
  'org.awaitility:awaitility': 'Awaitility',
  'com.tngtech.archunit:archunit-junit5': 'ArchUnit',
  'org.hamcrest:hamcrest': 'Hamcrest',

  // ── Logging ──
  'org.slf4j:slf4j-api': 'SLF4J',
  'ch.qos.logback:logback-classic': 'Logback',
  'org.apache.logging.log4j:log4j-core': 'Log4j2',

  // ── Build Plugins (tracked as frameworks) ──
  'org.projectlombok:lombok': 'Lombok',
  'org.mapstruct:mapstruct': 'MapStruct',

  // ── Cloud SDKs ──
  'software.amazon.awssdk:bom': 'AWS SDK v2',
  'com.google.cloud:google-cloud-bom': 'Google Cloud SDK',
  'com.azure:azure-sdk-bom': 'Azure SDK',

  // ── Security ──
  'io.jsonwebtoken:jjwt-api': 'JJWT',
  'com.nimbusds:nimbus-jose-jwt': 'Nimbus JOSE+JWT',

  // ── Observability ──
  'io.micrometer:micrometer-core': 'Micrometer',
  'io.opentelemetry:opentelemetry-api': 'OpenTelemetry',
  'io.prometheus:simpleclient': 'Prometheus Client',

  // ── Reactive ──
  'io.projectreactor:reactor-core': 'Project Reactor',
  'io.reactivex.rxjava3:rxjava': 'RxJava 3',
};

// Latest Java LTS is resolved at scan time — see runtime-baselines.ts

// ── POM parsing ──

interface PomDependency {
  groupId: string;
  artifactId: string;
  version: string;
  scope?: string;
  /** True only for `<optional>true</optional>` (boolean or case-insensitive string). */
  optional?: boolean;
}

/** `<parent>` as written. `relativePath` is absent when the POM has no such element. */
interface PomParent {
  groupId: string;
  artifactId: string;
  version: string;
  relativePath?: string;
}

interface PomData {
  groupId?: string;
  artifactId: string;
  version?: string;
  packaging?: string;
  javaVersion?: string;
  dependencies: PomDependency[];
  modules: string[];
  parent?: PomParent;
  /** Top-level `<dependencyManagement>` entries as written, for a child's inherited versions. */
  managementPins: ManagedPin[];
  properties: Record<string, string>;
}

function parsePom(xml: string, filePath: string): PomData {
  const parsed = parser.parse(xml);
  const project = parsed?.project;
  if (!project) {
    return {
      artifactId: path.basename(path.dirname(filePath)),
      dependencies: [],
      modules: [],
      managementPins: [],
      properties: {},
    };
  }

  const properties = readPomProperties(project);

  // Extract Java version from properties
  let javaVersion: string | undefined;
  const javaProps = [
    'java.version', 'maven.compiler.source', 'maven.compiler.target',
    'maven.compiler.release', 'java.source.version',
  ];
  for (const prop of javaProps) {
    if (properties[prop]) {
      javaVersion = String(properties[prop]);
      break;
    }
  }

  // Parent coordinates are known before dependencies so `${project.version}`
  // and `${project.groupId}` can fall back to them. An explicit `<properties>`
  // entry still wins; see `seedMavenProjectProperties`.
  const parent = readPomParent(project);

  const declaredGroupId = project.groupId != null ? String(project.groupId) : undefined;
  const declaredVersion = project.version != null ? String(project.version) : undefined;
  const declaredArtifactId = project.artifactId != null ? String(project.artifactId) : undefined;
  const groupId = declaredGroupId ?? parent?.groupId;
  const artifactId = declaredArtifactId ?? path.basename(path.dirname(filePath));
  const version = declaredVersion ?? parent?.version;

  seedMavenProjectProperties(properties, {
    groupId: declaredGroupId,
    inheritedGroupId: parent?.groupId,
    artifactId: declaredArtifactId,
    inheritedArtifactId: artifactId,
    version: declaredVersion,
    inheritedVersion: parent?.version,
    parentGroupId: parent?.groupId,
    parentVersion: parent?.version,
  });

  // Properties above are the declared runtime. When none of them is set, the
  // version often lives on maven-compiler-plugin instead. Seed first so a
  // ${...} reference in that configuration can resolve, including project
  // coordinates. An explicit property still wins because this runs only when
  // javaVersion is still unset.
  if (!javaVersion) {
    javaVersion = javaVersionFromCompilerPlugin(project, properties);
  }

  // Extract dependencies. Top-level blocks are stored first. The scan
  // keeps the first versioned coordinate, so a later profile entry does not
  // replace a top-level row.
  const dependencies: PomDependency[] = [];
  appendPomDependencies(dependencies, project.dependencies, properties, {
    requireVersion: false,
    profileOnly: false,
  });

  // `<dependencyManagement>` is a version pin, not a declaration that this
  // project uses the artifact. A versioned pin is still emitted as its own
  // row when `<dependencies>` did not already name that coordinate (the
  // direct entry is stored first and wins, including its section). Scope and
  // optional on the pin use the same section rules, so a test or optional
  // pin is not recorded as a production dependency. `<scope>import</scope>`
  // (a BOM) is not test, so that pin stays `dependencies`.
  appendPomDependencies(dependencies, project.dependencyManagement?.dependencies, properties, {
    requireVersion: true,
    profileOnly: false,
  });

  // `<profiles><profile>` may be one object or an array. Activation is not
  // evaluated: `activeByDefault` and an inactive profile are both read.
  // Profile `<dependencies>` and `<dependencyManagement>` use the same scope
  // and optional rules. A profile-only production row is marked optional,
  // because that coordinate applies only when the profile is active.
  for (const profile of xmlList<{
    dependencies?: unknown;
    dependencyManagement?: { dependencies?: unknown };
  }>(project.profiles?.profile)) {
    if (!profile || typeof profile !== 'object') continue;
    appendPomDependencies(dependencies, profile.dependencies, properties, {
      requireVersion: false,
      profileOnly: true,
    });
    appendPomDependencies(dependencies, profile.dependencyManagement?.dependencies, properties, {
      requireVersion: true,
      profileOnly: true,
    });
  }

  // Modules
  const rawModules = project.modules?.module
    ? (Array.isArray(project.modules.module) ? project.modules.module : [project.modules.module])
    : [];
  const modules = rawModules.map(String);

  return {
    groupId,
    artifactId,
    version,
    packaging: project.packaging ? String(project.packaging) : undefined,
    javaVersion,
    dependencies,
    modules,
    parent,
    managementPins: readManagedPins(project),
    properties,
  };
}

/** `<properties>` entries whose value is text or a number. */
function readPomProperties(project: { properties?: unknown }): Record<string, string> {
  const properties: Record<string, string> = {};
  if (project.properties && typeof project.properties === 'object') {
    for (const [key, val] of Object.entries(project.properties)) {
      if (typeof val === 'string' || typeof val === 'number') {
        properties[key] = String(val);
      }
    }
  }
  return properties;
}

function readPomParent(project: { parent?: Record<string, unknown> }): PomParent | undefined {
  const node = project.parent;
  if (!node?.groupId || !node.artifactId) return undefined;
  return {
    groupId: String(node.groupId),
    artifactId: String(node.artifactId),
    version: String(node.version ?? ''),
    ...(node.relativePath == null ? {} : { relativePath: String(node.relativePath) }),
  };
}

/** One XML child is an object; several children are an array. */
function xmlList<T>(value: T | T[] | undefined | null): T[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function appendPomDependencies(
  dependencies: PomDependency[],
  container: unknown,
  properties: Record<string, string>,
  options: { requireVersion: boolean; profileOnly: boolean },
): void {
  if (!container || typeof container !== 'object') return;
  const nodes = xmlList<Record<string, unknown>>(
    (container as { dependency?: Record<string, unknown> | Record<string, unknown>[] }).dependency,
  );
  for (const d of nodes) {
    if (!d || typeof d !== 'object' || !d.groupId || !d.artifactId) continue;
    if (options.requireVersion && !d.version) continue;
    const dep = readPomDependency(d, properties);
    dependencies.push(options.profileOnly ? markProfileOnlyDependency(dep) : dep);
  }
}

/**
 * Profile activation is not evaluated. A profile-only row that would be a
 * production dependency is optional. `<scope>test</scope>` stays a dev row
 * and still wins over optional.
 */
function markProfileOnlyDependency(dep: PomDependency): PomDependency {
  if (dep.scope?.trim().toLowerCase() === 'test') return dep;
  if (dep.optional) return dep;
  return { ...dep, optional: true };
}

function resolveProperty(value: string, properties: Record<string, string>): string {
  return resolveMavenProperty(value, properties);
}

// ── Parent POMs (#720) ──

/** Maven's default `<relativePath>`. */
const DEFAULT_PARENT_RELATIVE_PATH = '../pom.xml';

/** A top-level `<dependencyManagement>` entry, as written. */
interface ManagedPin {
  groupId: string;
  artifactId: string;
  version: string;
  scope: string;
}

/** Top-level `<dependencyManagement>` entries. `<profiles>` are not read. */
function readManagedPins(project: { dependencyManagement?: { dependencies?: unknown } }): ManagedPin[] {
  const container = project.dependencyManagement?.dependencies;
  if (!container || typeof container !== 'object') return [];
  const pins: ManagedPin[] = [];
  for (const d of xmlList<Record<string, unknown>>(
    (container as { dependency?: Record<string, unknown> | Record<string, unknown>[] }).dependency,
  )) {
    if (!d || typeof d !== 'object' || !d.groupId || !d.artifactId) continue;
    pins.push({
      groupId: String(d.groupId),
      artifactId: String(d.artifactId),
      version: d.version == null ? '' : String(d.version),
      scope: d.scope == null ? '' : String(d.scope).trim(),
    });
  }
  return pins;
}

/** What a parent POM in the scanned directory passes down to a child. */
interface PomAncestor {
  /** `<properties>` as written in that file. */
  properties: Record<string, string>;
  /** Top-level `<dependencyManagement>` only. `<profiles>` in a parent are not read. */
  pins: ManagedPin[];
  /** That file's own `<parent>`, to continue the walk. */
  parent?: PomParent;
}

function isWithinRoot(target: string, rootDir: string): boolean {
  const rel = path.relative(path.resolve(rootDir), path.resolve(target));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * The parent file Maven reads from the checkout: `<relativePath>` from the
 * child's directory, `../pom.xml` when the element is absent, and the
 * `pom.xml` inside it when the path is a directory. Maven reads `\` as a
 * separator too. An empty `<relativePath/>` turns the local lookup off. A
 * file outside the scanned directory is not read, including through a
 * symlink, so the result is the file's real path.
 */
async function locateParentPom(
  childDir: string,
  relativePath: string | undefined,
  rootDir: string,
  io: LockfileIo,
): Promise<string | null> {
  const written = relativePath?.trim().replace(/\\/g, '/');
  if (written === '') return null;
  const target = path.resolve(childDir, written ?? DEFAULT_PARENT_RELATIVE_PATH);
  for (const candidate of [path.join(target, 'pom.xml'), target]) {
    if (!isWithinRoot(candidate, rootDir) || !(await io.exists(candidate))) continue;
    try {
      const real = await realpath(candidate);
      return isWithinRoot(real, await realpath(rootDir)) ? real : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * A parent POM, when it is the one the child names. Maven takes a file from
 * `<relativePath>` only when its groupId, artifactId and version, as written,
 * match the child's `<parent>`, and otherwise goes to a repository, which is
 * not read here. A groupId or version the file leaves out comes from its own
 * `<parent>`.
 */
function readPomAncestor(xml: string, wanted: PomParent): PomAncestor | null {
  const project = parser.parse(xml)?.project;
  if (!project || typeof project !== 'object') return null;
  const parent = readPomParent(project);
  const groupId = project.groupId != null ? String(project.groupId) : parent?.groupId;
  const artifactId = project.artifactId != null ? String(project.artifactId) : undefined;
  const version = project.version != null ? String(project.version) : parent?.version;
  if (groupId !== wanted.groupId || artifactId !== wanted.artifactId) return null;
  if (version && wanted.version && version !== wanted.version) return null;

  return { properties: readPomProperties(project), pins: readManagedPins(project), ...(parent ? { parent } : {}) };
}

/**
 * The parent POMs of `pomFile` that are in the scanned directory, nearest
 * first. The walk stops at the first parent that is missing, unreadable,
 * outside the scanned directory, for other coordinates, or already visited
 * (compared by real path, so a symlink cannot make the walk endless).
 */
async function loadPomAncestors(
  pomFile: string,
  parent: PomParent,
  rootDir: string,
  io: LockfileIo,
): Promise<PomAncestor[]> {
  const ancestors: PomAncestor[] = [];
  const visited = new Set([await realpath(pomFile).catch(() => path.resolve(pomFile))]);
  let wanted: PomParent | undefined = parent;
  let dir = path.dirname(path.resolve(pomFile));
  while (wanted) {
    const file = await locateParentPom(dir, wanted.relativePath, rootDir, io);
    if (!file || visited.has(file)) break;
    visited.add(file);
    let ancestor: PomAncestor | null;
    try {
      ancestor = readPomAncestor(await io.readText(file), wanted);
    } catch {
      // A parent that cannot be read leaves the child's versions as they are.
      break;
    }
    if (!ancestor) break;
    ancestors.push(ancestor);
    wanted = ancestor.parent;
    dir = path.dirname(file);
  }
  return ancestors;
}

/**
 * A `<dependency>` with no `<version>` takes the version that the nearest
 * parent manages, as Maven's inheritance does. A coordinate that this POM
 * gives a version anywhere (a dependency, its own `<dependencyManagement>`,
 * or a profile) keeps the row it has without parents, so a parent only adds
 * rows. Managed entries are resolved with the child's properties: a property
 * the child sets wins, and `${project.version}` is the child's version. The
 * managed `<scope>` applies when the child entry has none, including a scope
 * from a versionless entry in the child's own `<dependencyManagement>`.
 * `<optional>` is not managed, as in Maven. A BOM import
 * (`<scope>import</scope>`) is not followed. A version that still contains
 * `${` is dropped later by `mavenCoordinateReady`, so no version is invented.
 */
function withInheritedVersions(pom: PomData, ancestors: PomAncestor[]): PomDependency[] {
  if (ancestors.length === 0) return pom.dependencies;

  const properties: Record<string, string> = {};
  for (const ancestor of [...ancestors].reverse()) Object.assign(properties, ancestor.properties);
  Object.assign(properties, pom.properties);

  // This POM first, then the nearest parent. A nearer entry wins field by
  // field, so a version and a scope can come from different files.
  const managed = new Map<string, { version: string; scope: string }>();
  for (const pins of [pom.managementPins, ...ancestors.map((ancestor) => ancestor.pins)]) {
    for (const pin of pins) {
      if (pin.scope.toLowerCase() === 'import') continue;
      const key = `${resolveProperty(pin.groupId, properties)}:${resolveProperty(pin.artifactId, properties)}`;
      const entry = managed.get(key) ?? { version: '', scope: '' };
      if (!entry.version && pin.version) entry.version = resolveProperty(pin.version, properties).trim();
      if (!entry.scope && pin.scope) entry.scope = resolveProperty(pin.scope, properties).trim();
      managed.set(key, entry);
    }
  }

  const versionedHere = new Set(
    pom.dependencies.filter((dep) => dep.version).map((dep) => `${dep.groupId}:${dep.artifactId}`),
  );
  return pom.dependencies.map((dep) => {
    const key = `${dep.groupId}:${dep.artifactId}`;
    if (versionedHere.has(key)) return dep;
    const pin = managed.get(key);
    if (!pin?.version) return dep;
    const filled: PomDependency = { ...dep, version: pin.version };
    if (!dep.scope && pin.scope) filled.scope = pin.scope;
    return filled;
  });
}

const COMPILER_PLUGIN_VERSION_KEYS = ['release', 'source', 'target'] as const;

/**
 * Java version from `maven-compiler-plugin` when no POM property set one.
 * `<build><plugins>` is checked before `<pluginManagement>` (one plugin or an
 * array). Within a plugin, `<release>` wins over `<source>`, then `<target>`.
 * The value is passed through `resolveProperty`, so `${jdk.version}` works.
 * An unresolved reference is skipped so a later concrete key can still apply.
 */
function javaVersionFromCompilerPlugin(
  project: {
    build?: {
      plugins?: { plugin?: unknown };
      pluginManagement?: { plugins?: { plugin?: unknown } };
    };
  },
  properties: Record<string, string>,
): string | undefined {
  const pluginLists = [
    project.build?.plugins?.plugin,
    project.build?.pluginManagement?.plugins?.plugin,
  ];
  for (const pluginList of pluginLists) {
    for (const plugin of xmlList<Record<string, unknown>>(
      pluginList as Record<string, unknown> | Record<string, unknown>[] | undefined,
    )) {
      if (!plugin || typeof plugin !== 'object') continue;
      if (String(plugin.artifactId ?? '').trim() !== 'maven-compiler-plugin') continue;
      const configuration = plugin.configuration;
      if (!configuration || typeof configuration !== 'object') continue;
      const config = configuration as Record<string, unknown>;
      for (const key of COMPILER_PLUGIN_VERSION_KEYS) {
        const raw = config[key];
        if (typeof raw !== 'string' && typeof raw !== 'number') continue;
        const resolved = resolveProperty(String(raw), properties).trim();
        if (!resolved || resolved.includes('${')) continue;
        return resolved;
      }
    }
  }
  return undefined;
}

/** A coordinate is recorded only when group, artifact, and version are all concrete. */
function mavenCoordinateReady(dep: { groupId: string; artifactId: string; version: string }): boolean {
  if (!dep.groupId || !dep.artifactId || !dep.version) return false;
  return !dep.groupId.includes('${') && !dep.artifactId.includes('${') && !dep.version.includes('${');
}

function readPomDependency(d: Record<string, unknown>, properties: Record<string, string>): PomDependency {
  const scope = d.scope == null ? '' : String(d.scope).trim();
  return {
    groupId: resolveProperty(String(d.groupId ?? ''), properties),
    artifactId: resolveProperty(String(d.artifactId ?? ''), properties),
    version: resolveProperty(String(d.version ?? ''), properties),
    ...(scope ? { scope } : {}),
    ...(pomOptionalFlag(d.optional) ? { optional: true } : {}),
  };
}

/**
 * `<optional>true</optional>` may arrive as a boolean or as a string. Only
 * `true`, compared without regard to case, is optional.
 */
function pomOptionalFlag(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === 'string') return value.trim().toLowerCase() === 'true';
  return false;
}

/**
 * `<scope>test</scope>` (trimmed, any letter case) is a dev row and wins over
 * `<optional>true</optional>`, the same way a Cargo dev entry stays dev when
 * it also sets `optional = true`. compile, runtime, provided, system, import,
 * a missing scope, and `<optional>false</optional>` stay production unless
 * optional is true.
 */
function mavenManifestSection(dep: { scope?: string; optional?: boolean }): DepSection {
  if (dep.scope?.trim().toLowerCase() === 'test') return 'devDependencies';
  if (dep.optional) return 'optionalDependencies';
  return 'dependencies';
}

/**
 * Gradle test configurations are dev rows. `implementation`, `api`,
 * `compileOnly`, `runtimeOnly`, `annotationProcessor`, `kapt`, `ksp`,
 * `developmentOnly`, `compileOnlyApi`, variant names such as
 * `debugImplementation`, and `platform` stay production.
 * `androidTest*`, `test*` (including `testFixtures*`), `kaptTest`,
 * `kaptAndroidTest`, and `kspTest` are dev. A coordinate declared both ways
 * keeps the production row.
 */
function isGradleTestConfiguration(configuration: string): boolean {
  return (
    configuration.startsWith('androidTest') ||
    configuration.startsWith('testFixtures') ||
    configuration.startsWith('test') ||
    configuration === 'kaptTest' ||
    configuration === 'kaptAndroidTest' ||
    configuration === 'kspTest'
  );
}

function javaManifestSection(dep: { scope?: string; optional?: boolean; configuration?: string }): DepSection {
  if (dep.configuration && isGradleTestConfiguration(dep.configuration)) return 'devDependencies';
  return mavenManifestSection(dep);
}

/** The configuration name only. `testImplementation("g:a:v")` stores `testImplementation`. */
function bareGradleConfiguration(fullMatch: string): string {
  const name = /^[A-Za-z]+/.exec(fullMatch);
  return name?.[0] ?? fullMatch;
}

// ── Gradle parsing ──

interface GradleDependency {
  groupId: string;
  artifactId: string;
  version: string;
  configuration: string;
}

interface GradleData {
  javaVersion?: string;
  dependencies: GradleDependency[];
  projectName: string;
}

/**
 * One row per coordinate. A versioned production configuration replaces a
 * test row, whichever line comes first. A later versioned row fills a row
 * that has no version. Two production rows, and two test rows, keep the first.
 */
function considerGradleDep(deps: GradleDependency[], dep: GradleDependency): void {
  const index = deps.findIndex((row) => row.groupId === dep.groupId && row.artifactId === dep.artifactId);
  if (index === -1) {
    deps.push(dep);
    return;
  }
  const existing = deps[index]!;
  if (!dep.version) return;
  if (!existing.version) {
    deps[index] = dep;
    return;
  }
  if (isGradleTestConfiguration(existing.configuration) && !isGradleTestConfiguration(dep.configuration)) {
    deps[index] = dep;
  }
}

/**
 * Configuration names on a Gradle dependency line. The leading word boundary
 * is applied by each caller so `api` does not match inside `myapi` and `kapt`
 * does not match inside `xkapt`.
 *
 * A lowercase base name (`implementation`, `api`, `compileOnly`, `runtimeOnly`)
 * is listed on its own. Any other letter prefix plus a capitalized suffix
 * covers Android and Kotlin variants (`androidTestImplementation`,
 * `debugApi`, `freeDebugCompileOnly`, `releaseRuntimeOnly`, `testFixturesApi`,
 * `compileOnlyApi`). `kapt` / `ksp` include their test forms. `annotationProcessor`
 * and `developmentOnly` have no shared suffix.
 */
const GRADLE_CONFIG_NAMES = [
  '[A-Za-z]+(?:Implementation|Api|CompileOnly|RuntimeOnly)',
  'implementation',
  'api',
  'compileOnly',
  'runtimeOnly',
  'annotationProcessor',
  'kapt(?:AndroidTest|Test)?',
  'ksp(?:Test)?',
  'developmentOnly',
].join('|');

interface GradleDepEvent {
  index: number;
  dep: GradleDependency;
}

/** `key=value` lines from a gradle.properties file. `#` and `!` start comments. */
export function parseGradleProperties(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (!key || !value) continue;
    out.set(key, value);
  }
  return out;
}

/**
 * Simple literal assignments in a build file: `ext { name = '…' }`,
 * `ext.name = '…'`, `ext['name'] = '…'`, and Kotlin `val name = "…"`.
 * Anything computed stays unresolved.
 */
function collectGradleVariables(content: string, variables: Map<string, string>): void {
  const extBlock = /\bext\s*\{([\s\S]*?)\}/g;
  let match: RegExpExecArray | null;
  while ((match = extBlock.exec(content)) !== null) {
    const assignment = /(?:^|[\s;,{])([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(['"])([^'"]*)\2/g;
    let inner: RegExpExecArray | null;
    while ((inner = assignment.exec(match[1]!)) !== null) {
      variables.set(inner[1]!, inner[3]!);
    }
  }

  const extAssignment = /\bext\.([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(['"])([^'"]*)\2/g;
  while ((match = extAssignment.exec(content)) !== null) {
    variables.set(match[1]!, match[3]!);
  }

  const extIndexAssignment = /\bext\[\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\1\s*\]\s*=\s*(['"])([^'"]*)\3/g;
  while ((match = extIndexAssignment.exec(content)) !== null) {
    variables.set(match[2]!, match[4]!);
  }

  const kotlinVal = /\bval\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*String\s*)?=\s*"([^"]*)"/g;
  while ((match = kotlinVal.exec(content)) !== null) {
    variables.set(match[1]!, match[2]!);
  }
}

/**
 * Replace `$name` / `${name}` from the collected variables. Unknown names stay as written.
 * A bare `$name` stops at a dot, as in a Groovy string, so `$v.RELEASE` reads `v`.
 */
function resolveGradleVariables(notation: string, variables: ReadonlyMap<string, string>): string {
  return notation.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_.]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (whole: string, braced: string | undefined, bare: string | undefined) =>
      variables.get(braced ?? bare ?? '') ?? whole,
  );
}

function pushGradleCoord(
  events: GradleDepEvent[],
  index: number,
  notation: string,
  configuration: string,
  variables: ReadonlyMap<string, string>,
): void {
  const parts = resolveGradleVariables(notation, variables).split(':');
  if (parts.length < 2) return;
  events.push({
    index,
    dep: {
      groupId: parts[0]!,
      artifactId: parts[1]!,
      version: parts[2] ?? '',
      configuration,
    },
  });
}

/**
 * Map notation in either DSL, with or without parentheses, keys in any order.
 *
 * Groovy: `implementation group: 'g', name: 'a', version: '1'`
 *         `testImplementation(group: "g", name: "a", version: "1")`
 * Kotlin: `implementation(group = "g", name = "a", version = "1")`
 *
 * A missing `version` key is the same coordinate as a string with no version
 * (`implementation 'g:a'`). The built notation goes through `pushGradleCoord`
 * so the configuration name, section rules, and de-duplication stay shared
 * with string notation. Quoted values only — an unquoted token such as
 * `transitive: false` is skipped so a later version key is still read.
 */
function pushGradleMapDeps(
  events: GradleDepEvent[],
  content: string,
  variables: ReadonlyMap<string, string>,
): void {
  const startRe = new RegExp(
    `\\b(?:${GRADLE_CONFIG_NAMES})\\s*\\(?\\s*(?=(?:group|name|version)\\s*[:=])`,
    'g',
  );
  const pairRe = /([A-Za-z_][A-Za-z0-9_]*)\s*[:=]\s*(?:(['"])([^'"]*)\2|([^,\s)]+))/y;
  let match: RegExpExecArray | null;
  while ((match = startRe.exec(content)) !== null) {
    const fields = new Map<string, string>();
    let cursor = match.index + match[0].length;
    let expectComma = false;
    while (cursor <= content.length) {
      const separator = expectComma ? /\s*,\s*/y : /\s*/y;
      separator.lastIndex = cursor;
      const gap = separator.exec(content);
      if (!gap) break;
      if (expectComma && !gap[0].includes(',')) break;
      const at = cursor + gap[0].length;
      pairRe.lastIndex = at;
      const pair = pairRe.exec(content);
      if (!pair) break;
      const key = pair[1]!;
      if (pair[2] && (key === 'group' || key === 'name' || key === 'version')) {
        fields.set(key, pair[3] ?? '');
      }
      cursor = pairRe.lastIndex;
      expectComma = true;
    }
    const groupId = fields.get('group');
    const artifactId = fields.get('name');
    if (groupId && artifactId) {
      const version = fields.get('version');
      const notation = version ? `${groupId}:${artifactId}:${version}` : `${groupId}:${artifactId}`;
      pushGradleCoord(events, match.index, notation, bareGradleConfiguration(match[0]), variables);
    }
    startRe.lastIndex = Math.max(cursor, match.index + match[0].length);
  }
}

export function parseGradleBuild(
  content: string,
  filePath: string,
  catalog?: GradleVersionCatalog | null,
  properties?: ReadonlyMap<string, string>,
): GradleData {
  const projectName = path.basename(path.dirname(filePath));
  const variables = new Map<string, string>(properties);
  collectGradleVariables(content, variables);

  // Detect Java/JVM version
  let javaVersion: string | undefined;

  // sourceCompatibility/targetCompatibility = '17'
  const compatMatch = content.match(/(?:sourceCompatibility|targetCompatibility|javaVersion)\s*[=:]\s*['"]?(?:JavaVersion\.VERSION_)?(\d+(?:[._]\d+)*)['"]?/);
  if (compatMatch) javaVersion = compatMatch[1]!.replace(/_/g, '.');

  // java { toolchain { languageVersion = JavaLanguageVersion.of(17) } }
  // kotlin { jvmToolchain { languageVersion.set(JavaLanguageVersion.of(17)) } }
  const toolchainMatch = content.match(/JavaLanguageVersion\.of\((\d+)\)/);
  if (toolchainMatch) javaVersion = toolchainMatch[1];

  // kotlin { jvmToolchain(17) }
  const kotlinToolchainMatch = content.match(/\bjvmToolchain\s*\(\s*(\d+)\s*\)/);
  if (kotlinToolchainMatch) javaVersion = kotlinToolchainMatch[1];

  const events: GradleDepEvent[] = [];

  // Parse dependencies: implementation 'group:artifact:version'
  // The optional parenthesis also matches Kotlin DSL `implementation("g:a:v")`.
  const depRegex = new RegExp(`\\b(?:${GRADLE_CONFIG_NAMES})\\s*(?:\\(?\\s*)?['"]([^'"]+)['"]`, 'g');
  let match: RegExpExecArray | null;
  while ((match = depRegex.exec(content)) !== null) {
    pushGradleCoord(events, match.index, match[1]!, bareGradleConfiguration(match[0]!), variables);
  }

  // Parse Kotlin DSL: implementation("group:artifact:version")
  const kotlinDepRegex = new RegExp(`\\b(?:${GRADLE_CONFIG_NAMES})\\s*\\(\\s*"([^"]+)"\\s*\\)`, 'g');
  while ((match = kotlinDepRegex.exec(content)) !== null) {
    pushGradleCoord(events, match.index, match[1]!, bareGradleConfiguration(match[0]!), variables);
  }

  // Parse platform/BOM dependencies
  const platformRegex = new RegExp(
    `\\b(${GRADLE_CONFIG_NAMES})\\s*(?:\\(?\\s*)?(?:platform|enforcedPlatform)\\s*\\(\\s*['"]([^'"]+)['"]\\s*\\)`,
    'g',
  );
  while ((match = platformRegex.exec(content)) !== null) {
    const configuration = isGradleTestConfiguration(match[1]!) ? match[1]! : 'platform';
    pushGradleCoord(events, match.index, match[2]!, configuration, variables);
  }

  pushGradleMapDeps(events, content, variables);

  if (catalog) {
    for (const use of gradleCatalogUses(content, catalog, GRADLE_CONFIG_NAMES)) {
      events.push({
        index: use.index,
        dep: {
          groupId: use.groupId,
          artifactId: use.artifactId,
          version: use.version,
          configuration: use.configuration,
        },
      });
    }
  }

  events.sort((a, b) => a.index - b.index);
  const deps: GradleDependency[] = [];
  for (const event of events) considerGradleDep(deps, event.dep);

  return { javaVersion, dependencies: deps, projectName };
}

/**
 * Load `gradle.properties` from the repository root and the project directory.
 * The project file is read last, so a key there overrides the root value.
 */
async function loadGradleProperties(
  dir: string,
  rootDir: string,
  io: LockfileIo,
): Promise<Map<string, string>> {
  const files = [path.join(path.resolve(rootDir), 'gradle.properties')];
  const projectFile = path.join(path.resolve(dir), 'gradle.properties');
  if (projectFile !== files[0]) files.push(projectFile);

  const properties = new Map<string, string>();
  for (const file of files) {
    try {
      if (!(await io.exists(file))) continue;
      for (const [key, value] of parseGradleProperties(await io.readText(file))) {
        properties.set(key, value);
      }
    } catch {
      // An unreadable property file leaves its variables unresolved.
    }
  }
  return properties;
}

/**
 * Convert a Maven version string to semver where possible.
 */
function mavenToSemver(ver: string): string | null {
  const trimmed = ver.trim();
  if (!trimmed || trimmed.includes('$')) return null;
  // Peel `+build` before splitting on `.`, or a dotted build id (`+build.7`) is
  // treated as extra numeric components and then dropped by `semver.valid`.
  const { core, build } = splitBuildMetadata(trimmed);
  // Maven pre-release markers — both hyphen (-alpha, -rc) and dot (.Beta1, .RC1) forms
  if (/(?:[-.](?:SNAPSHOT|alpha|beta|rc|M\d+|CR\d+))/i.test(core)) return null;
  let v = core.replace(/\.(?:RELEASE|Final|GA)$/i, '');
  const parts = v.split('.');
  while (parts.length < 3) parts.push('0');
  v = parts.slice(0, 3).join('.');
  return recordedSemver(build ? `${v}${build}` : v);
}

// ── Main scanner ──

const JAVA_MANIFEST_FILES = new Set(['pom.xml', 'build.gradle', 'build.gradle.kts']);

export async function scanJavaProjects(
  rootDir: string,
  mavenCache: MavenCache,
  cache?: FileCache,
  projectScanTimeout?: number,
  catalog: RuntimeCatalog = BUNDLED_RUNTIME_CATALOG,
): Promise<ProjectScan[]> {
  const manifestFiles = cache
    ? await cache.findFiles(rootDir, (name) => JAVA_MANIFEST_FILES.has(name))
    : await findJavaManifests(rootDir);

  // Group by directory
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
      const scanPromise = scanOneJavaProject(dir, files, rootDir, mavenCache, cache, catalog);
      const result = await withTimeout(scanPromise, STUCK_TIMEOUT_MS);
      if (result.ok) {
        results.push(result.value);
      } else {
        const relPath = path.relative(rootDir, dir);
        if (cache) cache.addStuckPath(relPath || '.');
        console.error(`Timeout scanning Java project ${dir} (>${STUCK_TIMEOUT_MS / 1000}s) — skipped`);
        if (cache?.shouldShowTimeoutHint()) {
          console.error(`  Tip: increase projectScanTimeout in vibgrate.config.ts (or --project-scan-timeout <seconds>) for large projects`);
        }
      }
    } catch (e: unknown) {
      rethrowLockfileParseError(e);
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`Error scanning Java project ${dir}: ${msg}`);
    }
  }

  // Resolve module references between projects
  const projectPathMap = new Map<string, string>();
  for (const p of results) {
    projectPathMap.set(p.name, p.path);
  }

  return results;
}

async function findJavaManifests(rootDir: string): Promise<string[]> {
  const { findFiles } = await import('../utils/fs.js');
  return findFiles(rootDir, (name) => JAVA_MANIFEST_FILES.has(name));
}

/**
 * Java version from a jenv, SDKMAN or asdf version name: the first `-`-separated
 * part that starts with a digit, so `17`, `openjdk64-17.0.10`, `17.0.10-tem` and
 * `temurin-17.0.10+7` all give `17`, the major a build file declares. The legacy
 * `1.8` form stays `1.8`, as a build file writes it. `system` and other names
 * without a version give none.
 */
export function javaPinVersion(name: string): string | undefined {
  for (const part of name.split('-')) {
    const match = /^(\d+)(?:\.(\d+))?/.exec(part);
    if (!match) continue;
    return match[1] === '1' && match[2] !== undefined ? `1.${match[2]}` : match[1];
  }
  return undefined;
}

/** Non-blank lines with a `#` comment removed, after any byte order mark. */
function pinFileLines(content: string): string[] {
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const lines: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (line) lines.push(line);
  }
  return lines;
}

/** Java version from jenv's `.java-version`: the first token of its first line. */
export function javaVersionFromJavaVersionFile(content: string): string | undefined {
  const line = pinFileLines(content)[0];
  return line ? javaPinVersion(line.split(/\s+/)[0]!) : undefined;
}

/** Java version from the `java=` entry of SDKMAN's `.sdkmanrc`, such as `java=17.0.10-tem`. */
export function javaVersionFromSdkmanrc(content: string): string | undefined {
  for (const line of pinFileLines(content)) {
    const match = /^java\s*=\s*(\S+)/.exec(line);
    if (match) return javaPinVersion(match[1]!);
  }
  return undefined;
}

/**
 * Java version from the `java` entry of asdf's `.tool-versions`: the first of its
 * names with a version in it, so `java system temurin-17.0.10` gives `17`.
 */
export function javaVersionFromToolVersions(content: string): string | undefined {
  for (const line of pinFileLines(content)) {
    const [tool, ...names] = line.split(/\s+/);
    if (tool !== 'java') continue;
    for (const name of names) {
      const version = javaPinVersion(name);
      if (version) return version;
    }
  }
  return undefined;
}

/** Pin files in the order they win: jenv, then SDKMAN, then asdf. */
const JAVA_PIN_FILES: ReadonlyArray<readonly [string, (content: string) => string | undefined]> = [
  ['.java-version', javaVersionFromJavaVersionFile],
  ['.sdkmanrc', javaVersionFromSdkmanrc],
  ['.tool-versions', javaVersionFromToolVersions],
];

/**
 * Java version pinned beside the manifest, for a build that declares none.
 * A missing, unreadable or unparsable pin file is skipped.
 */
async function javaVersionFromPinFiles(dir: string, io: LockfileIo): Promise<string | undefined> {
  for (const [name, read] of JAVA_PIN_FILES) {
    const file = path.join(dir, name);
    try {
      if (!(await io.exists(file))) continue;
      const version = read(await io.readText(file));
      if (version) return version;
    } catch {
      // An optional pin file must not fail the project scan.
    }
  }
  return undefined;
}

async function scanOneJavaProject(
  dir: string,
  manifestFiles: string[],
  rootDir: string,
  mavenCache: MavenCache,
  cache: FileCache | undefined,
  catalog: RuntimeCatalog,
): Promise<ProjectScan> {
  const relDir = path.relative(rootDir, dir) || '.';
  let projectName = path.basename(dir === rootDir ? rootDir : dir);
  let javaVersion: string | undefined;
  const allDeps = new Map<string, { groupId: string; artifactId: string; version: string; scope?: string; optional?: boolean; configuration?: string }>();
  const projectReferences: ProjectReference[] = [];

  // Shared by the version catalog and gradle.lockfile. The lockfile is applied
  // later and wins for resolvedVersion; the catalog only fills declared pins.
  const lockIo: LockfileIo = {
    exists: (p) => (cache ? cache.pathExists(p) : pathExists(p)),
    readText: (p) => (cache ? cache.readTextFile(p) : readTextFile(p)),
    readJson: <T>(p: string) => (cache ? cache.readJsonFile<T>(p) : readJsonFile<T>(p)),
  };
  const versionCatalog = await loadGradleVersionCatalog(dir, rootDir, lockIo);
  const gradleProperties = await loadGradleProperties(dir, rootDir, lockIo);

  // Parse manifests — prefer pom.xml over Gradle
  for (const f of manifestFiles) {
    const fileName = path.basename(f);
    const content = cache ? await cache.readTextFile(f) : await readTextFile(f);

    if (fileName === 'pom.xml') {
      const pom = parsePom(content, f);
      if (pom.artifactId) projectName = pom.artifactId;
      if (pom.javaVersion) javaVersion = pom.javaVersion;

      // A <dependency> with no <version> can take it from a parent POM in the
      // scanned directory.
      const ancestors = pom.parent && pom.dependencies.some((dep) => !dep.version)
        ? await loadPomAncestors(f, pom.parent, rootDir, lockIo)
        : [];
      for (const dep of withInheritedVersions(pom, ancestors)) {
        const key = `${dep.groupId}:${dep.artifactId}`;
        if (!allDeps.has(key) && mavenCoordinateReady(dep)) {
          allDeps.set(key, dep);
        }
      }

      // Module references
      for (const mod of pom.modules) {
        projectReferences.push({
          path: path.join(relDir, mod),
          name: mod,
          refType: 'project',
        });
      }
    } else if (fileName === 'build.gradle' || fileName === 'build.gradle.kts') {
      const gradle = parseGradleBuild(content, f, versionCatalog, gradleProperties);
      if (gradle.projectName) projectName = gradle.projectName;
      if (gradle.javaVersion) javaVersion = gradle.javaVersion;

      for (const dep of gradle.dependencies) {
        const key = `${dep.groupId}:${dep.artifactId}`;
        if (!dep.version) continue;
        const existing = allDeps.get(key);
        if (!existing) {
          allDeps.set(key, dep);
          continue;
        }
        // A production configuration in a later Gradle file replaces a test
        // row from an earlier one. A test row does not replace production.
        if (
          existing.configuration &&
          isGradleTestConfiguration(existing.configuration) &&
          !isGradleTestConfiguration(dep.configuration)
        ) {
          allDeps.set(key, dep);
        }
      }
    }
  }

  // POM properties, maven-compiler-plugin and the Gradle toolchain win. A build
  // that pins the JDK only with jenv, SDKMAN or asdf otherwise reports no
  // runtime and no runtime lag (#711).
  if (!javaVersion) javaVersion = await javaVersionFromPinFiles(dir, lockIo);

  // Determine Java runtime lag
  let runtimeMajorsBehind: number | undefined;
  let runtimeEol: boolean | null | undefined;
  let runtimeEolDate: string | undefined;
  const javaLts = latestLts(catalog, 'java')?.major;
  const runtimeLatest = javaLts !== undefined ? String(javaLts) : undefined;

  if (javaVersion) {
    const jvMatch = javaVersion.match(/^(1\.)?(\d+)/);
    if (jvMatch) {
      // Handle "1.8" → 8, "11" → 11, "17" → 17
      const major = jvMatch[1] ? parseInt(jvMatch[2]!, 10) : parseInt(jvMatch[2]!, 10);
      if (javaLts !== undefined) runtimeMajorsBehind = Math.max(0, javaLts - major);
    }
    runtimeEol = runtimeEolStatus(catalog, 'java', javaVersion);
    const cycle = extractCycle('java', javaVersion);
    if (cycle) runtimeEolDate = eolDate(catalog, 'java', cycle);
  }

  // Gradle's optional dependency locking pins exact resolved versions in gradle.lockfile (beside
  // build.gradle). Prefer it over the declared version, a version-catalog pin, and a BOM-supplied
  // version. currentSpec stays the declared or catalog text. Maven projects have no such file, so
  // this is a no-op there.
  const lockIndex: GradleLockIndex | null = await loadGradleLockIndex(dir, lockIo).catch((err: unknown) => {
    rethrowLockfileParseError(err);
    return null;
  });

  // Resolve dependencies against Maven Central
  const dependencies: DependencyRow[] = [];
  const frameworks: DetectedFramework[] = [];
  const buckets = { current: 0, oneBehind: 0, twoPlusBehind: 0, unknown: 0 };

  const depEntries = [...allDeps.entries()];
  const metaPromises = depEntries.map(async ([key, dep]) => {
    const meta = await mavenCache.get(dep.groupId, dep.artifactId);
    return { key, dep, meta };
  });

  const resolved = await Promise.all(metaPromises);

  for (const { key, dep, meta } of resolved) {
    // Prefer the lockfile's exact version for this coordinate; else the declared version.
    const lockedVersion = lockIndex?.resolve(key) ?? null;
    const resolvedVersion = mavenToSemver(lockedVersion ?? dep.version);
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
        drift = 'current';
      }

      if (majorsBehind <= 0) buckets.current++;
      else if (majorsBehind === 1) buckets.oneBehind++;
      else buckets.twoPlusBehind++;
    } else {
      buckets.unknown++;
    }

    dependencies.push({
      package: key,
      section: javaManifestSection(dep),
      currentSpec: dep.version,
      resolvedVersion,
      latestStable,
      majorsBehind,
      drift,
    });

    // Detect known frameworks
    if (key in KNOWN_JAVA_FRAMEWORKS) {
      frameworks.push({
        name: KNOWN_JAVA_FRAMEWORKS[key]!,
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
    type: 'java',
    path: relDir,
    name: projectName,
    runtime: javaVersion ? `Java ${javaVersion}` : undefined,
    runtimeLatest,
    runtimeMajorsBehind,
    runtimeEol,
    runtimeEolDate,
    targetFramework: javaVersion ? `Java ${javaVersion}` : undefined,
    frameworks,
    dependencies,
    dependencyAgeBuckets: buckets,
    projectReferences: projectReferences.length > 0 ? projectReferences : undefined,
    fileCount,
  };
}
