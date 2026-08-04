import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

interface PackageManifest {
  packageManager?: string;
  pnpm?: {
    onlyBuiltDependencies?: string[];
  };
  scripts?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const projectRoot = resolve(__dirname, '../..');
const packageJsonPath = resolve(projectRoot, 'package.json');
const packageLockPath = resolve(projectRoot, 'package-lock.json');
const pnpmLockPath = resolve(projectRoot, 'pnpm-lock.yaml');
const startScriptPath = resolve(projectRoot, 'start.sh');

function readPackageManifest(): PackageManifest {
  return JSON.parse(readFileSync(packageJsonPath, 'utf8')) as PackageManifest;
}

function commandErrorOutput(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const { message, output, stderr, stdout } = error as {
      message?: string;
      output?: unknown[];
      stderr?: string | Buffer;
      stdout?: string | Buffer;
    };
    const outputValue = (value: unknown): string => {
      if (typeof value === 'string') {
        return value;
      }

      return Buffer.isBuffer(value) ? value.toString() : '';
    };

    return [message, stdout, stderr, ...(output ?? [])].map(outputValue).join('\n');
  }

  return String(error);
}

describe('package manager baseline', () => {
  it('starts the detached session with pnpm', () => {
    const startScript = readFileSync(startScriptPath, 'utf8');

    expect(startScript).toContain("tmux new-session -d -s \"$SESSION\" 'pnpm start'");
    expect(startScript).not.toMatch(/\bnpm start\b/);
  });

  it('pins pnpm and permits only the required native build', () => {
    const packageManifest = readPackageManifest();

    expect(packageManifest.packageManager).toBe('pnpm@10.22.0');
    expect(packageManifest.pnpm?.onlyBuiltDependencies).toEqual(['better-sqlite3']);
  });

  it('uses a committed pnpm lockfile without npm package operations', () => {
    const packageManifest = readPackageManifest();

    expect(existsSync(pnpmLockPath)).toBe(true);
    expect(existsSync(packageLockPath)).toBe(false);
    expect(packageManifest.scripts?.lint).toBe('eslint src/');
    expect(packageManifest.scripts?.typecheck).toBe('tsc --noEmit');
    expect(packageManifest.devDependencies?.['@eslint/js']).toBeDefined();
    expect(packageManifest.devDependencies?.eslint).toBeDefined();
    expect(packageManifest.devDependencies?.globals).toBeDefined();
    expect(packageManifest.devDependencies?.['typescript-eslint']).toBeDefined();
    expect(Object.values(packageManifest.scripts ?? {})).not.toContainEqual(
      expect.stringMatching(/\bnpm\b/)
    );
  });

  it('rejects a manifest mismatch without rewriting the committed lockfile', () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'job-monitor-pnpm-'));
    const originalLockfile = readFileSync(pnpmLockPath, 'utf8');
    const packageManifest = readPackageManifest();
    const mismatchedManifest = {
      ...packageManifest,
      devDependencies: {
        ...packageManifest.devDependencies,
        eslint: '^10.0.0',
      },
    };

    writeFileSync(
      join(fixtureRoot, 'package.json'),
      `${JSON.stringify(mismatchedManifest, null, 2)}\n`
    );
    writeFileSync(join(fixtureRoot, 'pnpm-lock.yaml'), originalLockfile);

    try {
      let installationError: unknown;

      try {
        execFileSync('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts'], {
          cwd: fixtureRoot,
          stdio: 'pipe',
        });
      } catch (error) {
        installationError = error;
      }

      expect(commandErrorOutput(installationError)).toContain('ERR_PNPM_OUTDATED_LOCKFILE');
      expect(readFileSync(join(fixtureRoot, 'pnpm-lock.yaml'), 'utf8')).toBe(originalLockfile);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
});
