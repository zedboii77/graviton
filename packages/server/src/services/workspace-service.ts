import crypto from 'node:crypto';
import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  DirectoryBrowseEntry,
  DirectoryBrowseResult,
  FileTreeNode,
  WorkspaceProject,
} from '@graviton/shared';
import { rankFilePaths, ripgrepListFiles } from './ripgrep-service.js';

const IGNORED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.cache',
  'coverage',
]);

const MAX_FILE_TREE_NODES = 400;
const MAX_READ_BYTES = 200 * 1024;
const MAX_SEARCH_RESULTS = 40;

export class WorkspaceService {
  private readonly dataDir: string;
  private readonly defaultCwd: string;
  private readonly userHome: string;
  private readonly storePath: string;
  private workspaces: WorkspaceProject[] = [];
  private initPromise: Promise<void> | null = null;

  constructor(dataDir: string, defaultCwd: string, userHome?: string) {
    this.dataDir = path.resolve(dataDir);
    this.defaultCwd = path.resolve(defaultCwd);
    this.userHome = path.resolve(userHome || os.homedir());
    this.storePath = path.join(this.dataDir, 'workspaces.json');
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.init().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    await this.initPromise;
  }

  private async init(): Promise<void> {
    await fs.mkdir(this.dataDir, { recursive: true });
    let loaded: WorkspaceProject[] = [];

    try {
      const raw = await fs.readFile(this.storePath, 'utf8');
      if (raw.trim()) {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          loaded = parsed
            .filter(
              (item): item is WorkspaceProject =>
                Boolean(item) &&
                typeof item === 'object' &&
                typeof (item as WorkspaceProject).id === 'string' &&
                typeof (item as WorkspaceProject).path === 'string' &&
                typeof (item as WorkspaceProject).name === 'string',
            )
            .map((w) => ({
              id: w.id,
              name: w.name,
              path: w.path,
              addedAt: typeof w.addedAt === 'number' ? w.addedAt : Date.now(),
            }));
        }
      }
    } catch {
      loaded = [];
    }

    this.workspaces = loaded;

