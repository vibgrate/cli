import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  extractTerraformJsonRequirements,
  isTerraformManifest,
  scanTerraform,
  scanTerraformProjects,
} from '../src/core-open/scanners/terraform-scanner.js';
import { FileCache } from '../src/core-open/utils/fs.js';
import type { PackageVersionManifest } from '../src/core-open/package-version-manifest.js';

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function writeTree(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vibgrate-tf-json-'));
  dirs.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, body);
  }
  return dir;
}

const manifest: PackageVersionManifest = {
  terraform: {
    'hashicorp/aws': { latest: '5.40.0' },
    'terraform-aws-modules/vpc/aws': { latest: '5.8.1' },
  },
};

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function rows(scan: Awaited<ReturnType<typeof scanTerraform>>) {
  return (scan?.dependencies ?? []).map((row) => ({
    package: row.package,
    currentSpec: row.currentSpec,
  }));
}

/** A file index that returns the matched files in a fixed order, whatever the walk found. */
class OrderedCache extends FileCache {
  constructor(private readonly jsonFirst: boolean) {
    super();
  }

  override async findFiles(rootDir: string, predicate: (name: string) => boolean): Promise<string[]> {
    const files = await super.findFiles(rootDir, predicate);
    const json = files.filter((file) => file.endsWith('.json')).sort();
    const hcl = files.filter((file) => !file.endsWith('.json')).sort();
    return this.jsonFirst ? [...json, ...hcl] : [...hcl, ...json];
  }
}

function byPackage<T extends { package: string }>(list: T[]): T[] {
  return [...list].sort((a, b) => a.package.localeCompare(b.package));
}

/** A provider requirement and a registry module, as `versions.tf.json` would hold them. */
function versionsJson(required = '>= 1.5.0', aws = '~> 5.0', vpc = '5.1.2'): string {
  return json({
    terraform: {
      required_version: required,
      required_providers: {
        aws: { source: 'hashicorp/aws', version: aws },
      },
    },
    module: {
      vpc: { source: 'terraform-aws-modules/vpc/aws', version: vpc },
    },
  });
}

function providerHcl(localName: string, source: string, version: string, required = '>= 1.5.0'): string {
  return `terraform {
  required_version = "${required}"
  required_providers {
    ${localName} = {
      source  = "${source}"
      version = "${version}"
    }
  }
}
`;
}

describe('Terraform JSON manifests', () => {
  it('treats .tf.json and .tofu.json as Terraform manifests', () => {
    expect(isTerraformManifest('versions.tf.json')).toBe(true);
    expect(isTerraformManifest('versions.tofu.json')).toBe(true);
    expect(isTerraformManifest('readme.md')).toBe(false);
    expect(isTerraformManifest('package.json')).toBe(false);
    expect(isTerraformManifest('terraform.json')).toBe(false);
    expect(isTerraformManifest('main.tf.json.bak')).toBe(false);
  });
});

