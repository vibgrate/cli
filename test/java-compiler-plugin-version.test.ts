/**
 * Java version from maven-compiler-plugin <configuration> when the POM does
 * not set java.version / maven.compiler.* / java.source.version.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MavenCache } from '../src/core-open/scanners/maven-cache.js';
import { scanJavaProjects } from '../src/core-open/scanners/java-scanner.js';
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

function compilerPom(buildXml: string, propertiesXml = ''): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<project>
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example</groupId>
  <artifactId>app</artifactId>
  <version>1.0.0</version>
  ${propertiesXml}
  ${buildXml}
</project>`;
}

describe('Java version from maven-compiler-plugin configuration', () => {
  let root: string;

  afterEach(() => {
    vi.restoreAllMocks();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  async function runtimeOf(xml: string): Promise<string | undefined> {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-java-compiler-'));
    fs.writeFileSync(path.join(root, 'pom.xml'), xml);
    const projects = await scanJavaProjects(root, offlineMavenCache());
    expect(projects).toHaveLength(1);
    return projects[0]!.runtime;
  }

  it('reads <release>17</release> from a single build plugin', async () => {
    const runtime = await runtimeOf(compilerPom(`
      <build>
        <plugins>
          <plugin>
            <artifactId>maven-compiler-plugin</artifactId>
            <configuration><release>17</release></configuration>
          </plugin>
        </plugins>
      </build>`));
    expect(runtime).toBe('Java 17');
  });

  it('reads <release> when build plugins is an array', async () => {
    const runtime = await runtimeOf(compilerPom(`
      <build>
        <plugins>
          <plugin>
            <artifactId>maven-surefire-plugin</artifactId>
            <configuration><release>8</release></configuration>
          </plugin>
          <plugin>
            <groupId>org.apache.maven.plugins</groupId>
            <artifactId>maven-compiler-plugin</artifactId>
            <configuration><release>17</release></configuration>
          </plugin>
        </plugins>
      </build>`));
    expect(runtime).toBe('Java 17');
  });

  it('reads <release> from a single pluginManagement plugin', async () => {
    const runtime = await runtimeOf(compilerPom(`
      <build>
        <pluginManagement>
          <plugins>
            <plugin>
              <artifactId>maven-compiler-plugin</artifactId>
              <configuration><release>17</release></configuration>
            </plugin>
          </plugins>
        </pluginManagement>
      </build>`));
    expect(runtime).toBe('Java 17');
  });

  it('reads <release> when pluginManagement plugins is an array', async () => {
    const runtime = await runtimeOf(compilerPom(`
      <build>
        <pluginManagement>
          <plugins>
            <plugin><artifactId>maven-jar-plugin</artifactId></plugin>
            <plugin>
              <artifactId>maven-compiler-plugin</artifactId>
              <configuration><release>17</release></configuration>
            </plugin>
          </plugins>
        </pluginManagement>
      </build>`));
    expect(runtime).toBe('Java 17');
  });

  it('uses pluginManagement when the direct compiler plugin sets no version', async () => {
    const runtime = await runtimeOf(compilerPom(`
      <build>
        <plugins>
          <plugin>
            <artifactId>maven-compiler-plugin</artifactId>
            <configuration><showWarnings>true</showWarnings></configuration>
          </plugin>
        </plugins>
        <pluginManagement>
          <plugins>
            <plugin>
              <artifactId>maven-compiler-plugin</artifactId>
              <configuration><release>17</release></configuration>
            </plugin>
          </plugins>
        </pluginManagement>
      </build>`));
    expect(runtime).toBe('Java 17');
  });

  it('uses <source>11</source> when <release> is absent', async () => {
    const runtime = await runtimeOf(compilerPom(`
      <build>
        <plugins>
          <plugin>
            <artifactId>maven-compiler-plugin</artifactId>
            <configuration>
              <source>11</source>
              <target>8</target>
            </configuration>
          </plugin>
        </plugins>
      </build>`));
    expect(runtime).toBe('Java 11');
  });

  it('uses <target> when <release> and <source> are absent', async () => {
    const runtime = await runtimeOf(compilerPom(`
      <build>
        <plugins>
          <plugin>
            <artifactId>maven-compiler-plugin</artifactId>
            <configuration><target>8</target></configuration>
          </plugin>
        </plugins>
      </build>`));
    expect(runtime).toBe('Java 8');
  });

  it('lets a maven.compiler.release property win over plugin configuration', async () => {
    const runtime = await runtimeOf(compilerPom(`
      <build>
        <plugins>
          <plugin>
            <artifactId>maven-compiler-plugin</artifactId>
            <configuration><release>17</release></configuration>
          </plugin>
        </plugins>
      </build>`, `
      <properties>
        <maven.compiler.release>21</maven.compiler.release>
      </properties>`));
    expect(runtime).toBe('Java 21');
  });

  it('resolves a property reference in plugin configuration', async () => {
    const runtime = await runtimeOf(compilerPom(`
      <build>
        <plugins>
          <plugin>
            <artifactId>maven-compiler-plugin</artifactId>
            <configuration><release>\${jdk.version}</release></configuration>
          </plugin>
        </plugins>
      </build>`, `
      <properties>
        <jdk.version>17</jdk.version>
      </properties>`));
    expect(runtime).toBe('Java 17');
  });
});
