import { readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { McpServerDescriptor, SkillDescriptor } from '@graviton/shared';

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

function parseSkillFrontmatter(
  content: string,
  fallbackName: string,
): { name: string; description: string } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  let name = fallbackName;
  let description = '';

  if (match) {
    const lines = match[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
      if (!kv) continue;
      const key = kv[1].toLowerCase();
      let val = kv[2].trim();

      // Handle simple YAML multiline folded/literal blocks (`|` or `>`)
      if ((val === '|' || val === '>') && i + 1 < lines.length) {
        const blockLines: string[] = [];
        while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1])) {
          i += 1;
          blockLines.push(lines[i].trim());
        }
        val = blockLines.join(' ');
      } else {
        val = stripYamlQuotes(val);
      }

      if (key === 'name' && val) name = val;
      if (key === 'description' && val) description = val;
    }
  }

  if (!description) {
    // Fallback to first non-empty, non-heading prose line after frontmatter
    const body = match ? content.slice(match[0].length) : content;
    const firstLine = body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#') && !l.startsWith('```'));
    description = firstLine || 'Custom Antigravity skill';
  }

  return { name, description };
}

async function scanSkillsDir(
  dirPath: string,
  source: 'global' | 'workspace',
): Promise<SkillDescriptor[]> {
  const results: SkillDescriptor[] = [];
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return results;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const skillFile = path.join(dirPath, entry.name, 'SKILL.md');
    try {
      const raw = await readFile(skillFile, 'utf8');
      const parsed = parseSkillFrontmatter(raw, entry.name);
      results.push({
        id: `${source}:${parsed.name}:${skillFile}`,
        name: parsed.name,
        description: parsed.description,
        source,
        filePath: skillFile,
      });
    } catch {
      // Directory does not contain a readable SKILL.md
    }
  }

  return results;
}

export async function discoverSkills(cwd: string, userHome?: string): Promise<SkillDescriptor[]> {
  // Global skills are read from the real ~/.gemini; they are symlinked into Graviton's profile
  // for agy, so what is listed here is what agy loads.
  const home = userHome ?? os.homedir();
  const resolvedCwd = path.resolve(cwd);

  const [
    configGlobalSkills,
    agyGlobalSkills,
    dotAgentWsSkills,
    dotAgentsWsSkills,
    dotGeminiWsSkills,
  ] = await Promise.all([
    scanSkillsDir(path.join(home, '.gemini', 'config', 'skills'), 'global'),
    scanSkillsDir(path.join(home, '.gemini', 'antigravity-cli', 'skills'), 'global'),
    scanSkillsDir(path.join(resolvedCwd, '.agent', 'skills'), 'workspace'),
    scanSkillsDir(path.join(resolvedCwd, '.agents', 'skills'), 'workspace'),
    scanSkillsDir(path.join(resolvedCwd, '.gemini', 'skills'), 'workspace'),
  ]);

  const byKey = new Map<string, SkillDescriptor>();
  // Order: builtins first, then global (~/.gemini/config/skills & ~/.gemini/antigravity-cli/skills),
  // then project skills with first-copy-wins official order: .gemini/skills -> .agents/skills -> .agent/skills
  for (const s of BUILTIN_ANTIGRAVITY_SKILLS) {
    byKey.set(`builtin:${s.name}`, s);
  }
  for (const s of agyGlobalSkills) {
    byKey.set(`global:${s.name}`, s);
  }
  for (const s of configGlobalSkills) {
    byKey.set(`global:${s.name}`, s);
  }
  for (const s of [...dotAgentWsSkills, ...dotAgentsWsSkills, ...dotGeminiWsSkills]) {
    byKey.set(`workspace:${s.name}`, s);
  }

  return [...byKey.values()];
}

async function readJsonObject(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await readFile(filePath, 'utf8');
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

function parseMcpServerEntry(name: string, rawConfig: unknown): McpServerDescriptor | undefined {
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
          : undefined;

  if (url) {
    return {
      name,
      transport: 'http',
      commandOrUrl: url,
      enabled: !disabled,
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
  };
}

export async function discoverMcpServers(
  profileSettingsPath?: string,
  userHome?: string,
): Promise<McpServerDescriptor[]> {
  const home = userHome ?? os.homedir();
  const primaryPath = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const fallbackPath = path.join(home, '.gemini', 'settings.json');

  // agy reads the profile's settings.json; the user's global files are listed for reference only.
  const profileSettings = profileSettingsPath ? await readJsonObject(profileSettingsPath) : undefined;
  const primary = await readJsonObject(primaryPath);
  const fallback = await readJsonObject(fallbackPath);

  const merged = new Map<string, McpServerDescriptor>();

  const ingest = (settings?: Record<string, unknown>) => {
    if (!settings) return;
    const mcpServers = settings.mcpServers;
    if (!mcpServers || typeof mcpServers !== 'object' || Array.isArray(mcpServers)) return;
    for (const [name, cfg] of Object.entries(mcpServers as Record<string, unknown>)) {
      const parsed = parseMcpServerEntry(name, cfg);
      if (parsed) {
        merged.set(name, parsed);
      }
    }
  };

  // Fallback first so the profile's settings override on name collisions
  ingest(fallback);
  ingest(primary);
  ingest(profileSettings);

  return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
}