describe('extractTerraformJsonRequirements', () => {
  it('reads required_version, required_providers, and registry modules', () => {
    expect(extractTerraformJsonRequirements(versionsJson())).toEqual({
      terraformVersion: '>= 1.5.0',
      providers: [{ source: 'hashicorp/aws', version: '~> 5.0' }],
      modules: [{ source: 'terraform-aws-modules/vpc/aws', version: '5.1.2' }],
    });
  });

  it('reads the legacy version-only shorthand as a hashicorp provider', () => {
    const result = extractTerraformJsonRequirements(json({
      terraform: {
        required_providers: {
          aws: '~> 2.0',
          google: { source: 'hashicorp/google', version: '~> 4.0' },
        },
      },
    }));
    expect(result.providers).toEqual([
      { source: 'hashicorp/aws', version: '~> 2.0' },
      { source: 'hashicorp/google', version: '~> 4.0' },
    ]);
  });

  it('reads a standalone provider version pin unless required_providers already names it', () => {
    const result = extractTerraformJsonRequirements(json({
      terraform: {
        required_providers: { aws: { source: 'hashicorp/aws', version: '~> 5.0' } },
      },
      provider: {
        aws: { region: 'us-east-1', version: '~> 3.0' },
        google: [{ project: 'one', version: '~> 3.5' }, { alias: 'two', project: 'two' }],
        azurerm: { features: {} },
      },
    }));
    expect(result.providers).toEqual([
      { source: 'hashicorp/aws', version: '~> 5.0' },
      { source: 'hashicorp/google', version: '~> 3.5' },
    ]);
  });

  it('keeps only registry module sources', () => {
    const result = extractTerraformJsonRequirements(json({
      module: {
        local: { source: './modules/network' },
        git: { source: 'git::https://example.com/vpc.git?ref=v1.2.0' },
        github: { source: 'github.com/hashicorp/example' },
        s3: { source: 's3::https://s3-eu-west-1.amazonaws.com/bucket/vpc.zip' },
        registry: { source: 'terraform-aws-modules/vpc/aws', version: '5.1.2' },
        hosted: { source: 'app.terraform.io/example-corp/k8s-cluster/azurerm', version: '1.0.0' },
      },
    }));
    expect(result.modules).toEqual([
      { source: 'terraform-aws-modules/vpc/aws', version: '5.1.2' },
      { source: 'app.terraform.io/example-corp/k8s-cluster/azurerm', version: '1.0.0' },
    ]);
  });

  it('reads blocks written as arrays of objects', () => {
    const result = extractTerraformJsonRequirements(json({
      terraform: [
        { required_version: '>= 1.6.0' },
        { required_providers: [{ aws: { source: 'hashicorp/aws', version: '~> 5.0' } }] },
      ],
      module: [
        { vpc: [{ source: 'terraform-aws-modules/vpc/aws', version: '5.1.2' }] },
      ],
    }));
    expect(result).toEqual({
      terraformVersion: '>= 1.6.0',
      providers: [{ source: 'hashicorp/aws', version: '~> 5.0' }],
      modules: [{ source: 'terraform-aws-modules/vpc/aws', version: '5.1.2' }],
    });
  });

  it('ignores "//" comment properties', () => {
    const result = extractTerraformJsonRequirements(json({
      '//': 'generated by a tool',
      terraform: {
        '//': 'pins',
        required_providers: {
          '//': '~> 9.9',
          aws: { source: 'hashicorp/aws', version: '~> 5.0' },
        },
      },
      provider: { '//': { version: '~> 9.9' } },
      module: { '//': { source: 'terraform-aws-modules/vpc/aws', version: '9.9.9' } },
    }));
    expect(result).toEqual({
      terraformVersion: undefined,
      providers: [{ source: 'hashicorp/aws', version: '~> 5.0' }],
      modules: [],
    });
  });

  it('reads only string values', () => {
    const result = extractTerraformJsonRequirements(json({
      terraform: {
        required_version: 1.5,
        required_providers: {
          aws: { source: 'hashicorp/aws', version: 5 },
          google: { version: '~> 4.0' },
          azurerm: 3,
        },
      },
      module: {
        vpc: { source: 'terraform-aws-modules/vpc/aws', version: ['5.1.2'] },
        eks: { version: '19.0.0' },
      },
    }));
    expect(result).toEqual({
      terraformVersion: undefined,
      providers: [{ source: 'hashicorp/aws', version: undefined }],
      modules: [{ source: 'terraform-aws-modules/vpc/aws', version: undefined }],
    });
  });

  it('reads a file saved with a byte-order mark', () => {
    expect(extractTerraformJsonRequirements(`\uFEFF${versionsJson()}`)).toEqual({
      terraformVersion: '>= 1.5.0',
      providers: [{ source: 'hashicorp/aws', version: '~> 5.0' }],
      modules: [{ source: 'terraform-aws-modules/vpc/aws', version: '5.1.2' }],
    });
  });

  it('returns nothing for invalid JSON or a root that is not an object', () => {
    const empty = { providers: [], modules: [] };
    expect(extractTerraformJsonRequirements('{ "terraform": { ')).toEqual(empty);
    expect(extractTerraformJsonRequirements('')).toEqual(empty);
    expect(extractTerraformJsonRequirements('[]')).toEqual(empty);
    expect(extractTerraformJsonRequirements('null')).toEqual(empty);
    expect(extractTerraformJsonRequirements('"terraform"')).toEqual(empty);
  });
});

