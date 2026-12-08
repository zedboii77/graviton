import { open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { McpServerDescriptor, SkillDescriptor } from '@graviton/shared';

const MAX_SKILL_HEADER_BYTES = 8_192;
const patternRegexCache = new Map<string, RegExp | null>();

async function readFileHead(filePath: string, maxBytes = MAX_SKILL_HEADER_BYTES): Promise<string> {
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }
}

const BUILTIN_ANTIGRAVITY_SKILLS: SkillDescriptor[] = [
  {
    id: 'builtin:plan',
    name: 'plan',
    description: 'Explore codebase, clarify requirements, and draft a step-by-step implementation plan.',
    source: 'builtin',
  },
  {
    id: 'builtin:grill-me',
    name: 'grill-me',
    description: 'Interview you one question at a time to resolve design decisions and edge cases.',
    source: 'builtin',
  },
  {
    id: 'builtin:goal',
    name: 'goal',
    description: 'Run autonomously until the objective and completion criteria are verified met.',
    source: 'builtin',
  },
  {
    id: 'builtin:swarm',
    name: 'swarm',
    description: 'Launch a swarm of named workers and a verifier collaborating on a shared task board.',
    source: 'builtin',
  },
  {
    id: 'builtin:teamwork',
    name: 'teamwork',
    description: 'Coordinate a multi-agent team for long-horizon collaborative engineering tasks.',
    source: 'builtin',
  },
  {
    id: 'builtin:boost',
    name: 'boost',
    description: 'Run an on-demand multi-agent deep reasoning loop for complex problems.',
    source: 'builtin',
  },
  {
    id: 'builtin:learn',
    name: 'learn',
    description: 'Capture session corrections and conventions as reusable rules or skills.',
    source: 'builtin',
  },
];

/** Workspace customization root directories ordered from lowest to highest precedence. */
const WORKSPACE_CUSTOMIZATION_ROOTS = ['_agent', '_agents', '.agent', '.agents'] as const;

const PLUGIN_MANIFEST_CANDIDATES = [
  'plugin.json',
  path.join('.antigravity-plugin', 'plugin.json'),
  path.join('.gemini-plugin', 'plugin.json'),
] as const;

const MAX_MANIFEST_INHERIT_DEPTH = 10;

export interface ParsedSkillFrontmatter {
  name: string;
  description: string;
  disableSlashCommand: boolean;
  disableModelInvocation: boolean;
}

export interface DiscoverSkillsOptions {
  userHome?: string;
  profileDir?: string;
}

export interface DiscoverMcpOptions {
  profileDir?: string;
  profileSettingsPath?: string;
  cwd?: string;
  userHome?: string;
}

function stripYamlQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseYamlBool(value: string): boolean {
  const clean = stripYamlQuotes(value).toLowerCase();
  return clean === 'true' || clean === 'yes' || clean === '1';
}

