import { SETTINGS_TAB_LABELS, type SettingsTab } from './types';

export interface SettingEntry {
  tab: SettingsTab;
  /** Section inside the custom provider page. */
  part?: 'connection' | 'models' | 'advanced';
  /** Exactly the label on the page, so choosing a result can scroll to it. */
  label: string;
  /** Other words people may look for. */
  words?: string;
}

/** `label | other words`, one per line. */
const list = (tab: SettingsTab, text: string, part?: SettingEntry['part']): SettingEntry[] =>
  text
    .trim()
    .split('\n')
    .map((line) => {
      const [label = '', words] = line.split('|').map((s) => s.trim());
      return { tab, label, ...(words ? { words } : {}), ...(part ? { part } : {}) };
    });

const ENTRIES: SettingEntry[] = [
  ...list(
    'account',
    `Sign in with | login oauth method gemini api key enterprise vertex agent platform auth
     Google accounts | profile switch sign out logout rename add second account`,
  ),
  ...list(
    'claude',
    `Use Claude | anthropic opus sonnet haiku fable provider enable
     Claude accounts | sign in login oauth subscription pro max team console sso sign out
     Environment variables | anthropic api key base url token gateway bedrock vertex
     Fast mode | speed quick
     Extra models | custom model id
     Location of claude | binary path executable cli install download update`,
  ),
  ...list(
    'providers',
    `Service | openrouter openai deepseek ollama lm studio preset local
     Server address | base url endpoint host
     API key | token secret credentials
     Test the connection | check fetch models`,
    'connection',
  ),
  ...list('providers', `Refresh the list at startup | models sync catalog auto fetch`, 'models'),
  ...list(
    'providers',
    `Search with | web search tavily brave serper exa searxng
     System prompt | instructions append prepend replace
     Model for small jobs | fast title cheap
     Longest reply | max output tokens limit
     Send reasoning effort | thinking o-series`,
    'advanced',
  ),
  ...list(
    'cli',
    `Before running a tool | permissions approval ask turbo sandbox strict
     New sessions start in | mode plan accept edits auto
     Reply length | verbosity detail
     Files outside the project | access workspace directories
     Keep going on AI credits | quota overage g1 billing
     Always allow | rules command permission
     Always block | rules deny command
     MCP servers | tools integrations stdio http`,
  ),
  ...list(
    'compaction',
    `Compact automatically | auto-compaction summarize context window
     Compact at | threshold percent
     When to compact | timing before after turn
     Recover when the context is full | overflow error
     Try again after recovering | retry
     Remember the work in progress | preserve files plan
     Compact swarm agents too | cswarm subagents`,
  ),
  ...list(
    'subagents',
    `Allow /cswarm | subagents enable parallel workers bridge
     Default model | worker
     Default effort | reasoning
     Agents work in | worktree isolation branch shared
     Roles | presets coder researcher reviewer
     Agents at once | concurrent maximum limit
     Wait for an agent | timeout minutes
     Clean up when a session is deleted | worktree cleanup`,
  ),
  ...list('workspaces', `Projects | workspace folder directory add remove path`),
  ...list(
    'customization',
    `Theme | color dark light palette
     Text size | font small large
     Chat width | column wide full
     Spacing | density compact comfortable
     Open agent activity | expand tools steps
     Open thinking | expand reasoning
     Playful status messages | working humor
     Session tabs | top bar
     Context ring | usage percent
     Side panel icons | right edge strip
     Quota | sidebar plan limits
     Computer load | cpu memory disk resources monitor
     Session times | timestamps age
     Theme button | sidebar palette`,
  ),
  ...list(
    'runtime',
    `Graviton | version update upgrade release
     Antigravity CLI | agy version update install
     Update Antigravity CLI by itself | auto-update automatic
     Update Graviton by itself | auto-update automatic
     Location of agy | binary path executable custom
     Profile folder | directory sign-in data
     Send anonymous usage stats | telemetry privacy tracking`,
  ),
];

export function searchSettings(query: string): SettingEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  return ENTRIES.map((entry) => {
    const label = entry.label.toLowerCase();
    const all = `${label} ${entry.words ?? ''} ${SETTINGS_TAB_LABELS[entry.tab].toLowerCase()}`;
    const hit = words.every((w) => all.includes(w));
    return { entry, rank: !hit ? 0 : words.every((w) => label.includes(w)) ? 2 : 1 };
  })
    .filter((r) => r.rank > 0)
    .sort((a, b) => b.rank - a.rank)
    .map((r) => r.entry);
}
