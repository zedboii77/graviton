#!/usr/bin/env node

/**
 * Lockstep SemVer bumper for the Graviton monorepo.
 *
 * Updates root package.json, all workspace package.json files, and package-lock.json
 * in lockstep so SERVER_VERSION and upstream update checks never drift.
 *
 * Usage:
 *   npm run version:bump -- <patch|minor|major|X.Y.Z> [--dry-run] [--commit] [--tag] [--allow-dirty]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const WORKSPACE_DIRS = ['packages/shared', 'packages/server', 'packages/web'];
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/;

function printHelp() {
  console.log(`Graviton lockstep version bumper

Usage:
  npm run version:bump -- <patch|minor|major|X.Y.Z> [options]

Options:
  --dry-run        Preview changes without modifying files or git state
  --commit         Stage updated manifests and create a "Release vX.Y.Z" commit
  --tag            Create an annotated git tag "vX.Y.Z" (implies --commit)
  --allow-dirty    Allow --commit / --tag when unrelated files have local changes
  --root <dir>     Override repository root (default: monorepo root)
  -h, --help       Show this help message
`);
}

function parseSemver(version) {
  const clean = version.trim().replace(/^v/, '');
  const match = SEMVER_RE.exec(clean);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
    raw: clean,
  };
}

function computeNextVersion(currentVersion, target) {
  const cur = parseSemver(currentVersion);
  if (!cur) {
    throw new Error(`Current root package.json version "${currentVersion}" is not valid SemVer.`);
  }
  switch (target) {
    case 'major':
      return `${cur.major + 1}.0.0`;
    case 'minor':
      return `${cur.major}.${cur.minor + 1}.0`;
    case 'patch':
      return `${cur.major}.${cur.minor}.${cur.patch + 1}`;
    default: {
      const explicit = parseSemver(target);
      if (!explicit) {
        throw new Error(
          `Invalid version or bump keyword "${target}". Use patch, minor, major, or SemVer (e.g. 0.2.0).`,
        );
      }
      return explicit.raw;
    }
  }
}

function parseArgs(argv) {
  const args = argv.slice(2);
  let target = null;
  let dryRun = false;
  let commit = false;
  let tag = false;
  let allowDirty = false;
  let rootDir = DEFAULT_ROOT;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '-h' || arg === '--help') {
      printHelp();
      process.exit(0);
    }
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--commit') {
      commit = true;
      continue;
    }
    if (arg === '--tag') {
      tag = true;
      commit = true;
      continue;
    }
    if (arg === '--allow-dirty') {
      allowDirty = true;
      continue;
    }
    if (arg === '--root') {
      const next = args[i + 1];
      if (!next) throw new Error('Missing value for --root');
      rootDir = path.resolve(next);
      i += 1;
      continue;
    }
    if (arg.startsWith('--root=')) {
      rootDir = path.resolve(arg.slice('--root='.length));
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    }
    if (target) {
      throw new Error(`Unexpected extra argument: ${arg}`);
    }
    target = arg;
  }

  if (!target) {
    printHelp();
    process.exit(1);
  }

  return { target, dryRun, commit, tag, allowDirty, rootDir };
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJson(filePath, data) {
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function git(rootDir, args) {
  return execFileSync('git', args, {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function main() {
  const opts = parseArgs(process.argv);
  const rootPkgPath = path.join(opts.rootDir, 'package.json');
  if (!fs.existsSync(rootPkgPath)) {
    throw new Error(`No package.json found at ${rootPkgPath}`);
  }

  const rootPkg = readJson(rootPkgPath);
  const currentVersion = String(rootPkg.version ?? '');
  const nextVersion = computeNextVersion(currentVersion, opts.target);

  if (nextVersion === currentVersion) {
    throw new Error(`Version is already ${currentVersion}. Nothing to bump.`);
  }

  const manifestRelPaths = [
    'package.json',
    ...WORKSPACE_DIRS.map((dir) => path.join(dir, 'package.json')).filter((rel) =>
      fs.existsSync(path.join(opts.rootDir, rel)),
    ),
  ];

  const lockRelPath = 'package-lock.json';
  const hasLockfile = fs.existsSync(path.join(opts.rootDir, lockRelPath));
  const touchedRelPaths = hasLockfile ? [...manifestRelPaths, lockRelPath] : [...manifestRelPaths];

  if (opts.commit && !opts.dryRun) {
    if (!opts.allowDirty) {
      const status = git(opts.rootDir, ['status', '--porcelain']);
      if (status.length > 0) {
        throw new Error(
          'Working tree has uncommitted changes. Commit/stash them first, or pass --allow-dirty.',
        );
      }
    }
    if (opts.tag) {
      const existingTag = git(opts.rootDir, ['tag', '-l', `v${nextVersion}`]);
      if (existingTag === `v${nextVersion}`) {
        throw new Error(`Git tag v${nextVersion} already exists.`);
      }
    }
  }

  console.log(
    `${opts.dryRun ? '[dry-run] ' : ''}Bumping Graviton version: ${currentVersion} -> ${nextVersion}`,
  );
  for (const rel of touchedRelPaths) {
    console.log(`  - ${rel}`);
  }

  if (opts.dryRun) {
    if (opts.commit) console.log(`[dry-run] Would commit: Release v${nextVersion}`);
    if (opts.tag) console.log(`[dry-run] Would create annotated tag: v${nextVersion}`);
    return;
  }

  for (const rel of manifestRelPaths) {
    const abs = path.join(opts.rootDir, rel);
    const pkg = readJson(abs);
    pkg.version = nextVersion;
    writeJson(abs, pkg);
  }

  if (hasLockfile) {
    const lockAbs = path.join(opts.rootDir, lockRelPath);
    const lock = readJson(lockAbs);
    lock.version = nextVersion;
    if (lock.packages && typeof lock.packages === 'object') {
      if (lock.packages['']) {
        lock.packages[''].version = nextVersion;
      }
      for (const dir of WORKSPACE_DIRS) {
        if (lock.packages[dir]) {
          lock.packages[dir].version = nextVersion;
        }
      }
    }
    writeJson(lockAbs, lock);
  }

  if (opts.commit) {
    git(opts.rootDir, ['add', '--', ...touchedRelPaths]);
    git(opts.rootDir, ['commit', '-m', `Release v${nextVersion}`]);
    console.log(`Committed: Release v${nextVersion}`);
    if (opts.tag) {
      git(opts.rootDir, ['tag', '-a', `v${nextVersion}`, '-m', `Release v${nextVersion}`]);
      console.log(`Tagged: v${nextVersion}`);
    }
    console.log('\nNext: push commit and tag with:\n  git push origin main --follow-tags');
  }
}

try {
  main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
