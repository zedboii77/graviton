import { useMemo, useState } from 'react';
import { Plug, RefreshCw, Search, Settings, Sparkles } from 'lucide-react';
import { EmptyState, PageHeader } from './PageKit';
import type { McpServerDescriptor, SkillDescriptor } from '@graviton/shared';

export interface SkillsMcpViewProps {
  skills: SkillDescriptor[];
  mcpServers: McpServerDescriptor[];
  mcpConfigPath?: string;
  onRefresh: () => void;
  onUseSkill: (skillName: string) => void;
  onOpenCliSettings: () => void;
}

function sourceBadgeClass(source: SkillDescriptor['source']): string {
  switch (source) {
    case 'builtin':
      return 'badge badge-ok';
    case 'workspace':
      return 'badge badge-warn';
    case 'global':
    default:
      return 'badge';
  }
}

export function SkillsMcpView({
  skills,
  mcpServers,
  mcpConfigPath,
  onRefresh,
  onUseSkill,
  onOpenCliSettings,
}: SkillsMcpViewProps) {
  const [activeTab, setActiveTab] = useState<'skills' | 'mcp'>('skills');
  const [skillQuery, setSkillQuery] = useState('');
  const [sourceFilter, setSourceFilter] = useState<'all' | SkillDescriptor['source']>('all');

  const filteredSkills = useMemo(() => {
    const q = skillQuery.trim().toLowerCase();
    return skills.filter((skill) => {
      if (sourceFilter !== 'all' && skill.source !== sourceFilter) {
        return false;
      }
      if (!q) return true;
      return (
        skill.name.toLowerCase().includes(q) ||
        skill.description.toLowerCase().includes(q) ||
        (skill.filePath?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [skillQuery, skills, sourceFilter]);

  return (
    <div className="workspace-page skills-page">
      <PageHeader
        title="Skills and MCP"
        description="Reusable skills and connected tool servers for the agent."
        actions={
          <button type="button" className="btn btn-ghost" onClick={onRefresh} aria-label="Refresh">
            <RefreshCw size={16} strokeWidth={1.75} />
            <span>Refresh</span>
          </button>
        }
      />

      <div className="segmented" role="tablist" aria-label="Skills and MCP sections">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'skills'}
          className={`segmented-item${activeTab === 'skills' ? ' active' : ''}`}
          onClick={() => setActiveTab('skills')}
        >
          <Sparkles size={16} strokeWidth={1.75} />
          <span>Skills</span>
          <span className="segmented-count">{skills.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'mcp'}
          className={`segmented-item${activeTab === 'mcp' ? ' active' : ''}`}
          onClick={() => setActiveTab('mcp')}
        >
          <Plug size={16} strokeWidth={1.75} />
          <span>MCP servers</span>
          <span className="segmented-count">{mcpServers.length}</span>
        </button>
      </div>

      {activeTab === 'skills' ? (
        <section className="skills-section">
          <div className="skills-toolbar">
            <div className="archive-search-wrap">
              <Search size={16} strokeWidth={1.75} className="archive-search-icon" />
              <input
                type="text"
                className="field-input archive-search-input"
                placeholder="Filter skills"
                value={skillQuery}
                onChange={(e) => setSkillQuery(e.target.value)}
                aria-label="Filter skills"
              />
            </div>

            <div className="skills-source-pills">
              {(['all', 'builtin', 'global', 'workspace'] as const).map((src) => (
                <button
                  key={src}
                  type="button"
                  className={`pill-toggle${sourceFilter === src ? ' active' : ''}`}
                  onClick={() => setSourceFilter(src)}
                >
                  {src === 'all' ? 'All' : src === 'builtin' ? 'Built-in' : src === 'global' ? 'Global' : 'Workspace'}
                </button>
              ))}
            </div>
          </div>

          {filteredSkills.length === 0 ? (
            <EmptyState icon={<Sparkles size={22} strokeWidth={1.75} />} title="No skills found">
              <p>
                Add skills under <code>.agents/skills/</code> in a workspace, or{' '}
                <code>~/.gemini/config/skills/</code> for all workspaces.
              </p>
            </EmptyState>
          ) : (
            <ul className="skills-grid">
              {filteredSkills.map((skill) => (
                <li key={skill.id} className="skill-card">
                  <div className="skill-card-main">
                    <div className="skill-card-title-wrap">
                      <code className="skill-card-name">
                        {skill.disableSlashCommand ? skill.name : `/${skill.name}`}
                      </code>
                      <span className={sourceBadgeClass(skill.source)}>{skill.source}</span>
                      {skill.pluginName && (
                        <span className="badge">plugin: {skill.pluginName}</span>
                      )}
                      {skill.disableSlashCommand && (
                        <span className="badge">agent-only</span>
                      )}
                    </div>
                    {skill.description && <p className="skill-card-desc">{skill.description}</p>}
                    {skill.filePath && <code className="skill-card-path">{skill.filePath}</code>}
                  </div>
                  {!skill.disableSlashCommand && (
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => onUseSkill(skill.name)}
                    >
                      <span>Use</span>
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : (
        <section className="mcp-section">
          <div className="mcp-toolbar">
            <span className="mcp-summary-note">
              Servers come from{' '}
              <code>{mcpConfigPath ?? 'config/mcp_config.json'}</code>.
            </span>
            <button type="button" className="btn btn-ghost" onClick={onOpenCliSettings}>
              <Settings size={16} strokeWidth={1.75} />
              <span>Edit servers</span>
            </button>
          </div>

          {mcpServers.length === 0 ? (
            <EmptyState icon={<Plug size={22} strokeWidth={1.75} />} title="No MCP servers yet">
              <p>Add one in settings to connect external tools.</p>
            </EmptyState>
          ) : (
            <ul className="skills-grid">
              {mcpServers.map((server) => (
                <li key={server.name} className="skill-card mcp-card">
                  <div className="skill-card-main">
                    <div className="skill-card-title-wrap">
                      <strong className="mcp-card-name">{server.name}</strong>
                      <span className="badge">{server.transport}</span>
                      {server.source === 'plugin' && server.pluginName && (
                        <span className="badge">plugin: {server.pluginName}</span>
                      )}
                      {server.source === 'legacy' && (
                        <span className="badge badge-warn">settings.json</span>
                      )}
                      <span className={`badge${server.enabled ? ' badge-ok' : ' badge-danger'}`}>
                        {server.enabled ? 'Enabled' : 'Disabled'}
                      </span>
                    </div>
                    <code className="skill-card-path">{server.commandOrUrl}</code>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
