import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { McpServerDescriptor, SkillDescriptor } from '@graviton/shared';
import {
  discoverMcpServers,
  discoverSkills,
  parseSkillFrontmatter,
} from '../services/extensions-service.js';
import { readProfileSettingsFile } from '../services/agy-profile.js';
import { startServer } from '../index.js';

async function createTempEnv() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'gc-ext-'));
  const userHome = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'repo');
  await mkdir(userHome, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await mkdir(workspace, { recursive: true });
  return {
    root,
    userHome,
    dataDir,
    workspace,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

describe('parseSkillFrontmatter', () => {
  it('parses YAML folded/literal chomping indicators (>- and |-) and flags', () => {
    const content = `---
name: agy-customizations
description: >-
  Comprehensive guide and reference for the Antigravity Customization System.

  Use to explain how customizations work.
disable-slash-command: true
disable-model-invocation: true
---

# Heading
`;
    const parsed = parseSkillFrontmatter(content, 'fallback');
    assert.equal(parsed.name, 'agy-customizations');
    assert.equal(
      parsed.description,
      'Comprehensive guide and reference for the Antigravity Customization System. Use to explain how customizations work.',
    );
    assert.equal(parsed.disableSlashCommand, true);
    assert.equal(parsed.disableModelInvocation, true);
  });

  it('parses literal block scalars (|-) and falls back to prose body when description is omitted', () => {
    const literal = parseSkillFrontmatter(
      `---
name: helper
description: |-
  Line one
  Line two
---
`,
      'fallback',
    );
    assert.equal(literal.description, 'Line one Line two');
    assert.equal(literal.disableSlashCommand, false);

    const bodyFallback = parseSkillFrontmatter(
      `---
name: bare-skill
---
# Title
First prose sentence here.
`,
      'fallback',
    );
    assert.equal(bodyFallback.name, 'bare-skill');
    assert.equal(bodyFallback.description, 'First prose sentence here.');
  });
});

describe('discoverSkills', () => {
  it('discovers built-in disk skills, profile/global skills, skills.json manifests, ancestor workspace roots, and enabled plugins', async () => {
    const env = await createTempEnv();
    try {
      const profileDir = path.join(env.dataDir, 'agy-profile');

      // 1. Built-in disk skills (user-invocable + agent-only skipped)
      const builtinRoot = path.join(profileDir, 'antigravity-acp', 'builtin', 'skills');
      await mkdir(path.join(builtinRoot, 'agy-customizations'), { recursive: true });
      await writeFile(
        path.join(builtinRoot, 'agy-customizations', 'SKILL.md'),
        `---\nname: agy-customizations\ndescription: >-\n  Guide to Antigravity customizations.\n---\n`,
      );
      await mkdir(path.join(builtinRoot, 'swarm_monitor'), { recursive: true });
      await writeFile(
        path.join(builtinRoot, 'swarm_monitor', 'SKILL.md'),
        `---\nname: swarm_monitor\ndescription: Internal monitor\ndisable-slash-command: true\n---\n`,
      );

      // 2. Profile-local skill (not present in ~/.gemini)
      await mkdir(path.join(profileDir, 'config', 'skills', 'profile-only'), { recursive: true });
      await writeFile(
        path.join(profileDir, 'config', 'skills', 'profile-only', 'SKILL.md'),
        `---\nname: profile-only\ndescription: Stored directly in profile\n---\n`,
      );

      // 3. Global skills.json with inherits + include_only + exclude
      const sharedSkillsDir = path.join(env.root, 'shared-skills');
      await mkdir(path.join(sharedSkillsDir, 'keep-me'), { recursive: true });
      await writeFile(
        path.join(sharedSkillsDir, 'keep-me', 'SKILL.md'),
        `---\nname: keep-me\ndescription: Shared kept skill\n---\n`,
      );
      await mkdir(path.join(sharedSkillsDir, 'experimental-drop'), { recursive: true });
      await writeFile(
        path.join(sharedSkillsDir, 'experimental-drop', 'SKILL.md'),
        `---\nname: experimental-drop\ndescription: Should be excluded\n---\n`,
      );
      const inheritedManifest = path.join(env.root, 'shared-skills.json');
      await writeFile(
        inheritedManifest,
        JSON.stringify({ entries: [{ path: sharedSkillsDir }] }),
      );
      await mkdir(path.join(env.userHome, '.gemini', 'config'), { recursive: true });
      await writeFile(
        path.join(env.userHome, '.gemini', 'config', 'skills.json'),
        JSON.stringify({
          inherits: [{ path: inheritedManifest, exclude: ['experimental-.*'] }],
        }),
      );

      // 4. Git repo root + nested subdirectory workspace discovery (.agents, _agents, skills.json)
      await mkdir(path.join(env.workspace, '.git'), { recursive: true });
      await mkdir(path.join(env.workspace, '.agents', 'skills', 'repo-root-skill'), {
        recursive: true,
      });
      await writeFile(
        path.join(env.workspace, '.agents', 'skills', 'repo-root-skill', 'SKILL.md'),
        `---\nname: repo-root-skill\ndescription: Root version\n---\n`,
      );
      const nestedCwd = path.join(env.workspace, 'packages', 'app');
      await mkdir(path.join(nestedCwd, '_agents', 'skills', 'nested-skill'), { recursive: true });
      await writeFile(
        path.join(nestedCwd, '_agents', 'skills', 'nested-skill', 'SKILL.md'),
        `---\nname: nested-skill\ndescription: Nested underscore dir\n---\n`,
      );
      await mkdir(path.join(nestedCwd, '.agents', 'skills', 'repo-root-skill'), {
        recursive: true,
      });
      await writeFile(
        path.join(nestedCwd, '.agents', 'skills', 'repo-root-skill', 'SKILL.md'),
        `---\nname: repo-root-skill\ndescription: Closer subdir override\n---\n`,
      );

      // 5. Enabled vs disabled plugins
      const enabledPlugin = path.join(env.workspace, '.agents', 'plugins', 'team-kit');
      await mkdir(path.join(enabledPlugin, 'skills', 'deploy-check'), { recursive: true });
      await writeFile(
        path.join(enabledPlugin, 'plugin.json'),
        JSON.stringify({ name: 'team-kit', disabled: true }),
      );
      await writeFile(
        path.join(enabledPlugin, 'skills', 'deploy-check', 'SKILL.md'),
        `---\nname: deploy-check\ndescription: Plugin deploy skill\n---\n`,
      );
      const disabledPlugin = path.join(env.workspace, '.agents', 'plugins', 'off-kit');
      await mkdir(path.join(disabledPlugin, 'skills', 'hidden-skill'), { recursive: true });
      await writeFile(path.join(disabledPlugin, 'plugin.json'), JSON.stringify({ name: 'off-kit' }));
      await writeFile(
        path.join(disabledPlugin, 'skills', 'hidden-skill', 'SKILL.md'),
        `---\nname: hidden-skill\ndescription: Should not load\n---\n`,
      );
      // config.json overrides plugin.json disabled flags
      await mkdir(path.join(profileDir, 'config'), { recursive: true });
      await writeFile(
        path.join(profileDir, 'config', 'config.json'),
        JSON.stringify({
          plugins: {
            'team-kit': { enabled: true },
            'off-kit': { enabled: false },
          },
        }),
      );

      const skills = await discoverSkills(nestedCwd, {
        userHome: env.userHome,
        profileDir,
      });

      const byKey = new Map(skills.map((s) => [`${s.source}:${s.name}`, s]));

      assert.equal(
        byKey.get('builtin:agy-customizations')?.description,
        'Guide to Antigravity customizations.',
      );
      assert.equal(byKey.has('builtin:swarm_monitor'), false);
      assert.equal(byKey.get('global:profile-only')?.description, 'Stored directly in profile');
      assert.equal(byKey.get('global:keep-me')?.description, 'Shared kept skill');
      assert.equal(byKey.has('global:experimental-drop'), false);
      assert.equal(byKey.get('workspace:nested-skill')?.description, 'Nested underscore dir');
      assert.equal(byKey.get('workspace:repo-root-skill')?.description, 'Closer subdir override');
      assert.equal(byKey.get('workspace:deploy-check')?.pluginName, 'team-kit');
      assert.equal(byKey.has('workspace:hidden-skill'), false);
    } finally {
      await env.cleanup();
    }
  });
});

describe('discoverMcpServers', () => {
  it('reads profile config/mcp_config.json and enabled plugin MCP servers without leaking ~/.gemini', async () => {
    const env = await createTempEnv();
    try {
      const profileDir = path.join(env.dataDir, 'agy-profile');
      const profileMcpPath = path.join(profileDir, 'config', 'mcp_config.json');
      const profileSettingsPath = path.join(profileDir, 'antigravity-acp', 'settings.json');

      // Server only in real ~/.gemini (NOT in isolated profile) must not appear
      await mkdir(path.join(env.userHome, '.gemini', 'config'), { recursive: true });
      await writeFile(
        path.join(env.userHome, '.gemini', 'config', 'mcp_config.json'),
        JSON.stringify({
          mcpServers: {
            'outside-only': { url: 'https://outside.example/mcp' },
          },
        }),
      );

      // Legacy server in profile settings.json
      await mkdir(path.dirname(profileSettingsPath), { recursive: true });
      await writeFile(
        profileSettingsPath,
        JSON.stringify({
          mcpServers: {
            legacySrv: { command: 'legacy-bin' },
            gortex: { command: 'old-gortex' },
          },
        }),
      );

      // Authoritative profile config/mcp_config.json (overrides legacy gortex)
      await mkdir(path.dirname(profileMcpPath), { recursive: true });
      await writeFile(
        profileMcpPath,
        JSON.stringify({
          mcpServers: {
            gortex: { command: '/usr/local/bin/gortex', args: ['mcp', '--tools', 'core'] },
            remoteApi: { serverUrl: 'https://api.example/mcp', disabled: true },
          },
        }),
      );

      // Enabled workspace plugin MCP server
      const pluginDir = path.join(env.workspace, '.agents', 'plugins', 'db-tools');
      await mkdir(pluginDir, { recursive: true });
      await writeFile(path.join(pluginDir, 'plugin.json'), JSON.stringify({ name: 'db-tools' }));
      await writeFile(
        path.join(pluginDir, 'mcp_config.json'),
        JSON.stringify({
          mcpServers: {
            sqlite: { command: 'sqlite-mcp', args: ['/tmp/test.db'] },
          },
        }),
      );

      const servers = await discoverMcpServers({
        profileDir,
        profileSettingsPath,
        cwd: env.workspace,
        userHome: env.userHome,
      });

      const byName = new Map(servers.map((s) => [s.name, s]));
      assert.equal(byName.has('outside-only'), false);

      assert.deepEqual(byName.get('gortex'), {
        name: 'gortex',
        transport: 'stdio',
        commandOrUrl: '/usr/local/bin/gortex mcp --tools core',
        enabled: true,
        source: 'profile',
        filePath: profileMcpPath,
      });
      assert.deepEqual(byName.get('remoteApi'), {
        name: 'remoteApi',
        transport: 'http',
        commandOrUrl: 'https://api.example/mcp',
        enabled: false,
        source: 'profile',
        filePath: profileMcpPath,
      });
      assert.equal(byName.get('sqlite')?.source, 'plugin');
      assert.equal(byName.get('sqlite')?.pluginName, 'db-tools');
      assert.equal(byName.get('legacySrv')?.source, 'legacy');
    } finally {
      await env.cleanup();
    }
  });
});

describe('MCP & Skills HTTP API integration', () => {
  it('hydrates and edits config/mcp_config.json via /api/cli-settings, mirrors to OpenAI/new profiles, and serves /api/extensions/*', async () => {
    const env = await createTempEnv();
    const profileDir = path.join(env.dataDir, 'agy-profile');
    const mcpConfigPath = path.join(profileDir, 'config', 'mcp_config.json');
    const settingsPath = path.join(profileDir, 'antigravity-acp', 'settings.json');
    const openaiMcpPath = path.join(env.dataDir, 'agy-openai-profile', 'config', 'mcp_config.json');

    await mkdir(path.dirname(mcpConfigPath), { recursive: true });
    await writeFile(
      mcpConfigPath,
      JSON.stringify({
        mcpServers: {
          gortex: { command: '/home/ubuntu/.local/bin/gortex', args: ['mcp', '--tools', 'core'] },
        },
      }),
    );

    const srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: env.workspace,
      dataDir: env.dataDir,
      userHome: env.userHome,
      agyBin: '/nonexistent/agy',
      disableTelemetryScheduler: true,
    });

    try {
      const base = `http://127.0.0.1:${srv.port}`;

      // 1. Pre-existing config/mcp_config.json appears in BOTH /api/cli-settings and /api/extensions/mcp
      const cliInitial = (await (await fetch(`${base}/api/cli-settings`)).json()) as {
        mcpServers?: Record<string, unknown>;
      };
      assert.deepEqual(cliInitial.mcpServers, {
        gortex: { command: '/home/ubuntu/.local/bin/gortex', args: ['mcp', '--tools', 'core'] },
      });

      const mcpInitial = (await (await fetch(`${base}/api/extensions/mcp`)).json()) as McpServerDescriptor[];
      assert.equal(mcpInitial.length, 1);
      assert.equal(mcpInitial[0]?.name, 'gortex');
      assert.equal(mcpInitial[0]?.source, 'profile');

      // 2. Updating non-MCP settings without mcpServers key preserves config/mcp_config.json
      await fetch(`${base}/api/cli-settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolPermission: 'strict' }),
      });
      const afterPartial = JSON.parse(await readFile(mcpConfigPath, 'utf8')) as {
        mcpServers: Record<string, unknown>;
      };
      assert.ok('gortex' in afterPartial.mcpServers);

      // 3. Updating mcpServers writes to config/mcp_config.json (NOT settings.json) and mirrors to OpenAI profile
      const putRes = await fetch(`${base}/api/cli-settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          toolPermission: 'strict',
          mcpServers: {
            gortex: {
              command: '/home/ubuntu/.local/bin/gortex',
              args: ['mcp', '--tools', 'core'],
              disabled: true,
            },
            docs: { url: 'https://docs.example/mcp' },
          },
        }),
      });
      assert.equal(putRes.status, 200);

      const writtenSettings = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<
        string,
        unknown
      >;
      assert.equal('mcpServers' in writtenSettings, false);

      const writtenMcp = JSON.parse(await readFile(mcpConfigPath, 'utf8')) as {
        mcpServers: Record<string, { disabled?: boolean; url?: string }>;
      };
      assert.equal(writtenMcp.mcpServers.gortex?.disabled, true);
      assert.equal(writtenMcp.mcpServers.docs?.url, 'https://docs.example/mcp');

      const mirroredOpenAiMcp = JSON.parse(await readFile(openaiMcpPath, 'utf8')) as {
        mcpServers: Record<string, { disabled?: boolean; url?: string }>;
      };
      assert.deepEqual(mirroredOpenAiMcp, writtenMcp);

      // 4. Creating a secondary profile copies config/mcp_config.json from the active profile
      const createRes = await fetch(`${base}/api/agy/profiles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Secondary' }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as {
        profile: { profilePath: string };
      };
      const secondaryMcp = JSON.parse(
        await readFile(path.join(created.profile.profilePath, 'config', 'mcp_config.json'), 'utf8'),
      ) as { mcpServers: Record<string, unknown> };
      assert.deepEqual(secondaryMcp, writtenMcp);

      // 5. /api/extensions/skills includes profile skills & workspace skills
      await mkdir(path.join(env.workspace, '.agents', 'skills', 'smoke-skill'), { recursive: true });
      await writeFile(
        path.join(env.workspace, '.agents', 'skills', 'smoke-skill', 'SKILL.md'),
        `---\nname: smoke-skill\ndescription: >-\n  Smoke test skill\n---\n`,
      );
      const skills = (await (
        await fetch(`${base}/api/extensions/skills?cwd=${encodeURIComponent(env.workspace)}`)
      ).json()) as SkillDescriptor[];
      assert.equal(
        skills.find((s) => s.name === 'smoke-skill' && s.source === 'workspace')?.description,
        'Smoke test skill',
      );
    } finally {
      await srv.close();
      await env.cleanup();
    }
  });

  it('handles UTF-8 BOM, ~/.agents/skills precedence, versioned skill dirs, plugin mcp.json, and server_url', async () => {
    const env = await createTempEnv();
    try {
      const profileDir = path.join(env.dataDir, 'agy-profile');

      // 1. UTF-8 BOM in settings.json & SKILL.md
      const settingsPath = path.join(profileDir, 'antigravity-acp', 'settings.json');
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, `\uFEFF${JSON.stringify({ verbosity: 'high' })}`, 'utf8');
      const parsedSettings = await readProfileSettingsFile(settingsPath);
      assert.equal(parsedSettings.verbosity, 'high');

      // 2. ~/.agents/skills (lower precedence than ~/.gemini/config/skills)
      await mkdir(path.join(env.userHome, '.agents', 'skills', 'agents-only'), { recursive: true });
      await writeFile(
        path.join(env.userHome, '.agents', 'skills', 'agents-only', 'SKILL.md'),
        `\uFEFF---\nname: agents-only\ndescription: From ~/.agents/skills with BOM\n---\n`,
      );
      await mkdir(path.join(env.userHome, '.agents', 'skills', 'override-me'), { recursive: true });
      await writeFile(
        path.join(env.userHome, '.agents', 'skills', 'override-me', 'SKILL.md'),
        `---\nname: override-me\ndescription: Lower precedence ~/.agents\n---\n`,
      );
      await mkdir(path.join(env.userHome, '.gemini', 'config', 'skills', 'override-me'), {
        recursive: true,
      });
      await writeFile(
        path.join(env.userHome, '.gemini', 'config', 'skills', 'override-me', 'SKILL.md'),
        `---\nname: override-me\ndescription: Higher precedence ~/.gemini\n---\n`,
      );

      // 3. Versioned skill directories (<pkg>/<version>/SKILL.md): stable wins, else highest SemVer
      const versionedStable = path.join(env.workspace, '.agents', 'skills', 'pkg-stable');
      await mkdir(path.join(versionedStable, '2.0.0'), { recursive: true });
      await mkdir(path.join(versionedStable, 'stable'), { recursive: true });
      await writeFile(
        path.join(versionedStable, '2.0.0', 'SKILL.md'),
        `---\nname: pkg-stable\ndescription: Numeric v2\n---\n`,
      );
      await writeFile(
        path.join(versionedStable, 'stable', 'SKILL.md'),
        `---\nname: pkg-stable\ndescription: Stable channel\n---\n`,
      );

      const versionedSemver = path.join(env.workspace, '.agents', 'skills', 'pkg-semver');
      for (const [ver, desc] of [
        ['1.2.0', 'v1.2.0'],
        ['1.10.0', 'v1.10.0'],
        ['2.0.0-beta.1', 'v2.0.0-beta.1'],
        ['2.0.0', 'v2.0.0 release'],
      ] as const) {
        await mkdir(path.join(versionedSemver, ver), { recursive: true });
        await writeFile(
          path.join(versionedSemver, ver, 'SKILL.md'),
          `---\nname: pkg-semver\ndescription: ${desc}\n---\n`,
        );
      }

      const skills = await discoverSkills(env.workspace, {
        userHome: env.userHome,
        profileDir,
      });
      const byKey = new Map(skills.map((s) => [`${s.source}:${s.name}`, s]));
      assert.equal(byKey.get('global:agents-only')?.description, 'From ~/.agents/skills with BOM');
      assert.equal(byKey.get('global:override-me')?.description, 'Higher precedence ~/.gemini');
      assert.equal(byKey.get('workspace:pkg-stable')?.description, 'Stable channel');
      assert.equal(byKey.get('workspace:pkg-semver')?.description, 'v2.0.0 release');

      // 4. Plugin mcp.json + server_url + BOM
      const pluginDir = path.join(env.workspace, '.agents', 'plugins', 'mcp-kit');
      await mkdir(pluginDir, { recursive: true });
      await writeFile(path.join(pluginDir, 'plugin.json'), JSON.stringify({ name: 'mcp-kit' }));
      await writeFile(
        path.join(pluginDir, 'mcp.json'),
        `\uFEFF${JSON.stringify({
          mcpServers: {
            'snake-http': { server_url: 'https://snake.example/mcp' },
          },
        })}`,
      );
      const servers = await discoverMcpServers({
        profileDir,
        cwd: env.workspace,
        userHome: env.userHome,
      });
      const snake = servers.find((s) => s.name === 'snake-http');
      assert.ok(snake);
      assert.equal(snake?.transport, 'http');
      assert.equal(snake?.commandOrUrl, 'https://snake.example/mcp');
      assert.equal(snake?.pluginName, 'mcp-kit');
    } finally {
      await env.cleanup();
    }
  });
});
