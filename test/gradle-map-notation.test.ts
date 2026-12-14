/**
 * Gradle map notation is a dependency row. Groovy writes `key: 'value'` and
 * Kotlin DSL writes `key = "value"`, with or without parentheses, keys in any
 * order. The configuration name is the bare word, so `testImplementation`
 * is a dev row. A map with no version key matches a string coordinate with
 * no version: the parse row has an empty version, and the scan drops it.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseGradleBuild, scanJavaProjects } from '../src/core-open/scanners/java-scanner.js';
import { MavenCache } from '../src/core-open/scanners/maven-cache.js';
import { Semaphore } from '../src/core-open/utils/semaphore.js';

function offlineMavenCache(): MavenCache {
  const cache = new MavenCache(new Semaphore(1));
  vi.spyOn(cache, 'get').mockImplementation(async () => ({
    latest: null,
    stableVersions: [],
    latestStableOverall: null,
  }));
  return cache;
}

describe('Gradle map notation', () => {
  let root: string;

  afterEach(() => {
    vi.restoreAllMocks();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('reads Groovy map notation in any key order', () => {
    const parsed = parseGradleBuild(
      [
        "implementation group: 'org.apache.commons', name: 'commons-lang3', version: '3.14.0'",
        'testImplementation(group: "junit", name: "junit", version: "4.13.2")',
        "api(name: 'guava', group: 'com.google.guava', version: '33.2.0-jre')",
        [
          'implementation(',
          "    group: 'com.example',",
          "    name: 'classified',",
          "    classifier: 'sources',",
          "    version: '1.2.3'",
          ')',
        ].join('\n'),
        "implementation 'org.springframework:spring-core:6.1.0'",
        "implementation('com.example:direct:1.0.0') {",
        "    exclude group: 'org.apache.commons', module: 'commons-lang3'",
        '}',
      ].join('\n'),
      'proj/build.gradle',
    );
    expect(parsed.dependencies).toEqual([
      { groupId: 'org.apache.commons', artifactId: 'commons-lang3', version: '3.14.0', configuration: 'implementation' },
      { groupId: 'junit', artifactId: 'junit', version: '4.13.2', configuration: 'testImplementation' },
      { groupId: 'com.google.guava', artifactId: 'guava', version: '33.2.0-jre', configuration: 'api' },
      { groupId: 'com.example', artifactId: 'classified', version: '1.2.3', configuration: 'implementation' },
      { groupId: 'org.springframework', artifactId: 'spring-core', version: '6.1.0', configuration: 'implementation' },
      { groupId: 'com.example', artifactId: 'direct', version: '1.0.0', configuration: 'implementation' },
    ]);
  });

  it('reads Kotlin map notation in any key order, with or without parentheses', () => {
    const parsed = parseGradleBuild(
      [
        'implementation(group = "org.apache.commons", name = "commons-lang3", version = "3.14.0")',
        'testImplementation(group = "junit", name = "junit", version = "4.13.2")',
        'runtimeOnly(version = "1.0.0", name = "runtime-lib", group = "com.example")',
        'api group = "com.google.guava", name = "guava", version = "33.2.0-jre"',
        'implementation("org.flywaydb:flyway-core:10.0.0")',
      ].join('\n'),
      'proj/build.gradle.kts',
    );
    expect(parsed.dependencies).toEqual([
      { groupId: 'org.apache.commons', artifactId: 'commons-lang3', version: '3.14.0', configuration: 'implementation' },
      { groupId: 'junit', artifactId: 'junit', version: '4.13.2', configuration: 'testImplementation' },
      { groupId: 'com.example', artifactId: 'runtime-lib', version: '1.0.0', configuration: 'runtimeOnly' },
      { groupId: 'com.google.guava', artifactId: 'guava', version: '33.2.0-jre', configuration: 'api' },
      { groupId: 'org.flywaydb', artifactId: 'flyway-core', version: '10.0.0', configuration: 'implementation' },
    ]);
  });

  it('lets a versioned production row replace a map test row', () => {
    const parsed = parseGradleBuild(
      [
        'testImplementation(group: "com.example", name: "both", version: "9.9.9")',
        "implementation group: 'com.example', name: 'both', version: '1.2.3'",
      ].join('\n'),
      'proj/build.gradle',
    );
    expect(parsed.dependencies).toEqual([
      { groupId: 'com.example', artifactId: 'both', version: '1.2.3', configuration: 'implementation' },
    ]);
  });

  it('treats a map entry with no version key like a string entry with no version', async () => {
    const stringSource = [
      "implementation 'org.apache.commons:commons-lang3'",
      "testImplementation 'junit:junit'",
      "implementation 'com.example:filled:2.0.0'",
    ].join('\n');
    const mapSource = [
      "implementation group: 'org.apache.commons', name: 'commons-lang3'",
      'testImplementation(group: "junit", name: "junit")',
      "implementation group: 'com.example', name: 'filled'",
      "implementation 'com.example:filled:2.0.0'",
    ].join('\n');
    const stringParsed = parseGradleBuild(stringSource, 'proj/build.gradle');
    const mapParsed = parseGradleBuild(mapSource, 'proj/build.gradle');
    expect(mapParsed.dependencies).toEqual([
      { groupId: 'org.apache.commons', artifactId: 'commons-lang3', version: '', configuration: 'implementation' },
      { groupId: 'junit', artifactId: 'junit', version: '', configuration: 'testImplementation' },
      { groupId: 'com.example', artifactId: 'filled', version: '2.0.0', configuration: 'implementation' },
    ]);
    expect(mapParsed.dependencies).toEqual(stringParsed.dependencies);

    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-gradle-map-'));
    const cache = offlineMavenCache();
    fs.writeFileSync(path.join(root, 'build.gradle'), stringSource);
    const stringScan = await scanJavaProjects(root, cache);
    fs.writeFileSync(path.join(root, 'build.gradle'), mapSource);
    const mapScan = await scanJavaProjects(root, cache);
    expect(stringScan[0]?.dependencies.map((dep) => [dep.package, dep.currentSpec, dep.section])).toEqual([
      ['com.example:filled', '2.0.0', 'dependencies'],
    ]);
    expect(mapScan[0]?.dependencies).toEqual(stringScan[0]?.dependencies);
  });

  it.each([
    [
      'build.gradle',
      [
        "implementation group: 'org.apache.commons', name: 'commons-lang3', version: '3.14.0'",
        'testImplementation(group: "junit", name: "junit", version: "4.13.2")',
        'testImplementation group: "org.hamcrest", name: "hamcrest", version: "2.2"',
      ].join('\n'),
    ],
    [
      'build.gradle.kts',
      [
        'implementation(group = "org.apache.commons", name = "commons-lang3", version = "3.14.0")',
        'testImplementation(group = "junit", name = "junit", version = "4.13.2")',
        'testImplementation group = "org.hamcrest", name = "hamcrest", version = "2.2"',
      ].join('\n'),
    ],
  ])('keeps map rows in %s and marks testImplementation as dev', async (fileName, source) => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-gradle-map-'));
    fs.writeFileSync(path.join(root, fileName), source);
    const projects = await scanJavaProjects(root, offlineMavenCache());
    expect(projects).toHaveLength(1);
    const rows = new Map(projects[0]!.dependencies.map((dep) => [dep.package, dep]));
    expect(rows.get('org.apache.commons:commons-lang3')?.currentSpec).toBe('3.14.0');
    expect(rows.get('org.apache.commons:commons-lang3')?.section).toBe('dependencies');
    expect(rows.get('junit:junit')?.currentSpec).toBe('4.13.2');
    expect(rows.get('junit:junit')?.section).toBe('devDependencies');
    expect(rows.get('org.hamcrest:hamcrest')?.currentSpec).toBe('2.2');
    expect(rows.get('org.hamcrest:hamcrest')?.section).toBe('devDependencies');
    expect([...rows.keys()].sort()).toEqual([
      'junit:junit',
      'org.apache.commons:commons-lang3',
      'org.hamcrest:hamcrest',
    ]);
  });
});