export function parseSkillFrontmatter(
  content: string,
  fallbackName: string,
): ParsedSkillFrontmatter {
  const cleanContent = content.replace(/^\uFEFF/, '');
  const match = cleanContent.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  let name = fallbackName;
  let description = '';
  let disableSlashCommand = false;
  let disableModelInvocation = false;

  if (match) {
    const lines = match[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
      if (!kv) continue;
      const key = kv[1].toLowerCase();
      let val = kv[2].trim();

      // Handle YAML literal (`|`, `|-`, `|+`) and folded (`>`, `>-`, `>+`) block scalars
      if (/^[|>][+-]?\d*$/.test(val) && i + 1 < lines.length) {
        const blockLines: string[] = [];
        while (i + 1 < lines.length) {
          const nextLine = lines[i + 1];
          if (/^[ \t]+/.test(nextLine)) {
            i += 1;
            blockLines.push(nextLine.trim());
          } else if (nextLine.trim() === '') {
            // Keep blank line only if another indented line follows inside the block
            let lookahead = i + 2;
            while (lookahead < lines.length && lines[lookahead].trim() === '') {
              lookahead += 1;
            }
            if (lookahead < lines.length && /^[ \t]+/.test(lines[lookahead])) {
              i += 1;
            } else {
              break;
            }
          } else {
            break;
          }
        }
        val = blockLines.filter(Boolean).join(' ');
      } else {
        val = stripYamlQuotes(val);
      }

      if (key === 'name' && val) name = val;
      if (key === 'description' && val) description = val;
      if (key === 'disable-slash-command') disableSlashCommand = parseYamlBool(val);
      if (key === 'disable-model-invocation') disableModelInvocation = parseYamlBool(val);
    }
  }

  if (!description) {
    // Fallback to first non-empty, non-heading prose line after frontmatter
    const body = match ? cleanContent.slice(match[0].length) : cleanContent;
    const firstLine = body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#') && !l.startsWith('```'));
    description = firstLine || 'Custom Antigravity skill';
  }

  return { name, description, disableSlashCommand, disableModelInvocation };
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function safeRealpath(filePath: string): Promise<string> {
  try {
    return await realpath(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

async function readJsonObject(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = (await readFile(filePath, 'utf8')).replace(/^\uFEFF/, '');
    if (!raw.trim()) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Missing or invalid JSON
  }
  return undefined;
}

async function findRepoRoot(startDir: string): Promise<string> {
  const resolved = path.resolve(startDir);
  let cur = resolved;
  while (true) {
    if (await exists(path.join(cur, '.git'))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      return resolved;
    }
    cur = parent;
  }
}

function getAncestorChain(repoRoot: string, cwd: string): string[] {
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedCwd = path.resolve(cwd);
  if (resolvedRoot === resolvedCwd) return [resolvedCwd];
  const chain: string[] = [];
  let cur = resolvedCwd;
  while (true) {
    chain.push(cur);
    if (cur === resolvedRoot) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  chain.reverse();
  return chain;
}

async function resolveManifestTargetPath(
  rawPath: string,
  anchorDir: string,
  repoRoot: string,
  userHome: string,
): Promise<string> {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return userHome;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(userHome, trimmed.slice(2));
  }
  if (path.isAbsolute(trimmed)) {
    return path.resolve(trimmed);
  }
  const fromAnchor = path.resolve(anchorDir, trimmed);
  if (await exists(fromAnchor)) {
    return fromAnchor;
  }
  return path.resolve(repoRoot, trimmed);
}

interface ManifestDirSpec {
  dirPath: string;
  includeOnly?: string[];
  exclude?: string[];
}

function asStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list = raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  return list.length > 0 ? list : undefined;
}

function matchesPattern(name: string, pattern: string): boolean {
  if (name === pattern) return true;
  if (pattern.length > 200) return false;
  let re = patternRegexCache.get(pattern);
  if (re === undefined) {
    try {
      re = new RegExp(`^(?:${pattern})$`);
    } catch {
      re = null;
    }
    if (patternRegexCache.size >= 256) {
      const oldest = patternRegexCache.keys().next().value;
      if (oldest !== undefined) patternRegexCache.delete(oldest);
    }
    patternRegexCache.set(pattern, re);
  }
  return re ? re.test(name) : false;
}

function passesManifestFilters(
  entryName: string,
  includeOnly?: string[],
  exclude?: string[],
): boolean {
  if (includeOnly && includeOnly.length > 0) {
    if (!includeOnly.some((p) => matchesPattern(entryName, p))) {
      return false;
    }
  }
  if (exclude && exclude.length > 0) {
    if (exclude.some((p) => matchesPattern(entryName, p))) {
      return false;
    }
  }
  return true;
}

async function loadManifestDirs(
  manifestPath: string,
  anchorDir: string,
  repoRoot: string,
  userHome: string,
  visited: Set<string> = new Set(),
  depth = 0,
): Promise<ManifestDirSpec[]> {
  if (depth > MAX_MANIFEST_INHERIT_DEPTH) return [];
  const canonical = await safeRealpath(manifestPath);
  if (visited.has(canonical)) return [];
  visited.add(canonical);

  const json = await readJsonObject(manifestPath);
  if (!json) return [];

  const specs: ManifestDirSpec[] = [];

  if (Array.isArray(json.inherits)) {
    for (const rawItem of json.inherits) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
      const item = rawItem as Record<string, unknown>;
      if (typeof item.path !== 'string' || !item.path.trim()) continue;
      const inheritedPath = await resolveManifestTargetPath(
        item.path,
        anchorDir,
        repoRoot,
        userHome,
      );
      const inheritInclude = asStringArray(item.include_only);
      const inheritExclude = asStringArray(item.exclude);
      const nested = await loadManifestDirs(
        inheritedPath,
        path.dirname(inheritedPath),
        repoRoot,
        userHome,
        visited,
        depth + 1,
      );
      for (const spec of nested) {
        specs.push({
          dirPath: spec.dirPath,
          includeOnly: inheritInclude ?? spec.includeOnly,
          exclude: [...(spec.exclude ?? []), ...(inheritExclude ?? [])],
        });
      }
    }
  }

  if (Array.isArray(json.entries)) {
    for (const rawItem of json.entries) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
      const item = rawItem as Record<string, unknown>;
      if (typeof item.path !== 'string' || !item.path.trim()) continue;
      const targetDir = await resolveManifestTargetPath(item.path, anchorDir, repoRoot, userHome);
      specs.push({
        dirPath: targetDir,
        includeOnly: asStringArray(item.include_only),
        exclude: asStringArray(item.exclude),
      });
    }
  }

  return specs;
}

