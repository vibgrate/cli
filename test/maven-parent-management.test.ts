/**
 * A child POM that lists a dependency with no `<version>` takes the version
 * that its parent chain manages in `<dependencyManagement>`, when those parent
 * files are in the scanned directory (#720). Nothing is fetched from Maven
 * Central, so every scan here runs against an offline cache.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MavenCache } from '../src/core-open/scanners/maven-cache.js';
import { scanJavaProjects } from '../src/core-open/scanners/java-scanner.js';
import { Semaphore } from '../src/core-open/utils/semaphore.js';
import { collectLockfileGraph, toCycloneDx } from '../src/reporting/commands/sbom.js';
import type { ProjectScan, ScanArtifact } from '../src/reporting/types.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/maven-multi-module', import.meta.url));

function offlineMavenCache(): MavenCache {
  const cache = new MavenCache(new Semaphore(1));
  vi.spyOn(cache, 'get').mockImplementation(async () => ({
    latest: null,
    stableVersions: [],
    latestStableOverall: null,
  }));
  return cache;
}

function artifact(projects: ProjectScan[], rootPath: string): ScanArtifact {
  return {
    schemaVersion: '1.0',
    timestamp: '2026-02-19T00:00:00.000Z',
    vibgrateVersion: '0.0.1',
    rootPath,
    drift: {
      score: 0,
      riskLevel: 'low',
      components: { runtimeScore: 0, frameworkScore: 0, dependencyScore: 0, eolScore: 0 },
    },
    findings: [],
    projects,
  };
}

/** `[package, currentSpec, section]` for one project, sorted by package. */
function rows(projects: ProjectScan[], name: string): Array<[string, string | null, string]> {
  const project = projects.find((candidate) => candidate.name === name);
  expect(project, `project ${name}`).toBeDefined();
  return project!.dependencies
    .map((dep): [string, string | null, string] => [dep.package, dep.currentSpec, dep.section])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

interface Coordinate {
  g: string;
  a: string;
  v?: string;
  scope?: string;
  optional?: boolean;
}

interface PomSpec {
  /** `relativePath: ''` writes `<relativePath/>`. */
  parent?: { g: string; a: string; v: string; relativePath?: string };
  g?: string;
  a: string;
  v?: string;
  properties?: Record<string, string>;
  managed?: Coordinate[];
  dependencies?: Coordinate[];
  profileDependencies?: Coordinate[];
  profileManaged?: Coordinate[];
}

function dependencyXml(list: Coordinate[]): string {
  return list
    .map(({ g, a, v, scope, optional }) => [
      '      <dependency>',
      `        <groupId>${g}</groupId>`,
      `        <artifactId>${a}</artifactId>`,
      ...(v === undefined ? [] : [`        <version>${v}</version>`]),
      ...(scope === undefined ? [] : [`        <scope>${scope}</scope>`]),
      ...(optional ? ['        <optional>true</optional>'] : []),
      '      </dependency>',
    ].join('\n'))
    .join('\n');
}

function pom(spec: PomSpec): string {
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<project>', '  <modelVersion>4.0.0</modelVersion>'];
  if (spec.parent) {
    const { g, a, v, relativePath } = spec.parent;
    lines.push('  <parent>', `    <groupId>${g}</groupId>`, `    <artifactId>${a}</artifactId>`, `    <version>${v}</version>`);
    if (relativePath === '') lines.push('    <relativePath/>');
    else if (relativePath !== undefined) lines.push(`    <relativePath>${relativePath}</relativePath>`);
    lines.push('  </parent>');
  }
  if (spec.g) lines.push(`  <groupId>${spec.g}</groupId>`);
  lines.push(`  <artifactId>${spec.a}</artifactId>`);
  if (spec.v) lines.push(`  <version>${spec.v}</version>`);
  if (spec.properties) {
    lines.push('  <properties>');
    for (const [key, value] of Object.entries(spec.properties)) lines.push(`    <${key}>${value}</${key}>`);
    lines.push('  </properties>');
  }
  if (spec.managed) {
    lines.push('  <dependencyManagement>', '    <dependencies>', dependencyXml(spec.managed), '    </dependencies>', '  </dependencyManagement>');
  }
  if (spec.dependencies) lines.push('  <dependencies>', dependencyXml(spec.dependencies), '  </dependencies>');
  if (spec.profileDependencies || spec.profileManaged) {
    lines.push('  <profiles>', '    <profile>', '      <id>extra</id>');
    if (spec.profileManaged) {
      lines.push('      <dependencyManagement>', '      <dependencies>', dependencyXml(spec.profileManaged), '      </dependencies>', '      </dependencyManagement>');
    }
    if (spec.profileDependencies) lines.push('      <dependencies>', dependencyXml(spec.profileDependencies), '      </dependencies>');
    lines.push('    </profile>', '  </profiles>');
  }
  lines.push('</project>', '');
  return lines.join('\n');
}

const PARENT = { g: 'com.acme', a: 'parent', v: '1.0.0' };

function parentPom(spec: Partial<PomSpec> = {}): string {
  return pom({ g: PARENT.g, a: PARENT.a, v: PARENT.v, ...spec });
}

const roots: string[] = [];

function tree(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-maven-parent-'));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('Maven versions managed by a parent POM in the scanned directory', () => {
  it('fills the maven-multi-module child from its parent and exports those versions', async () => {
    const projects = await scanJavaProjects(FIXTURE, offlineMavenCache());

    expect(rows(projects, 'app')).toEqual([
      ['com.google.code.gson:gson', '2.11.0', 'dependencies'],
      ['org.apache.commons:commons-lang3', '3.17.0', 'dependencies'],
    ]);
    // The parent keeps its own rows for the versioned pins, as before.
    expect(rows(projects, 'parent')).toEqual([
      ['com.google.code.gson:gson', '2.11.0', 'dependencies'],
      ['org.apache.commons:commons-lang3', '3.17.0', 'dependencies'],
    ]);

    const scanArtifact = artifact(projects, 'maven-multi-module');
    const cdx = toCycloneDx(scanArtifact, collectLockfileGraph(scanArtifact, FIXTURE)) as {
      components: Array<{ name: string; version: string; properties?: Array<{ name: string; value: string }> }>;
    };
    for (const [name, version] of [
      ['com.google.code.gson:gson', '2.11.0'],
      ['org.apache.commons:commons-lang3', '3.17.0'],
    ]) {
      const component = cdx.components.find((candidate) => candidate.name === name);
      expect(component?.version).toBe(version);
      const projectsProperty = component?.properties?.find((property) => property.name === 'vibgrate:projects');
      expect(projectsProperty?.value.split(', ')).toEqual(['app', 'parent']);
    }
  });

  it('walks a three-level chain, and the nearest parent that manages a coordinate wins', async () => {
    const root = tree({
      'pom.xml': pom({
        g: 'com.acme',
        a: 'root',
        v: '1.0.0',
        managed: [
          { g: 'org.example', a: 'only-in-root', v: '1.1.0' },
          { g: 'org.example', a: 'in-both', v: '1.0.0' },
        ],
      }),
      // The middle POM inherits its groupId and version from the root.
      'platform/pom.xml': pom({
        parent: { g: 'com.acme', a: 'root', v: '1.0.0' },
        a: 'platform',
        managed: [{ g: 'org.example', a: 'in-both', v: '2.0.0' }],
      }),
      'platform/service/pom.xml': pom({
        parent: { g: 'com.acme', a: 'platform', v: '1.0.0' },
        a: 'service',
        dependencies: [
          { g: 'org.example', a: 'only-in-root' },
          { g: 'org.example', a: 'in-both' },
        ],
      }),
    });

    const projects = await scanJavaProjects(root, offlineMavenCache());
    expect(rows(projects, 'service')).toEqual([
      ['org.example:in-both', '2.0.0', 'dependencies'],
      ['org.example:only-in-root', '1.1.0', 'dependencies'],
    ]);
  });

  it("keeps a version the child writes, and the child's own <dependencyManagement> pin", async () => {
    const root = tree({
      'pom.xml': parentPom({
        managed: [
          { g: 'org.example', a: 'written', v: '1.0.0' },
          { g: 'org.example', a: 'pinned-here', v: '1.0.0' },
          { g: 'org.example', a: 'parent-only', v: '1.0.0' },
        ],
      }),
      'app/pom.xml': pom({
        parent: PARENT,
        a: 'app',
        managed: [{ g: 'org.example', a: 'pinned-here', v: '3.0.0', scope: 'test' }],
        dependencies: [
          { g: 'org.example', a: 'written', v: '9.9.9' },
          { g: 'org.example', a: 'pinned-here' },
          { g: 'org.example', a: 'parent-only' },
        ],
      }),
    });

    const projects = await scanJavaProjects(root, offlineMavenCache());
    expect(rows(projects, 'app')).toEqual([
      ['org.example:parent-only', '1.0.0', 'dependencies'],
      // Same as before this change: the child's pin is the row, with its scope.
      ['org.example:pinned-here', '3.0.0', 'devDependencies'],
      ['org.example:written', '9.9.9', 'dependencies'],
    ]);
  });

  it("resolves a managed ${property} with the child's properties and the child's ${project.version}", async () => {
    const root = tree({
      'pom.xml': pom({
        g: 'com.acme',
        a: 'root',
        v: '1.0.0',
        properties: { 'gson.version': '2.10.1', 'lang.version': '3.14.0' },
        managed: [{ g: 'com.google.code.gson', a: 'gson', v: '${gson.version}' }],
      }),
      'platform/pom.xml': pom({
        parent: { g: 'com.acme', a: 'root', v: '1.0.0' },
        a: 'platform',
        managed: [
          { g: 'org.apache.commons', a: 'commons-lang3', v: '${lang.version}' },
          { g: '${project.groupId}', a: 'core', v: '${project.version}' },
        ],
      }),
      'platform/service/pom.xml': pom({
        parent: { g: 'com.acme', a: 'platform', v: '1.0.0' },
        a: 'service',
        v: '4.2.0',
        properties: { 'gson.version': '2.11.0' },
        dependencies: [
          { g: 'com.google.code.gson', a: 'gson' },
          { g: 'org.apache.commons', a: 'commons-lang3' },
          { g: 'com.acme', a: 'core' },
        ],
      }),
    });

    const projects = await scanJavaProjects(root, offlineMavenCache());
    expect(rows(projects, 'service')).toEqual([
      ['com.acme:core', '4.2.0', 'dependencies'],
      ['com.google.code.gson:gson', '2.11.0', 'dependencies'],
      ['org.apache.commons:commons-lang3', '3.14.0', 'dependencies'],
    ]);
  });

  it('leaves every coordinate the child gives a version anywhere as it was, including in <profiles>', async () => {
    const root = tree({
      'pom.xml': parentPom({
        managed: [
          { g: 'org.example', a: 'profile-pinned', v: '2.0.0' },
          { g: 'org.example', a: 'top-level-and-profile-pin', v: '2.0.0' },
          { g: 'org.example', a: 'profile-versioned', v: '2.0.0' },
        ],
      }),
      'app/pom.xml': pom({
        parent: PARENT,
        a: 'app',
        dependencies: [
          { g: 'org.example', a: 'top-level-and-profile-pin' },
          { g: 'org.example', a: 'profile-versioned' },
        ],
        profileDependencies: [
          { g: 'org.example', a: 'profile-pinned' },
          { g: 'org.example', a: 'profile-versioned', v: '9.9.9' },
        ],
        profileManaged: [
          { g: 'org.example', a: 'profile-pinned', v: '9.9.9' },
          { g: 'org.example', a: 'top-level-and-profile-pin', v: '9.9.9' },
        ],
      }),
    });

    const projects = await scanJavaProjects(root, offlineMavenCache());
    // The rows main reports for this file without reading the parent.
    expect(rows(projects, 'app')).toEqual([
      ['org.example:profile-pinned', '9.9.9', 'optionalDependencies'],
      ['org.example:profile-versioned', '9.9.9', 'optionalDependencies'],
      ['org.example:top-level-and-profile-pin', '9.9.9', 'optionalDependencies'],
    ]);
  });

  it('applies the managed scope when the child sets none, and keeps the scope the child sets', async () => {
    const root = tree({
      'pom.xml': parentPom({
        managed: [
          { g: 'junit', a: 'junit', v: '4.13.2', scope: 'test' },
          { g: 'org.mockito', a: 'mockito-core', v: '5.11.0', scope: 'test' },
          { g: 'com.google.guava', a: 'guava', v: '33.0.0-jre' },
        ],
      }),
      'app/pom.xml': pom({
        parent: PARENT,
        a: 'app',
        dependencies: [
          { g: 'junit', a: 'junit' },
          { g: 'org.mockito', a: 'mockito-core', scope: 'compile' },
          { g: 'com.google.guava', a: 'guava' },
        ],
      }),
    });

    const projects = await scanJavaProjects(root, offlineMavenCache());
    expect(rows(projects, 'app')).toEqual([
      ['com.google.guava:guava', '33.0.0-jre', 'dependencies'],
      ['junit:junit', '4.13.2', 'devDependencies'],
      ['org.mockito:mockito-core', '5.11.0', 'dependencies'],
    ]);
  });

  it("takes a scope from a versionless entry in the child's own <dependencyManagement>", async () => {
    const root = tree({
      'pom.xml': parentPom({ managed: [{ g: 'junit', a: 'junit', v: '4.13.2' }] }),
      'app/pom.xml': pom({
        parent: PARENT,
        a: 'app',
        managed: [{ g: 'junit', a: 'junit', scope: 'test' }],
        dependencies: [{ g: 'junit', a: 'junit' }],
      }),
    });

    const projects = await scanJavaProjects(root, offlineMavenCache());
    expect(rows(projects, 'app')).toEqual([['junit:junit', '4.13.2', 'devDependencies']]);
  });

  it('does not take <optional> from a parent pin, and does not copy the parent <dependencies>', async () => {
    const root = tree({
      'pom.xml': parentPom({
        managed: [{ g: 'org.example', a: 'lib', v: '1.2.3', optional: true }],
        dependencies: [{ g: 'org.slf4j', a: 'slf4j-api', v: '2.0.13' }],
      }),
      'app/pom.xml': pom({ parent: PARENT, a: 'app', dependencies: [{ g: 'org.example', a: 'lib' }] }),
    });

    const projects = await scanJavaProjects(root, offlineMavenCache());
    expect(rows(projects, 'app')).toEqual([['org.example:lib', '1.2.3', 'dependencies']]);
  });

  it('follows <relativePath> to a file and to a directory', async () => {
    const root = tree({
      'parent/pom.xml': parentPom({ managed: [{ g: 'org.example', a: 'lib', v: '1.2.3' }] }),
      'by-file/pom.xml': pom({
        parent: { ...PARENT, relativePath: '../parent/pom.xml' },
        a: 'by-file',
        dependencies: [{ g: 'org.example', a: 'lib' }],
      }),
      'by-directory/pom.xml': pom({
        parent: { ...PARENT, relativePath: '../parent' },
        a: 'by-directory',
        dependencies: [{ g: 'org.example', a: 'lib' }],
      }),
      // Maven reads a backslash as a separator on every platform.
      'by-backslash/pom.xml': pom({
        parent: { ...PARENT, relativePath: '..\\parent\\pom.xml' },
        a: 'by-backslash',
        dependencies: [{ g: 'org.example', a: 'lib' }],
      }),
    });

    const projects = await scanJavaProjects(root, offlineMavenCache());
    expect(rows(projects, 'by-file')).toEqual([['org.example:lib', '1.2.3', 'dependencies']]);
    expect(rows(projects, 'by-directory')).toEqual([['org.example:lib', '1.2.3', 'dependencies']]);
    expect(rows(projects, 'by-backslash')).toEqual([['org.example:lib', '1.2.3', 'dependencies']]);
  });

  it('follows a symlink that stays inside the scanned directory', async () => {
    const root = tree({
      'real-parent/pom.xml': parentPom({ managed: [{ g: 'org.example', a: 'lib', v: '1.2.3' }] }),
      'app/pom.xml': pom({
        parent: { ...PARENT, relativePath: '../linked-parent/pom.xml' },
        a: 'app',
        dependencies: [{ g: 'org.example', a: 'lib' }],
      }),
    });
    fs.symlinkSync(path.join(root, 'real-parent'), path.join(root, 'linked-parent'), 'dir');

    const projects = await scanJavaProjects(root, offlineMavenCache());
    expect(rows(projects, 'app')).toEqual([['org.example:lib', '1.2.3', 'dependencies']]);
  });

  it('matches a ${revision} parent version written the same way in both files', async () => {
    const root = tree({
      'pom.xml': parentPom({
        v: '${revision}',
        properties: { revision: '1.0.0' },
        managed: [{ g: 'org.example', a: 'lib', v: '1.2.3' }],
      }),
      'app/pom.xml': pom({
        parent: { ...PARENT, v: '${revision}' },
        a: 'app',
        dependencies: [{ g: 'org.example', a: 'lib' }],
      }),
    });

    const projects = await scanJavaProjects(root, offlineMavenCache());
    expect(rows(projects, 'app')).toEqual([['org.example:lib', '1.2.3', 'dependencies']]);
  });

  it('fills a versionless dependency inside the child <profiles> as a profile-only row', async () => {
    const root = tree({
      'pom.xml': parentPom({
        managed: [
          { g: 'com.h2database', a: 'h2', v: '2.2.224' },
          { g: 'org.assertj', a: 'assertj-core', v: '3.25.3', scope: 'test' },
        ],
      }),
      'app/pom.xml': pom({
        parent: PARENT,
        a: 'app',
        profileDependencies: [
          { g: 'com.h2database', a: 'h2' },
          { g: 'org.assertj', a: 'assertj-core' },
        ],
      }),
    });

    const projects = await scanJavaProjects(root, offlineMavenCache());
    expect(rows(projects, 'app')).toEqual([
      ['com.h2database:h2', '2.2.224', 'optionalDependencies'],
      ['org.assertj:assertj-core', '3.25.3', 'devDependencies'],
    ]);
  });

  describe('leaves the dependency out, without failing the scan', () => {
    const lib = { g: 'org.example', a: 'lib' };
    const managedLib = [{ ...lib, v: '1.2.3' }];

    it('when the parent file is missing', async () => {
      const root = tree({
        'app/pom.xml': pom({ parent: PARENT, a: 'app', dependencies: [lib, { g: 'org.example', a: 'pinned', v: '1.0.0' }] }),
      });
      const projects = await scanJavaProjects(root, offlineMavenCache());
      expect(rows(projects, 'app')).toEqual([['org.example:pinned', '1.0.0', 'dependencies']]);
    });

    it('when the parent is outside the scanned directory', async () => {
      const root = tree({
        'pom.xml': parentPom({ managed: managedLib }),
        'app/pom.xml': pom({ parent: PARENT, a: 'app', dependencies: [lib] }),
      });
      const projects = await scanJavaProjects(path.join(root, 'app'), offlineMavenCache());
      expect(rows(projects, 'app')).toEqual([]);
    });

    it('when a symlink inside the scanned directory leads to a parent outside it', async () => {
      const outside = tree({ 'pom.xml': parentPom({ managed: managedLib }) });
      const root = tree({
        'app/pom.xml': pom({
          parent: { ...PARENT, relativePath: '../link/pom.xml' },
          a: 'app',
          dependencies: [lib],
        }),
      });
      fs.symlinkSync(outside, path.join(root, 'link'), 'dir');
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const projects = await scanJavaProjects(root, offlineMavenCache());
      expect(rows(projects, 'app')).toEqual([]);
    });

    it('when <relativePath/> is empty', async () => {
      const root = tree({
        'pom.xml': parentPom({ managed: managedLib }),
        'app/pom.xml': pom({ parent: { ...PARENT, relativePath: '' }, a: 'app', dependencies: [lib] }),
      });
      const projects = await scanJavaProjects(root, offlineMavenCache());
      expect(rows(projects, 'app')).toEqual([]);
    });

    it('when the file at <relativePath> is a different POM', async () => {
      const root = tree({
        'pom.xml': parentPom({ managed: managedLib }),
        'other-artifact/pom.xml': pom({
          parent: { g: 'com.acme', a: 'something-else', v: '1.0.0' },
          a: 'other-artifact',
          dependencies: [lib],
        }),
        'other-version/pom.xml': pom({
          parent: { g: 'com.acme', a: 'parent', v: '0.9.0' },
          a: 'other-version',
          dependencies: [lib],
        }),
      });
      const projects = await scanJavaProjects(root, offlineMavenCache());
      expect(rows(projects, 'other-artifact')).toEqual([]);
      expect(rows(projects, 'other-version')).toEqual([]);
    });

    it('when the parent file is not XML', async () => {
      const root = tree({
        'pom.xml': '<<< not a pom',
        'app/pom.xml': pom({ parent: PARENT, a: 'app', dependencies: [lib] }),
      });
      // The broken file is also a project of its own, and its scan error is reported as before.
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const projects = await scanJavaProjects(root, offlineMavenCache());
      expect(rows(projects, 'app')).toEqual([]);
      expect(errors.mock.calls.flat().join('\n')).not.toContain(path.join(root, 'app'));
    });

    it('when only an imported BOM or a parent <profiles> block manages the version', async () => {
      const root = tree({
        'pom.xml': parentPom({
          managed: [{ g: 'org.springframework.boot', a: 'spring-boot-dependencies', v: '3.3.0', scope: 'import' }],
          profileManaged: managedLib,
        }),
        'app/pom.xml': pom({
          parent: PARENT,
          a: 'app',
          dependencies: [
            { g: 'org.springframework.boot', a: 'spring-boot-starter' },
            { g: 'org.springframework.boot', a: 'spring-boot-dependencies' },
            lib,
          ],
        }),
      });
      const projects = await scanJavaProjects(root, offlineMavenCache());
      expect(rows(projects, 'app')).toEqual([]);
    });

    it('when the managed version does not resolve', async () => {
      const root = tree({
        'pom.xml': parentPom({ managed: [{ ...lib, v: '${missing.version}' }] }),
        'app/pom.xml': pom({ parent: PARENT, a: 'app', dependencies: [lib] }),
      });
      const projects = await scanJavaProjects(root, offlineMavenCache());
      expect(rows(projects, 'app')).toEqual([]);
    });
  });

  it('stops at a parent chain that loops back on itself', async () => {
    const root = tree({
      'a/pom.xml': pom({
        parent: { g: 'com.acme', a: 'b', v: '1.0.0', relativePath: '../b/pom.xml' },
        a: 'a',
        managed: [{ g: 'org.example', a: 'from-a', v: '1.0.0' }],
      }),
      'b/pom.xml': pom({
        parent: { g: 'com.acme', a: 'a', v: '1.0.0', relativePath: '../a/pom.xml' },
        a: 'b',
        managed: [{ g: 'org.example', a: 'from-b', v: '2.0.0' }],
      }),
      'app/pom.xml': pom({
        parent: { g: 'com.acme', a: 'a', v: '1.0.0', relativePath: '../a/pom.xml' },
        a: 'app',
        dependencies: [
          { g: 'org.example', a: 'from-a' },
          { g: 'org.example', a: 'from-b' },
        ],
      }),
    });

    const projects = await scanJavaProjects(root, offlineMavenCache());
    expect(rows(projects, 'app')).toEqual([
      ['org.example:from-a', '1.0.0', 'dependencies'],
      ['org.example:from-b', '2.0.0', 'dependencies'],
    ]);
  });
});