    if (this.workspaces.length === 0) {
      try {
        const stat = await fs.stat(this.defaultCwd);
        if (stat.isDirectory()) {
          await this.addInternal(this.defaultCwd);
        }
      } catch {
        // Ignore if defaultCwd does not exist
      }
    }
  }

  private async persist(): Promise<void> {
    await fs.mkdir(this.dataDir, { recursive: true });
    await fs.writeFile(this.storePath, `${JSON.stringify(this.workspaces, null, 2)}\n`, 'utf8');
  }

  private async addInternal(dirPath: string, name?: string): Promise<WorkspaceProject> {
    const resolved = path.resolve(dirPath);
    const stat = await fs.stat(resolved);
    if (!stat.isDirectory()) {
      throw new Error(`Path is not a directory: ${resolved}`);
    }

    const existing = this.workspaces.find((w) => path.resolve(w.path) === resolved);
    if (existing) {
      return existing;
    }

    const project: WorkspaceProject = {
      id: crypto.randomUUID(),
      name: name?.trim() || path.basename(resolved) || resolved,
      path: resolved,
      addedAt: Date.now(),
    };

    this.workspaces.push(project);
    await this.persist();
    return project;
  }

  async list(): Promise<WorkspaceProject[]> {
    await this.ensureInitialized();
    return this.workspaces.map((ws) => ({ ...ws }));
  }

  async get(id: string): Promise<WorkspaceProject | undefined> {
    await this.ensureInitialized();
    const found = this.workspaces.find((w) => w.id === id);
    return found ? { ...found } : undefined;
  }

  async add(dirPath: string, name?: string): Promise<WorkspaceProject> {
    await this.ensureInitialized();
    return this.addInternal(dirPath, name);
  }

  async remove(id: string): Promise<boolean> {
    await this.ensureInitialized();
    const idx = this.workspaces.findIndex((w) => w.id === id);
    if (idx === -1) return false;
    this.workspaces.splice(idx, 1);
    await this.persist();
    return true;
  }

  private expandPath(rawPath: string): string {
    const trimmed = rawPath.trim();
    if (trimmed === '~') return this.userHome;
    if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
      return path.join(this.userHome, trimmed.slice(2));
    }
    return trimmed;
  }

  async browseDirectories(rawPath?: string, showHidden = false): Promise<DirectoryBrowseResult> {
    await this.ensureInitialized();

    const fsRoot = path.parse(this.defaultCwd).root || '/';
    let targetDir: string;
    if (rawPath && rawPath.trim()) {
      targetDir = path.resolve(this.expandPath(rawPath));
    } else {
      let fallback = fsRoot;
      for (const candidate of [this.defaultCwd, this.userHome, fsRoot]) {
        try {
          const st = await fs.stat(candidate);
          if (st.isDirectory()) {
            fallback = path.resolve(candidate);
            break;
          }
        } catch {
          // try next candidate
        }
      }
      targetDir = fallback;
    }

    let targetStat;
    try {
      targetStat = await fs.stat(targetDir);
    } catch {
      throw new Error(`Directory not found: ${targetDir}`);
    }
    if (!targetStat.isDirectory()) {
      throw new Error(`Path is not a directory: ${targetDir}`);
    }

    let rawEntries: Dirent[];
    try {
      rawEntries = await fs.readdir(targetDir, { withFileTypes: true });
    } catch {
      throw new Error(`Cannot read directory: ${targetDir}`);
    }

    const registeredPaths = new Set(this.workspaces.map((w) => path.resolve(w.path)));
    const entries: DirectoryBrowseEntry[] = [];

    for (const entry of rawEntries) {
      const hidden = entry.name.startsWith('.');
      if (hidden && !showHidden) continue;

      const fullPath = path.join(targetDir, entry.name);
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink()) {
        try {
          const st = await fs.stat(fullPath);
          isDir = st.isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (!isDir) continue;

      entries.push({
        name: entry.name,
        path: fullPath,
        hidden,
        isWorkspace: registeredPaths.has(path.resolve(fullPath)),
      });
    }

    entries.sort((a, b) => {
      if (a.hidden !== b.hidden) return a.hidden ? 1 : -1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });

    const parentDir = path.dirname(targetDir);
    const parent = parentDir !== targetDir ? parentDir : null;

    const rootCandidates: Array<{ label: string; path: string }> = [
      { label: 'Workspace', path: this.defaultCwd },
      { label: 'Home', path: this.userHome },
      { label: fsRoot, path: fsRoot },
    ];
    const roots: Array<{ label: string; path: string }> = [];
    const seenRoots = new Set<string>();
    for (const rc of rootCandidates) {
      const resolved = path.resolve(rc.path);
      if (seenRoots.has(resolved)) continue;
      try {
        const st = await fs.stat(resolved);
        if (st.isDirectory()) {
          seenRoots.add(resolved);
          roots.push({ label: rc.label, path: resolved });
        }
      } catch {
        // skip unavailable root
      }
    }

    return {
      path: targetDir,
      parent,
      roots,
      entries,
      alreadyAdded: registeredPaths.has(path.resolve(targetDir)),
    };
  }

  async createDirectory(parentPath: string, name: string): Promise<{ path: string; name: string }> {
    const cleanName = name.trim();
    if (
      !cleanName ||
      cleanName === '.' ||
      cleanName === '..' ||
      cleanName.includes('/') ||
      cleanName.includes('\\') ||
      cleanName.includes('\0')
    ) {
      throw new Error('Folder name must be a single valid directory name.');
    }

    const resolvedParent = path.resolve(this.expandPath(parentPath));
    let parentStat;
    try {
      parentStat = await fs.stat(resolvedParent);
    } catch {
      throw new Error(`Parent directory not found: ${resolvedParent}`);
    }
    if (!parentStat.isDirectory()) {
      throw new Error(`Parent path is not a directory: ${resolvedParent}`);
    }

    const nextPath = path.join(resolvedParent, cleanName);
    try {
      await fs.mkdir(nextPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        throw new Error(`Folder "${cleanName}" already exists.`);
      }
      throw new Error(err instanceof Error ? err.message : `Failed to create folder "${cleanName}"`);
    }

    return { path: nextPath, name: cleanName };
  }

  async getFileTree(cwd: string, maxDepth = 4): Promise<FileTreeNode[]> {
    const resolvedRoot = path.resolve(cwd);
    const nodeBudget = { count: 0 };

    const walk = async (dir: string, depth: number): Promise<FileTreeNode[]> => {
      if (depth > maxDepth || nodeBudget.count >= MAX_FILE_TREE_NODES) {
        return [];
      }

      let entries: Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return [];
      }

      const filtered = entries.filter((entry) => {
        if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) {
          return false;
        }
        return true;
      });

      filtered.sort((a, b) => {
        const aDir = a.isDirectory() ? 0 : 1;
        const bDir = b.isDirectory() ? 0 : 1;
        if (aDir !== bDir) return aDir - bDir;
        return a.name.localeCompare(b.name);
      });

      const nodes: FileTreeNode[] = [];
      for (const entry of filtered) {
        if (nodeBudget.count >= MAX_FILE_TREE_NODES) break;

        const fullPath = path.join(dir, entry.name);
        const relPath = path.relative(resolvedRoot, fullPath).split(path.sep).join('/');

        if (entry.isDirectory()) {
          nodeBudget.count += 1;
          const children =
            depth < maxDepth && nodeBudget.count < MAX_FILE_TREE_NODES
              ? await walk(fullPath, depth + 1)
              : [];
          nodes.push({
            name: entry.name,
            path: relPath,
            type: 'directory',
            children,
          });
        } else if (entry.isFile()) {
          nodeBudget.count += 1;
          let size: number | undefined;
          try {
            const stat = await fs.stat(fullPath);
            size = stat.size;
          } catch {
            size = undefined;
          }
          nodes.push({
            name: entry.name,
            path: relPath,
            type: 'file',
            ...(size !== undefined ? { size } : {}),
          });
        }
      }

      return nodes;
    };

    return walk(resolvedRoot, 1);
  }

  async readFileContent(
    cwd: string,
    relPath: string,
  ): Promise<{ path: string; content: string; size: number; truncated: boolean }> {
    const resolvedRoot = await fs.realpath(path.resolve(cwd));
    const candidate = path.resolve(resolvedRoot, relPath);

    if (candidate !== resolvedRoot && !candidate.startsWith(resolvedRoot + path.sep)) {
      throw new Error('Access denied: path escapes workspace root.');
    }

    const realTarget = await fs.realpath(candidate);
    if (realTarget !== resolvedRoot && !realTarget.startsWith(resolvedRoot + path.sep)) {
      throw new Error('Access denied: symlink target escapes workspace root.');
    }

    const stat = await fs.stat(realTarget);
    if (!stat.isFile()) {
      throw new Error(`Not a file: ${relPath}`);
    }

    const size = stat.size;
    const truncated = size > MAX_READ_BYTES;
    const readLen = Math.min(size, MAX_READ_BYTES);
    const buffer = Buffer.alloc(readLen);

    if (readLen > 0) {
      const handle = await fs.open(realTarget, 'r');
      try {
        await handle.read(buffer, 0, readLen, 0);
      } finally {
        await handle.close();
      }
    }

    return {
      path: path.relative(resolvedRoot, realTarget).split(path.sep).join('/'),
      content: buffer.toString('utf8'),
      size,
      truncated,
    };
  }

  async writeFileContent(
    cwd: string,
    relPath: string,
    content: string,
  ): Promise<{ path: string; size: number }> {
    const trimmed = relPath.trim();
    if (!trimmed) {
      throw new Error('File path must not be empty.');
    }

    const resolvedRoot = await fs.realpath(path.resolve(cwd));
    const candidate = path.resolve(resolvedRoot, trimmed);

    if (candidate === resolvedRoot || !candidate.startsWith(resolvedRoot + path.sep)) {
      throw new Error('Access denied: path escapes workspace root.');
    }

    // Verify deepest existing ancestor does not escape via symlink
    const targetDir = path.dirname(candidate);
    let probeDir = targetDir;
    while (probeDir && probeDir !== resolvedRoot && !probeDir.startsWith(resolvedRoot + path.sep)) {
      throw new Error('Access denied: parent path escapes workspace root.');
    }
    while (true) {
      try {
        const realAncestor = await fs.realpath(probeDir);
        if (realAncestor !== resolvedRoot && !realAncestor.startsWith(resolvedRoot + path.sep)) {
          throw new Error('Access denied: symlink ancestor escapes workspace root.');
        }
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') throw err;
        const parent = path.dirname(probeDir);
        if (parent === probeDir) break;
        probeDir = parent;
      }
    }

    await fs.mkdir(targetDir, { recursive: true });
    const realParent = await fs.realpath(targetDir);
    if (realParent !== resolvedRoot && !realParent.startsWith(resolvedRoot + path.sep)) {
      throw new Error('Access denied: symlink target escapes workspace root.');
    }

    // If file already exists as a symlink, ensure it resolves inside workspace root
    try {
      const lstat = await fs.lstat(candidate);
      if (lstat.isSymbolicLink()) {
        const realTarget = await fs.realpath(candidate);
        if (realTarget !== resolvedRoot && !realTarget.startsWith(resolvedRoot + path.sep)) {
          throw new Error('Access denied: symlink file escapes workspace root.');
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw err;
    }

    await fs.writeFile(candidate, content, 'utf8');
    const stat = await fs.stat(candidate);

    return {
      path: path.relative(resolvedRoot, candidate).split(path.sep).join('/'),
      size: stat.size,
    };
  }

  async searchFiles(cwd: string, query: string): Promise<string[]> {
    const resolvedRoot = path.resolve(cwd);

    // Primary: bundled/system ripgrep (`rg --files`) — faster and respects `.gitignore`.
    const rgResults = await ripgrepListFiles(resolvedRoot, query, {
      limit: MAX_SEARCH_RESULTS,
      ignoredDirs: IGNORED_DIRS,
    });
    if (rgResults !== null) {
      return rgResults;
    }

    // Fallback: Node.js recursive walk if ripgrep is unavailable.
    const needle = query.trim().toLowerCase();
    const collected: string[] = [];

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 8 || collected.length >= MAX_SEARCH_RESULTS * 5) return;

      let entries: Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }

      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (collected.length >= MAX_SEARCH_RESULTS * 5) break;

        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) continue;
          await walk(path.join(dir, entry.name), depth + 1);
        } else if (entry.isFile()) {
          const fullPath = path.join(dir, entry.name);
          const relPath = path.relative(resolvedRoot, fullPath).split(path.sep).join('/');
          if (!needle || relPath.toLowerCase().includes(needle)) {
            collected.push(relPath);
          }
        }
      }
    };

    await walk(resolvedRoot, 0);
    return rankFilePaths(collected, query, MAX_SEARCH_RESULTS);
  }
}