interface ParsedVersionTag {
  major: number;
  minor: number;
  patch: number;
  prerelease: string;
}

function parseVersionDirName(name: string): ParsedVersionTag | undefined {
  const match = name.match(/^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/);
  if (!match) return undefined;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: match[3] ? Number.parseInt(match[3], 10) : 0,
    prerelease: match[4] ?? '',
  };
}

function compareVersionDirNames(a: string, b: string): number {
  if (a === 'stable' && b !== 'stable') return 1;
  if (b === 'stable' && a !== 'stable') return -1;
  const va = parseVersionDirName(a);
  const vb = parseVersionDirName(b);
  if (va && vb) {
    if (va.major !== vb.major) return va.major - vb.major;
    if (va.minor !== vb.minor) return va.minor - vb.minor;
    if (va.patch !== vb.patch) return va.patch - vb.patch;
    if (!va.prerelease && vb.prerelease) return 1;
    if (va.prerelease && !vb.prerelease) return -1;
    return va.prerelease.localeCompare(vb.prerelease);
  }
  if (va && !vb) return 1;
  if (!va && vb) return -1;
  return a.localeCompare(b);
}

/**
 * Resolves either `<pkg>/SKILL.md` or versioned `<pkg>/<version>/SKILL.md` (agy 1.5.21+),
 * preferring `stable` and otherwise choosing the highest SemVer directory.
 */
async function resolveSkillMarkdownPath(entryDir: string): Promise<string | undefined> {
  const direct = path.join(entryDir, 'SKILL.md');
  if (await exists(direct)) return direct;

  let subEntries;
  try {
    subEntries = await readdir(entryDir, { withFileTypes: true });
  } catch {
    return undefined;
  }

  const versionCandidates: Array<{ name: string; filePath: string }> = [];
  for (const sub of subEntries) {
    if (!sub.isDirectory() && !sub.isSymbolicLink()) continue;
    const candidate = path.join(entryDir, sub.name, 'SKILL.md');
    if (await exists(candidate)) {
      versionCandidates.push({ name: sub.name, filePath: candidate });
    }
  }
  if (versionCandidates.length === 0) return undefined;
  versionCandidates.sort((a, b) => compareVersionDirNames(b.name, a.name));
  return versionCandidates[0]?.filePath;
}

