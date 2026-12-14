import * as crypto from 'node:crypto';
import * as path from 'node:path';
import { Command } from 'commander';
import chalk from 'chalk';
import { pathExists, readJsonFile } from '../utils/fs.js';
import { resolveIngestHost } from './dsn.js';
import { resolveDsn } from '../credentials.js';
import { availableRegionIds, dashHostForIngestHost } from '../regions.js';
import { prepareCompressedUpload } from '../utils/compact-artifact.js';
import { formatUploadHttpFailure, uploadScanArtifact } from '../utils/upload.js';
import { redactForDisplay } from '../../core-open/utils/redact.js';
import { loadConfig } from '../../core-open/index.js';
import { installId } from '../../engine/stats-share.js';
import type { ScanArtifact } from '../types.js';
import { buildEnvelope, pushReceipt } from '../../review/push.js';
import { RECEIPT_SCHEMA, type ReviewReceipt } from '../../review/schemas.js';

interface ParsedDsn {
  keyId: string;
  secret: string;
  host: string;
  workspaceId: string;
  scheme: 'https' | 'http';
}

export function parseDsn(dsn: string): ParsedDsn | null {
  // vibgrate+https://<key_id>:<secret>@<host>/<workspace_id>
  // vibgrate+http://... allowed for local development
  // Strip invisible/control characters (CR, LF, BOM, zero-width, etc.) that may
  // sneak in from Windows .env files, clipboard pastes, or editor artifacts
  const cleaned = dsn
    .replace(/[\x00-\x1F\x7F\uFEFF\u200B-\u200D\u2060]/g, '') // control chars, BOM, zero-width
    .trim();
  const match = cleaned.match(/^vibgrate\+(https?):?\/\/([^:]+):([^@]+)@([^/]+)\/(.+)$/);
  if (!match) return null;
  return {
    scheme: match[1] as 'https' | 'http',
    keyId: match[2]!,
    secret: match[3]!,
    host: match[4]!,
    workspaceId: match[5]!,
  };
}

export function computeHmac(body: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(body).digest('base64');
}

/**
 * The CLI claim path (Intent Continuity spec): an unauthenticated `vg push`
 * has no DSN to upload with, but it does have a stable local identity — the
 * same `~/.vibgrate/install-id` anonymous id `vg serve --share-stats` already
 * uses (see engine/stats-share.ts). Printing it as `vid` on a claim link lets
 * the signup this prompts be attributed back to this CLI run, the same way a
 * website visit is, once the visitor identifies (dash's /claim page calls
 * POST /v1/auth/intent/identify with this same vid). No DSN is minted here —
 * `vibgrate login`'s device flow still owns that.
 */
export function buildClaimUrl(vid: string, dashHost = 'dash.vibgrate.com'): string {
  const url = new URL(`https://${dashHost}/claim`);
  url.searchParams.set('vid', vid);
  url.searchParams.set('job', 'scan_drift');
  url.searchParams.set('channel', 'cli');
  return url.toString();
}