describe('scanTerraform with JSON configuration', () => {
  it('reports a project whose only configuration is versions.tf.json, with and without a file index', async () => {
    const dir = await writeTree({ 'versions.tf.json': versionsJson() });

    for (const scan of [
      await scanTerraform(dir, new FileCache(), manifest, true),
      await scanTerraform(dir, undefined, manifest, true),
    ]) {
      expect(scan).not.toBeNull();
      expect(scan!.runtime).toBe('>= 1.5.0');
      expect(scan!.dependencies.map((row) => ({
        package: row.package,
        currentSpec: row.currentSpec,
        latestStable: row.latestStable,
        drift: row.drift,
      }))).toEqual([
        { package: 'provider:hashicorp/aws', currentSpec: '~> 5.0', latestStable: '5.40.0', drift: 'minor-behind' },
        { package: 'module:terraform-aws-modules/vpc/aws', currentSpec: '5.1.2', latestStable: '5.8.1', drift: 'minor-behind' },
      ]);
    }
  });

  it('reports a project whose only configuration is versions.tofu.json', async () => {
    const dir = await writeTree({ 'versions.tofu.json': versionsJson('>= 1.8.0') });

    for (const scan of [
      await scanTerraform(dir, new FileCache(), manifest, true),
      await scanTerraform(dir, undefined, manifest, true),
    ]) {
      expect(scan!.runtime).toBe('>= 1.8.0');
      expect(rows(scan)).toEqual([
        { package: 'provider:hashicorp/aws', currentSpec: '~> 5.0' },
        { package: 'module:terraform-aws-modules/vpc/aws', currentSpec: '5.1.2' },
      ]);
    }
  });

  it('discovers a directory whose only configuration is versions.tf.json', async () => {
    const dir = await writeTree({ 'stack/versions.tf.json': versionsJson() });
    const projects = await scanTerraformProjects(dir, manifest, new FileCache(), undefined, true);

    expect(projects).toHaveLength(1);
    expect(projects[0].path).toBe('stack');
    expect(projects[0].runtime).toBe('>= 1.5.0');
    expect(rows(projects[0])).toEqual([
      { package: 'provider:hashicorp/aws', currentSpec: '~> 5.0' },
      { package: 'module:terraform-aws-modules/vpc/aws', currentSpec: '5.1.2' },
    ]);
  });

  it('reads only main.tofu.json when main.tf.json is in the same directory', async () => {
    const files = {
      'main.tf.json': versionsJson('>= 1.5.0', '~> 4.0', '4.0.2'),
      'main.tofu.json': versionsJson('>= 1.8.0', '~> 5.0', '5.1.2'),
    };
    const cachedDir = await writeTree(files);
    const uncachedDir = await writeTree(files);

    for (const scan of [
      await scanTerraform(cachedDir, new FileCache(), manifest, true),
      await scanTerraform(uncachedDir, undefined, manifest, true),
    ]) {
      expect(scan!.runtime).toBe('>= 1.8.0');
      expect(rows(scan)).toEqual([
        { package: 'provider:hashicorp/aws', currentSpec: '~> 5.0' },
        { package: 'module:terraform-aws-modules/vpc/aws', currentSpec: '5.1.2' },
      ]);
    }
  });

  it('does not let a .tofu file hide a .tf.json file, or a .tofu.json file hide a .tf file', async () => {
    const dir = await writeTree({
      'main.tf.json': json({
        terraform: { required_providers: { aws: { source: 'hashicorp/aws', version: '~> 5.0' } } },
      }),
      'main.tofu': providerHcl('google', 'hashicorp/google', '~> 6.0', '>= 1.8.0'),
      'versions.tf': providerHcl('azurerm', 'hashicorp/azurerm', '~> 3.0'),
      'versions.tofu.json': json({
        terraform: { required_providers: { random: { source: 'hashicorp/random', version: '~> 3.6' } } },
      }),
    });

    const scan = await scanTerraform(dir, new FileCache(), undefined, true);
    expect(byPackage(rows(scan))).toEqual([
      { package: 'provider:hashicorp/aws', currentSpec: '~> 5.0' },
      { package: 'provider:hashicorp/azurerm', currentSpec: '~> 3.0' },
      { package: 'provider:hashicorp/google', currentSpec: '~> 6.0' },
      { package: 'provider:hashicorp/random', currentSpec: '~> 3.6' },
    ]);
  });

  it('keeps the HCL constraint when HCL and JSON declare the same provider source, in either walk order', async () => {
    const files = {
      'a.tf.json': versionsJson('>= 1.9.0', '~> 4.0', '5.1.2'),
      'z.tf': `${providerHcl('aws', 'hashicorp/aws', '~> 5.0', '>= 1.5.0')}
module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "5.1.2"
}
`,
    };
    const dir = await writeTree(files);

    for (const cache of [new OrderedCache(true), new OrderedCache(false), new FileCache()]) {
      const scan = await scanTerraform(dir, cache, manifest, true);
      expect(scan!.runtime).toBe('>= 1.5.0');
      expect(rows(scan)).toEqual([
        { package: 'provider:hashicorp/aws', currentSpec: '~> 5.0' },
        { package: 'module:terraform-aws-modules/vpc/aws', currentSpec: '5.1.2' },
      ]);
    }
  });

  it('keeps both syntaxes on the no-cache path, with the HCL constraint first', async () => {
    const dir = await writeTree({
      'versions.tf.json': versionsJson('>= 1.9.0', '~> 4.0', '4.0.2'),
      'main.tf': providerHcl('aws', 'hashicorp/aws', '~> 5.0', '>= 1.5.0'),
    });

    const scan = await scanTerraform(dir, undefined, manifest, true);
    expect(scan!.runtime).toBe('>= 1.5.0');
    expect(rows(scan)).toEqual([
      { package: 'provider:hashicorp/aws', currentSpec: '~> 5.0' },
      { package: 'module:terraform-aws-modules/vpc/aws', currentSpec: '4.0.2' },
    ]);
  });

  it('skips a JSON file that does not parse and still reads the rest of the directory', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dir = await writeTree({
      'broken.tf.json': '{ "terraform": { "required_providers": ',
      'versions.tf.json': versionsJson(),
    });

    const scan = await scanTerraform(dir, new FileCache(), manifest, true);
    expect(scan!.runtime).toBe('>= 1.5.0');
    expect(rows(scan)).toEqual([
      { package: 'provider:hashicorp/aws', currentSpec: '~> 5.0' },
      { package: 'module:terraform-aws-modules/vpc/aws', currentSpec: '5.1.2' },
    ]);

    const projects = await scanTerraformProjects(
      await writeTree({ 'only/broken.tf.json': '{ nope' }),
      manifest,
      new FileCache(),
      undefined,
      true,
    );
    expect(projects).toHaveLength(1);
    expect(projects[0].path).toBe('only');
    expect(projects[0].dependencies).toEqual([]);
    expect(error).not.toHaveBeenCalled();
  });
});