async function scanSkillsDir(
  dirPath: string,
  source: 'builtin' | 'global' | 'workspace',
  options?: {
    includeOnly?: string[];
    exclude?: string[];
    pluginName?: string;
    skipDisabledSlashCommands?: boolean;
  },
): Promise<SkillDescriptor[]> {
  const results: SkillDescriptor[] = [];
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return results;
  }

  const candidates = entries.filter(
    (entry) =>
      (entry.isDirectory() || entry.isSymbolicLink()) &&
      passesManifestFilters(entry.name, options?.includeOnly, options?.exclude),
  );
  const discovered = await Promise.all(
    candidates.map(async (entry): Promise<SkillDescriptor | null> => {
      const skillFile = await resolveSkillMarkdownPath(path.join(dirPath, entry.name));
      if (!skillFile) return null;
      try {
        const raw = await readFileHead(skillFile);
        const parsed = parseSkillFrontmatter(raw, entry.name);
        if (options?.skipDisabledSlashCommands && parsed.disableSlashCommand) {
          return null;
        }
        return {
          id: `${source}:${options?.pluginName ? `${options.pluginName}:` : ''}${parsed.name}:${skillFile}`,
          name: parsed.name,
          description: parsed.description,
          source,
          filePath: skillFile,
          ...(parsed.disableSlashCommand ? { disableSlashCommand: true } : {}),
          ...(options?.pluginName ? { pluginName: options.pluginName } : {}),
        };
      } catch {
        // Directory does not contain a readable SKILL.md
        return null;
      }
    }),
  );
  for (const item of discovered) {
    if (item) results.push(item);
  }

  return results;
}

interface DiscoveredPlugin {
  dirName: string;
  name: string;
  dirPath: string;
  scope: 'global' | 'workspace';
}

async function readPluginEnabledOverrides(
  profileDir?: string,
): Promise<Record<string, boolean>> {
  const overrides: Record<string, boolean> = {};
  if (!profileDir) return overrides;
  const cfg = await readJsonObject(path.join(profileDir, 'config', 'config.json'));
  const pluginsMap = cfg?.plugins;
  if (!pluginsMap || typeof pluginsMap !== 'object' || Array.isArray(pluginsMap)) {
    return overrides;
  }
  for (const [dirName, raw] of Object.entries(pluginsMap as Record<string, unknown>)) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const enabled = (raw as Record<string, unknown>).enabled;
      if (typeof enabled === 'boolean') {
        overrides[dirName] = enabled;
      }
    }
  }
  return overrides;
}

async function scanPluginsContainer(
  containerDir: string,
  scope: 'global' | 'workspace',
  enabledOverrides: Record<string, boolean>,
  seenDirs: Set<string>,
  filters?: { includeOnly?: string[]; exclude?: string[] },
): Promise<DiscoveredPlugin[]> {
  const found: DiscoveredPlugin[] = [];
  let entries;
  try {
    entries = await readdir(containerDir, { withFileTypes: true });
  } catch {
    return found;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (!passesManifestFilters(entry.name, filters?.includeOnly, filters?.exclude)) continue;
    const pluginDir = path.join(containerDir, entry.name);
    let manifest: Record<string, unknown> | undefined;
    for (const rel of PLUGIN_MANIFEST_CANDIDATES) {
      const candidate = await readJsonObject(path.join(pluginDir, rel));
      if (candidate) {
        manifest = candidate;
        break;
      }
    }
    if (!manifest) continue;

    const canonical = await safeRealpath(pluginDir);
    if (seenDirs.has(canonical)) continue;
    seenDirs.add(canonical);

    const override = enabledOverrides[entry.name];
    const enabled = override !== undefined ? override : manifest.disabled !== true;
    if (!enabled) continue;

    const displayName =
      typeof manifest.name === 'string' && manifest.name.trim()
        ? manifest.name.trim()
        : entry.name;

    found.push({
      dirName: entry.name,
      name: displayName,
      dirPath: pluginDir,
      scope,
    });
  }

  return found;
}

