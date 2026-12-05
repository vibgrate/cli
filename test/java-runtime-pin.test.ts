/**
 * When the POM or Gradle build declares no Java version, the runtime comes from
 * jenv's .java-version, then SDKMAN's .sdkmanrc, then asdf's .tool-versions (#711).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { latestLts } from '../src/core-open/runtimes/catalog.js';
import { BUNDLED_RUNTIME_CATALOG } from '../src/core-open/runtimes/snapshot.js';
import { MavenCache } from '../src/core-open/scanners/maven-cache.js';
import {
  javaVersionFromJavaVersionFile,
  javaVersionFromSdkmanrc,
  javaVersionFromToolVersions,
  scanJavaProjects,
} from '../src/core-open/scanners/java-scanner.js';
import type { ProjectScan } from '../src/core-open/types.js';
import { FileCache } from '../src/core-open/utils/fs.js';
import { Semaphore } from '../src/core-open/utils/semaphore.js';

const POM_WITHOUT_VERSION = `<project>
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example</groupId>
  <artifactId>app</artifactId>
  <version>1.0.0</version>
</project>
`;

const GRADLE_WITHOUT_VERSION = "plugins { id 'java' }\n";

const PINNED_TO_17 = [
  ['.java-version', '17\n'],
  ['.sdkmanrc', 'java=17.0.10-tem\n'],
  ['.tool-versions', 'java temurin-17.0.10\n'],
] as const;

function offlineMavenCache(): MavenCache {
  const cache = new MavenCache(new Semaphore(1));
  vi.spyOn(cache, 'get').mockImplementation(async () => ({
    latest: null,
    stableVersions: [],
    latestStableOverall: null,
  }));
  return cache;
}

describe('Java pin file parsers (#711)', () => {
  it.each([
    ['17\n', '17'],
    ['openjdk64-17.0.10\n', '17'],
    ['# pinned with jenv\n17.0\n', '17'],
    ['\ufeff21\r\n', '21'],
    ['1.8\n', '1.8'],
    ['oracle64-1.8.0.292\n', '1.8'],
    ['system\n', undefined],
    ['\n', undefined],
  ])('.java-version %j gives %s', (content, expected) => {
    expect(javaVersionFromJavaVersionFile(content)).toBe(expected);
  });

  it.each([
    ['java=17.0.10-tem\n', '17'],
    ['# SDKMAN\nmaven=3.9.6\njava=21.0.2-amzn\n', '21'],
    ['java = 11.0.22-zulu\n', '11'],
    ['java=22.ea.36-open\n', '22'],
    ['maven=3.9.6\n', undefined],
  ])('.sdkmanrc %j gives %s', (content, expected) => {
    expect(javaVersionFromSdkmanrc(content)).toBe(expected);
  });

  it.each([
    ['java temurin-17.0.10\n', '17'],
    ['nodejs 20.11.0\njava openjdk-21.0.2\n', '21'],
    ['java system temurin-17.0.10+7\n', '17'],
    ['java corretto-17.0.10.8.1 # LTS\n', '17'],
    ['java system\n', undefined],
    ['javascript 1.0\nnodejs 20.11.0\n', undefined],
  ])('.tool-versions %j gives %s', (content, expected) => {
    expect(javaVersionFromToolVersions(content)).toBe(expected);
  });
});

describe('Java runtime from pin files (#711)', () => {
  const roots: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
    roots.length = 0;
  });

  function writeProject(files: Record<string, string>): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-java-pin-'));
    roots.push(root);
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(root, name), body);
    return root;
  }

  for (const cached of [false, true]) {
    describe(cached ? 'with FileCache' : 'without FileCache', () => {
      async function scanRoot(root: string): Promise<ProjectScan> {
        const fileCache = cached ? new FileCache() : undefined;
        const [project] = await scanJavaProjects(root, offlineMavenCache(), fileCache);
        return project!;
      }

      async function runtimeOf(files: Record<string, string>): Promise<string | undefined> {
        return (await scanRoot(writeProject(files))).runtime;
      }

      it.each(PINNED_TO_17)('a Maven build pinned only by %s reports Java 17', async (name, body) => {
        expect(await runtimeOf({ 'pom.xml': POM_WITHOUT_VERSION, [name]: body })).toBe('Java 17');
      });

      it.each(PINNED_TO_17)('a Gradle build pinned only by %s reports Java 17', async (name, body) => {
        expect(await runtimeOf({ 'build.gradle': GRADLE_WITHOUT_VERSION, [name]: body })).toBe('Java 17');
      });

      it('counts the runtime lag from the pinned major', async () => {
        const project = await scanRoot(writeProject({ 'pom.xml': POM_WITHOUT_VERSION, '.java-version': '17\n' }));
        const javaLts = latestLts(BUNDLED_RUNTIME_CATALOG, 'java')!.major;
        expect(project.runtimeLatest).toBe(String(javaLts));
        expect(project.runtimeMajorsBehind).toBe(Math.max(0, javaLts - 17));
      });

      it('prefers .java-version, then .sdkmanrc, then .tool-versions', async () => {
        const sdkman = 'java=17.0.10-tem\n';
        const asdf = 'java temurin-21.0.2\n';
        const all = { 'pom.xml': POM_WITHOUT_VERSION, '.java-version': '11\n', '.sdkmanrc': sdkman, '.tool-versions': asdf };
        expect(await runtimeOf(all)).toBe('Java 11');
        expect(await runtimeOf({ 'pom.xml': POM_WITHOUT_VERSION, '.sdkmanrc': sdkman, '.tool-versions': asdf })).toBe(
          'Java 17',
        );
      });

      it('skips a pin file that names no version', async () => {
        const files = {
          'pom.xml': POM_WITHOUT_VERSION,
          '.java-version': 'system\n',
          '.tool-versions': 'java temurin-17.0.10\n',
        };
        expect(await runtimeOf(files)).toBe('Java 17');
      });

      it('keeps the version the build file declares', async () => {
        expect(await runtimeOf({ 'build.gradle': 'kotlin { jvmToolchain(21) }\n', '.java-version': '17\n' })).toBe(
          'Java 21',
        );
        const pom = POM_WITHOUT_VERSION.replace(
          '</version>',
          '</version>\n  <properties><maven.compiler.release>21</maven.compiler.release></properties>',
        );
        expect(await runtimeOf({ 'pom.xml': pom, '.java-version': '17\n' })).toBe('Java 21');
      });

      it('reports no runtime without a build version or a pin file', async () => {
        expect(await runtimeOf({ 'pom.xml': POM_WITHOUT_VERSION })).toBeUndefined();
      });

      it('does not fail the scan on an unreadable pin file', async () => {
        const root = writeProject({ 'pom.xml': POM_WITHOUT_VERSION, '.tool-versions': 'java temurin-17.0.10\n' });
        fs.mkdirSync(path.join(root, '.java-version'));
        expect((await scanRoot(root)).runtime).toBe('Java 17');
      });
    });
  }
});