export const pushCommand = new Command('push')
  .description('Push a scan artifact — or a `vg review` receipt — to Vibgrate Cloud')
  .option('--dsn <dsn>', 'DSN token (or use VIBGRATE_DSN env)')
  .option('--region <region>', `Override data residency region (${availableRegionIds().join(', ')})`)
  .option('--file <file>', 'Scan artifact, or a vg.review.receipt.v1 file (auto-detected)', '.vibgrate/scan_result.json')
  .option('--strict', 'Fail on upload errors')
  .action(async (opts: { dsn?: string; region?: string; file: string; strict?: boolean }) => {
    const dsn = resolveDsn(opts.dsn);

    if (!dsn) {
      console.error(chalk.red('No DSN provided.'));
      console.error(chalk.dim('Run "vibgrate login", set VIBGRATE_DSN, or use the --dsn flag.'));
      console.error(
        chalk.dim(`No account yet? Claim this run: ${buildClaimUrl(installId())}`),
      );
      if (opts.strict) process.exit(1);
      return;
    }

    const parsed = parseDsn(dsn);
    if (!parsed) {
      console.error(chalk.red('Invalid DSN format.'));
      console.error(chalk.dim('Expected: vibgrate+https://<key_id>:<secret>@<host>/<workspace_id>'));
      if (opts.strict) process.exit(1);
      return;
    }

    const filePath = path.resolve(opts.file);
    if (!(await pathExists(filePath))) {
      console.error(chalk.red(`Artifact not found: ${filePath}`));
      console.error(chalk.dim('Run "vg scan" (or "vg review --out <file>") first.'));
      if (opts.strict) process.exit(1);
      return;
    }

    // `vg push` accepts a review receipt the same way it accepts a scan
    // artifact. The two are told apart by `schema_version`, not by filename or
    // a flag: a receipt is self-describing, so pointing `--file` at one is
    // enough and there is no way to push it to the wrong writer.
    const document = await readJsonFile<{ schema_version?: string }>(filePath);
    if (document?.schema_version === RECEIPT_SCHEMA) {
      const receipt = document as unknown as ReviewReceipt;
      const envelope = buildEnvelope(receipt, {
        workspaceId: parsed.workspaceId,
        pushedAt: new Date().toISOString(),
      });
      console.log(
        chalk.dim(`Uploading review receipt (${receipt.decision}) for ${receipt.git.head_sha.slice(0, 8)}...`),
      );
      const result = await pushReceipt(parsed, envelope);
      if (!result.ok) {
        console.error(chalk.red(`Upload failed (${result.status}): ${redactForDisplay(result.detail ?? '')}`));
        if (opts.strict) process.exit(1);
        return;
      }
      console.log(chalk.green('✔') + ` Review receipt pushed to ${result.host}`);
      return;
    }

    // Load artifact, compact it, and compress for upload. `databaseSchemaCaps`
    // lets `scanners.databaseSchema` in vibgrate.config.ts (read from the
    // current directory, same as `vg scan`) raise/lower the default upload
    // caps (see DOCS.md § Database Schema).
    const artifact = document as unknown as ScanArtifact;
    if (!Array.isArray(artifact.projects) || artifact.projects.length === 0) {
      console.error(chalk.yellow('No projects in this scan. Nothing was uploaded.'));
      if (opts.strict) process.exit(1);
      return;
    }
    const config = await loadConfig(process.cwd());
    const databaseSchemaCaps = config.scanners !== false ? config.scanners?.databaseSchema : undefined;
    const { body, contentEncoding } = await prepareCompressedUpload(artifact, { databaseSchemaCaps });
    const timestamp = String(Date.now());

    // Allow --region to override the host baked into the DSN
    let host = parsed.host;
    if (opts.region) {
      try {
        host = resolveIngestHost(opts.region);
      } catch (e: unknown) {
        console.error(chalk.red(e instanceof Error ? e.message : String(e)));
        if (opts.strict) process.exit(1);
        return;
      }
    }

    const originalSize = JSON.stringify(artifact).length;
    const compressedSize = body.length;
    const ratio = ((1 - compressedSize / originalSize) * 100).toFixed(0);
    console.log(`Uploading scan results to ${parsed.scheme}://${host} (${(compressedSize / 1024).toFixed(0)} KB, ${ratio}% smaller)`);

    try {
      // Auto-retries against the workspace's pinned region on a 409 REGION_MISMATCH.
      const { response, host: uploadedHost } = await uploadScanArtifact({
        scheme: parsed.scheme,
        host,
        keyId: parsed.keyId,
        secret: parsed.secret,
        body,
        contentEncoding,
        timestamp,
        // Set only by an automated caller running the scan on the workspace's
        // behalf (e.g. a Vibgrate-hosted remediation run) — never a customer flag.
        runId: process.env.VIBGRATE_SCAN_RUN_ID,
        runToken: process.env.VIBGRATE_SCAN_RUN_TOKEN,
      });
      host = uploadedHost;

      if (!response.ok) {
        const text = await response.text();
        throw new Error(formatUploadHttpFailure(response.status, text));
      }

      const result = await response.json() as { status: string; ingestId?: string };
      console.log(chalk.green('✔') + ` Scan queued for processing (${result.ingestId ?? 'ok'})`);
      
      // Display feedback prompt
      console.log();
      console.log(chalk.dim('Processing continues in the background. Results available shortly.'));
      console.log();
      
      // Show scan report link
      if (result.ingestId) {
        const dashHost = dashHostForIngestHost(host);
        const reportUrl = `https://${dashHost}/${parsed.workspaceId}/scan/${result.ingestId}`;
        console.log(chalk.dim('View report: ') + chalk.underline(reportUrl));
      }
    } catch (e: unknown) {
      const msg = redactForDisplay(e instanceof Error ? e.message : String(e));
      console.error(chalk.red(`Upload failed: ${msg}`));
      if (opts.strict) process.exit(1);
    }
  });