async function discoverEnabledPlugins(options: {
  profileDir?: string;
  cwd?: string;
  userHome: string;
}): Promise<DiscoveredPlugin[]> {
  const enabledOverrides = await readPluginEnabledOverrides(options.profileDir);
  const seenDirs = new Set<string>();
  const plugins: DiscoveredPlugin[] = [];

  if (options.profileDir) {
    const profileConfigDir = path.join(options.profileDir, 'config');
    const manifestSpecs = await loadManifestDirs(
      path.join(profileConfigDir, 'plugins.json'),
      profileConfigDir,
      profileConfigDir,
      options.userHome,
    );
    for (const spec of manifestSpecs) {
      plugins.push(
        ...(await scanPluginsContainer(spec.dirPath, 'global', enabledOverrides, seenDirs, spec)),
      );
    }
    plugins.push(
      ...(await scanPluginsContainer(
        path.join(profileConfigDir, 'plugins'),
        'global',
        enabledOverrides,
        seenDirs,
      )),
    );
  }

  if (options.cwd) {
    const resolvedCwd = path.resolve(options.cwd);
    const repoRoot = await findRepoRoot(resolvedCwd);
    const chain = getAncestorChain(repoRoot, resolvedCwd);
    for (const dir of chain) {
      for (const root of WORKSPACE_CUSTOMIZATION_ROOTS) {
        const rootDir = path.join(dir, root);
        const manifestSpecs = await loadManifestDirs(
          path.join(rootDir, 'plugins.json'),
          dir,
          repoRoot,
          options.userHome,
        );
        for (const spec of manifestSpecs) {
          plugins.push(
            ...(await scanPluginsContainer(
              spec.dirPath,
              'workspace',
              enabledOverrides,
              seenDirs,
              spec,
            )),
          );
        }
        plugins.push(
          ...(await scanPluginsContainer(
            path.join(rootDir, 'plugins'),
            'workspace',
            enabledOverrides,
            seenDirs,
          )),
        );
      }
    }
  }

  return plugins;
}

