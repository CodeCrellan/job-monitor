import { afterEach, describe, expect, it } from 'vitest';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directories: string[] = [];
const source = join(process.cwd(), 'design/admin-ui/v1/admin-ui.op');
const exporter = join(process.cwd(), 'design/admin-ui/v1/export-derived.mjs');
const manifestPath = join(process.cwd(), 'design/admin-ui/v1/manifest.json');

const ARTBOARDS = [
  { id: 'n4', file: 'login.svg', sha256: '4cf611f3e5d3fb420a46831f83a7141c55c4391ff5018cf4630648d9ac39d95b' },
  { id: 'n18', file: 'configuration.svg', sha256: 'b3e31926d6d912d7b4d3e5743a175dca572faa8fe7520181d3692cf17cf4ec68' },
  { id: 'n50', file: 'stale-conflict.svg', sha256: '70dd3800bb44728abe68f3376395d5bb39c7008a984f60cc6d0588080564847d' },
  { id: 'n74', file: 'history-restore.svg', sha256: 'bc14c3a095f4500ad991d9fb17632d8e8713dd9042ac01df45d96b45e903b08f' },
] as const;

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'admin-ui-baseline-'));
  directories.push(root);
  const baseline = join(root, 'design/admin-ui/v1');
  mkdirSync(join(baseline, 'exports'), { recursive: true });
  copyFileSync(source, join(baseline, 'admin-ui.op'));
  writeFileSync(join(baseline, 'manifest.json'), JSON.stringify({ source: { sha256: '0c6e4b85b967f2db23ab9c6f51a4389077425918256e01d5535267bdc0c524e1' }, artboards: ARTBOARDS }));
  return root;
}

function run(root: string) {
  return spawnSync(process.execPath, [exporter, '--root', root], { encoding: 'utf8' });
}

afterEach(() => directories.splice(0).forEach((directory) => rmSync(directory, { force: true, recursive: true })));

describe('admin UI baseline exporter', () => {
  it('records scoped baseline approval while preserving unresolved final gates', () => {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

    expect(manifest.approvalStatus).toBe('scoped-baseline-taxonomy-and-visual-direction-approved');
    expect(manifest.safeFieldTaxonomy.status).toBe('approved-for-unit-1-baseline-only');
    expect(manifest.visualEnvironment.responsiveViewports).toBe('unresolved');
    expect(manifest.visualEnvironment.canonicalHeight).toBe('unresolved');
    expect(manifest.visualEnvironment.screenshotTolerance).toBe('unresolved');
    expect(manifest.accessibility.status).toBe('reference-cues-only; acceptance-pending');
  });

  it('generates the four approved SVGs with their manifest checksums', () => {
    const root = fixture();
    const result = run(root);

    expect(result.status).toBe(0);
    for (const artboard of ARTBOARDS) {
      expect(readFileSync(join(root, 'design/admin-ui/v1/exports', artboard.file), 'utf8')).toContain(`<svg`);
    }
  });

  it('refuses a checksum-mismatched export without overwriting the evidence', () => {
    const root = fixture();
    expect(run(root).status).toBe(0);
    const login = join(root, 'design/admin-ui/v1/exports/login.svg');
    writeFileSync(login, 'tampered evidence');

    const result = run(root);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Existing export checksum mismatch: login.svg');
    expect(readFileSync(login, 'utf8')).toBe('tampered evidence');
  });
});