export async function discoverSkills(
  cwd: string,
  optionsOrUserHome?: string | DiscoverSkillsOptions,
): Promise<SkillDescriptor[]> {
  const opts: DiscoverSkillsOptions =
    typeof optionsOrUserHome === 'string'
      ? { userHome: optionsOrUserHome }
      : (optionsOrUserHome ?? {});
  const home = opts.userHome ?? os.homedir();
  const profileDir = opts.profileDir ? path.resolve(opts.profileDir) : undefined;
  const resolvedCwd = path.resolve(cwd);
  const repoRoot = await findRepoRoot(resolvedCwd);
  const ancestorChain = getAncestorChain(repoRoot, resolvedCwd);

  const byKey = new Map<string, SkillDescriptor>();

  // 1. Built-in workflows + live agy built-in user-invocable skills
  for (const s of BUILTIN_ANTIGRAVITY_SKILLS) {
    byKey.set(`builtin:${s.name}`, s);
  }
  if (profileDir) {
    const builtinDiskSkills = await scanSkillsDir(
      path.join(profileDir, 'antigravity-acp', 'builtin', 'skills'),
      'builtin',
      { skipDisabledSlashCommands: true },
    );
    for (const s of builtinDiskSkills) {
      byKey.set(`builtin:${s.name}`, s);
    }
  }

  // 2. Global skills (~/.gemini/config/skills, <profile>/config/skills, antigravity-cli/skills, skills.json)
  const globalManifestPaths = [
    path.join(home, '.gemini', 'config', 'skills.json'),
    ...(profileDir ? [path.join(profileDir, 'config', 'skills.json')] : []),
  ];
  const seenGlobalDirs = new Set<string>();
  const ingestGlobalDir = async (
    dirPath: string,
    filters?: { includeOnly?: string[]; exclude?: string[] },
  ) => {
    const canonical = await safeRealpath(dirPath);
    const dedupKey = `${canonical}:${JSON.stringify(filters ?? {})}`;
    if (seenGlobalDirs.has(dedupKey)) return;
    seenGlobalDirs.add(dedupKey);
    const found = await scanSkillsDir(dirPath, 'global', filters);
    for (const s of found) {
      byKey.set(`global:${s.name}`, s);
    }
  };

  for (const manifestPath of globalManifestPaths) {
    const specs = await loadManifestDirs(
      manifestPath,
      path.dirname(manifestPath),
      path.dirname(manifestPath),
      home,
    );
    for (const spec of specs) {
      await ingestGlobalDir(spec.dirPath, spec);
    }
  }

  const globalSkillDirs = [
    path.join(home, '.agents', 'skills'),
    path.join(home, '.gemini', 'antigravity-cli', 'skills'),
    ...(profileDir ? [path.join(profileDir, 'antigravity-cli', 'skills')] : []),
    path.join(home, '.gemini', 'config', 'skills'),
    ...(profileDir ? [path.join(profileDir, 'config', 'skills')] : []),
  ];
  for (const dir of globalSkillDirs) {
    await ingestGlobalDir(dir);
  }

  // 3. Enabled plugins (global + workspace)
  const enabledPlugins = await discoverEnabledPlugins({
    profileDir,
    cwd: resolvedCwd,
    userHome: home,
  });
  for (const plugin of enabledPlugins) {
    if (plugin.scope !== 'global') continue;
    const found = await scanSkillsDir(path.join(plugin.dirPath, 'skills'), 'global', {
      pluginName: plugin.name,
    });
    for (const s of found) {
      byKey.set(`global:${s.name}`, s);
    }
  }

  // 4. Workspace plugins (lower precedence than explicit workspace skills)
  for (const plugin of enabledPlugins) {
    if (plugin.scope !== 'workspace') continue;
    const found = await scanSkillsDir(path.join(plugin.dirPath, 'skills'), 'workspace', {
      pluginName: plugin.name,
    });
    for (const s of found) {
      byKey.set(`workspace:${s.name}`, s);
    }
  }

  // 5. Workspace skills (walking from repo root down to cwd; closer to cwd wins)
  for (const dir of ancestorChain) {
    // Legacy Gemini CLI workspace skills (lowest workspace precedence)
    for (const s of await scanSkillsDir(path.join(dir, '.gemini', 'skills'), 'workspace')) {
      byKey.set(`workspace:${s.name}`, s);
    }

    for (const root of WORKSPACE_CUSTOMIZATION_ROOTS) {
      const rootDir = path.join(dir, root);
      const manifestSpecs = await loadManifestDirs(
        path.join(rootDir, 'skills.json'),
        dir,
        repoRoot,
        home,
      );
      for (const spec of manifestSpecs) {
        for (const s of await scanSkillsDir(spec.dirPath, 'workspace', spec)) {
          byKey.set(`workspace:${s.name}`, s);
        }
      }
      for (const s of await scanSkillsDir(path.join(rootDir, 'skills'), 'workspace')) {
        byKey.set(`workspace:${s.name}`, s);
      }
    }
  }

  return [...byKey.values()];
}

function parseMcpServerEntry(
  name: string,
  rawConfig: unknown,
  meta?: { source?: McpServerDescriptor['source']; pluginName?: string; filePath?: string },
): McpServerDescriptor | undefined {
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    return undefined;
  }
  const cfg = rawConfig as Record<string, unknown>;
  const disabled = cfg.disabled === true || cfg.enabled === false;

  const url =
    typeof cfg.url === 'string'
      ? cfg.url
      : typeof cfg.httpUrl === 'string'
        ? cfg.httpUrl
        : typeof cfg.serverUrl === 'string'
          ? cfg.serverUrl
          : typeof cfg.server_url === 'string'
            ? cfg.server_url
            : undefined;

  if (url) {
    return {
      name,
      transport: 'http',
      commandOrUrl: url,
      enabled: !disabled,
      ...(meta?.source ? { source: meta.source } : {}),
      ...(meta?.pluginName ? { pluginName: meta.pluginName } : {}),
      ...(meta?.filePath ? { filePath: meta.filePath } : {}),
    };
  }

  const command = typeof cfg.command === 'string' ? cfg.command : '';
  const args = Array.isArray(cfg.args)
    ? cfg.args.filter((a): a is string => typeof a === 'string')
    : [];
  const commandOrUrl = [command, ...args].filter(Boolean).join(' ').trim();

  if (!commandOrUrl) return undefined;

  return {
    name,
    transport: 'stdio',
    commandOrUrl,
    enabled: !disabled,
    ...(meta?.source ? { source: meta.source } : {}),
    ...(meta?.pluginName ? { pluginName: meta.pluginName } : {}),
    ...(meta?.filePath ? { filePath: meta.filePath } : {}),
  };
}

function inferProfileDirFromSettingsPath(settingsPath?: string): string | undefined {
  if (!settingsPath) return undefined;
  const resolved = path.resolve(settingsPath);
  const parent = path.dirname(resolved);
  if (path.basename(parent) === 'antigravity-acp' || path.basename(parent) === 'antigravity-cli') {
    return path.dirname(parent);
  }
  return undefined;
}

export async function discoverMcpServers(
  optionsOrSettingsPath?: string | DiscoverMcpOptions,
  legacyUserHome?: string,
): Promise<McpServerDescriptor[]> {
  const opts: DiscoverMcpOptions =
    typeof optionsOrSettingsPath === 'string'
      ? { profileSettingsPath: optionsOrSettingsPath, userHome: legacyUserHome }
      : (optionsOrSettingsPath ?? { userHome: legacyUserHome });

  const home = opts.userHome ?? os.homedir();
  const profileDir = opts.profileDir
    ? path.resolve(opts.profileDir)
    : inferProfileDirFromSettingsPath(opts.profileSettingsPath);
  const profileSettingsPath =
    opts.profileSettingsPath ??
    (profileDir ? path.join(profileDir, 'antigravity-acp', 'settings.json') : undefined);
  const profileMcpConfigPath = profileDir
    ? path.join(profileDir, 'config', 'mcp_config.json')
    : path.join(home, '.gemini', 'config', 'mcp_config.json');

  const merged = new Map<string, McpServerDescriptor>();

  const ingestFile = async (
    filePath: string | undefined,
    meta: { source: McpServerDescriptor['source']; pluginName?: string },
    allowTopLevelMap = false,
  ) => {
    if (!filePath) return;
    const obj = await readJsonObject(filePath);
    if (!obj) return;
    const rawMap =
      obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)
        ? (obj.mcpServers as Record<string, unknown>)
        : allowTopLevelMap
          ? obj
          : undefined;
    if (!rawMap) return;
    for (const [name, cfg] of Object.entries(rawMap)) {
      const parsed = parseMcpServerEntry(name, cfg, { ...meta, filePath });
      if (parsed) {
        merged.set(name, parsed);
      }
    }
  };

  // 1. Legacy profile settings.json (lowest precedence)
  await ingestFile(profileSettingsPath, { source: 'legacy' });

  // 2. Enabled profile + workspace plugins' mcp.json and mcp_config.json
  const plugins = await discoverEnabledPlugins({
    profileDir,
    cwd: opts.cwd,
    userHome: home,
  });
  for (const plugin of plugins) {
    await ingestFile(
      path.join(plugin.dirPath, 'mcp.json'),
      { source: 'plugin', pluginName: plugin.name },
      true,
    );
    await ingestFile(path.join(plugin.dirPath, 'mcp_config.json'), {
      source: 'plugin',
      pluginName: plugin.name,
    });
  }

  // 3. Authoritative profile config/mcp_config.json (what agy acp actually loads)
  await ingestFile(profileMcpConfigPath, { source: 'profile' });

  return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
}
