import React from 'react';
import {
  Braces,
  Code2,
  Database,
  File,
  FileArchive,
  FileCode2,
  FileCog,
  FileDiff,
  FileImage,
  FileJson,
  FileSpreadsheet,
  FileText,
  Folder,
  Globe,
  Hash,
  Palette,
  Terminal,
} from 'lucide-react';

export type FileTone =
  | 'ts'
  | 'tsx'
  | 'js'
  | 'json'
  | 'css'
  | 'html'
  | 'md'
  | 'sh'
  | 'py'
  | 'go'
  | 'rust'
  | 'sql'
  | 'config'
  | 'image'
  | 'diff'
  | 'archive'
  | 'dir'
  | 'generic';

export interface FileIconDescriptor {
  Icon: React.ComponentType<{ size?: number; className?: string; strokeWidth?: number }>;
  tone: FileTone;
  label: string;
}

const SPECIAL_NAMES: Record<string, FileIconDescriptor> = {
  dockerfile: { Icon: Terminal, tone: 'sh', label: 'Dockerfile' },
  makefile: { Icon: Terminal, tone: 'sh', label: 'Makefile' },
  'package.json': { Icon: FileJson, tone: 'json', label: 'JSON' },
  'tsconfig.json': { Icon: FileJson, tone: 'ts', label: 'TypeScript' },
  '.gitignore': { Icon: FileCog, tone: 'config', label: 'Git' },
  '.env': { Icon: FileCog, tone: 'config', label: 'Env' },
  '.npmrc': { Icon: FileCog, tone: 'config', label: 'Config' },
  'readme.md': { Icon: FileText, tone: 'md', label: 'Markdown' },
  license: { Icon: FileText, tone: 'md', label: 'License' },
};

const EXT_MAP: Record<string, FileIconDescriptor> = {
  ts: { Icon: FileCode2, tone: 'ts', label: 'TypeScript' },
  mts: { Icon: FileCode2, tone: 'ts', label: 'TypeScript' },
  cts: { Icon: FileCode2, tone: 'ts', label: 'TypeScript' },
  tsx: { Icon: Code2, tone: 'tsx', label: 'TSX' },
  jsx: { Icon: Code2, tone: 'tsx', label: 'JSX' },
  js: { Icon: FileCode2, tone: 'js', label: 'JavaScript' },
  mjs: { Icon: FileCode2, tone: 'js', label: 'JavaScript' },
  cjs: { Icon: FileCode2, tone: 'js', label: 'JavaScript' },
  json: { Icon: FileJson, tone: 'json', label: 'JSON' },
  jsonc: { Icon: FileJson, tone: 'json', label: 'JSONC' },
  json5: { Icon: FileJson, tone: 'json', label: 'JSON5' },
  css: { Icon: Palette, tone: 'css', label: 'CSS' },
  scss: { Icon: Palette, tone: 'css', label: 'SCSS' },
  sass: { Icon: Palette, tone: 'css', label: 'Sass' },
  less: { Icon: Palette, tone: 'css', label: 'Less' },
  html: { Icon: Globe, tone: 'html', label: 'HTML' },
  htm: { Icon: Globe, tone: 'html', label: 'HTML' },
  xml: { Icon: Code2, tone: 'html', label: 'XML' },
  svg: { Icon: FileImage, tone: 'html', label: 'SVG' },
  md: { Icon: FileText, tone: 'md', label: 'Markdown' },
  mdx: { Icon: FileText, tone: 'md', label: 'MDX' },
  txt: { Icon: FileText, tone: 'generic', label: 'Text' },
  log: { Icon: FileText, tone: 'generic', label: 'Log' },
  sh: { Icon: Terminal, tone: 'sh', label: 'Shell' },
  bash: { Icon: Terminal, tone: 'sh', label: 'Bash' },
  zsh: { Icon: Terminal, tone: 'sh', label: 'Zsh' },
  fish: { Icon: Terminal, tone: 'sh', label: 'Fish' },
  py: { Icon: FileCode2, tone: 'py', label: 'Python' },
  pyi: { Icon: FileCode2, tone: 'py', label: 'Python' },
  go: { Icon: FileCode2, tone: 'go', label: 'Go' },
  rs: { Icon: FileCode2, tone: 'rust', label: 'Rust' },
  c: { Icon: FileCode2, tone: 'ts', label: 'C' },
  h: { Icon: FileCode2, tone: 'ts', label: 'C Header' },
  cpp: { Icon: FileCode2, tone: 'ts', label: 'C++' },
  hpp: { Icon: FileCode2, tone: 'ts', label: 'C++ Header' },
  java: { Icon: FileCode2, tone: 'rust', label: 'Java' },
  kt: { Icon: FileCode2, tone: 'css', label: 'Kotlin' },
  swift: { Icon: FileCode2, tone: 'rust', label: 'Swift' },
  rb: { Icon: FileCode2, tone: 'diff', label: 'Ruby' },
  php: { Icon: FileCode2, tone: 'css', label: 'PHP' },
  sql: { Icon: Database, tone: 'sql', label: 'SQL' },
  sqlite: { Icon: Database, tone: 'sql', label: 'SQLite' },
  db: { Icon: Database, tone: 'sql', label: 'Database' },
  yml: { Icon: FileCog, tone: 'config', label: 'YAML' },
  yaml: { Icon: FileCog, tone: 'config', label: 'YAML' },
  toml: { Icon: FileCog, tone: 'config', label: 'TOML' },
  ini: { Icon: FileCog, tone: 'config', label: 'INI' },
  conf: { Icon: FileCog, tone: 'config', label: 'Config' },
  env: { Icon: FileCog, tone: 'config', label: 'Env' },
  lock: { Icon: FileCog, tone: 'config', label: 'Lockfile' },
  csv: { Icon: FileSpreadsheet, tone: 'sh', label: 'CSV' },
  tsv: { Icon: FileSpreadsheet, tone: 'sh', label: 'TSV' },
  diff: { Icon: FileDiff, tone: 'diff', label: 'Diff' },
  patch: { Icon: FileDiff, tone: 'diff', label: 'Patch' },
  png: { Icon: FileImage, tone: 'image', label: 'PNG' },
  jpg: { Icon: FileImage, tone: 'image', label: 'JPEG' },
  jpeg: { Icon: FileImage, tone: 'image', label: 'JPEG' },
  gif: { Icon: FileImage, tone: 'image', label: 'GIF' },
  webp: { Icon: FileImage, tone: 'image', label: 'WebP' },
  avif: { Icon: FileImage, tone: 'image', label: 'AVIF' },
  ico: { Icon: FileImage, tone: 'image', label: 'Icon' },
  zip: { Icon: FileArchive, tone: 'archive', label: 'ZIP' },
  gz: { Icon: FileArchive, tone: 'archive', label: 'GZip' },
  tar: { Icon: FileArchive, tone: 'archive', label: 'Tar' },
  zst: { Icon: FileArchive, tone: 'archive', label: 'Zstd' },
};

const LANG_MAP: Record<string, FileIconDescriptor> = {
  ts: { Icon: FileCode2, tone: 'ts', label: 'TypeScript' },
  typescript: { Icon: FileCode2, tone: 'ts', label: 'TypeScript' },
  tsx: { Icon: Code2, tone: 'tsx', label: 'TSX' },
  jsx: { Icon: Code2, tone: 'tsx', label: 'JSX' },
  js: { Icon: FileCode2, tone: 'js', label: 'JavaScript' },
  javascript: { Icon: FileCode2, tone: 'js', label: 'JavaScript' },
  mjs: { Icon: FileCode2, tone: 'js', label: 'JavaScript' },
  cjs: { Icon: FileCode2, tone: 'js', label: 'JavaScript' },
  json: { Icon: Braces, tone: 'json', label: 'JSON' },
  jsonc: { Icon: Braces, tone: 'json', label: 'JSONC' },
  json5: { Icon: Braces, tone: 'json', label: 'JSON5' },
  bash: { Icon: Terminal, tone: 'sh', label: 'Bash' },
  sh: { Icon: Terminal, tone: 'sh', label: 'Shell' },
  shell: { Icon: Terminal, tone: 'sh', label: 'Shell' },
  zsh: { Icon: Terminal, tone: 'sh', label: 'Zsh' },
  fish: { Icon: Terminal, tone: 'sh', label: 'Fish' },
  console: { Icon: Terminal, tone: 'sh', label: 'Console' },
  py: { Icon: FileCode2, tone: 'py', label: 'Python' },
  python: { Icon: FileCode2, tone: 'py', label: 'Python' },
  py3: { Icon: FileCode2, tone: 'py', label: 'Python' },
  css: { Icon: Palette, tone: 'css', label: 'CSS' },
  scss: { Icon: Palette, tone: 'css', label: 'SCSS' },
  sass: { Icon: Palette, tone: 'css', label: 'Sass' },
  less: { Icon: Palette, tone: 'css', label: 'Less' },
  html: { Icon: Globe, tone: 'html', label: 'HTML' },
  xml: { Icon: Code2, tone: 'html', label: 'XML' },
  svg: { Icon: FileImage, tone: 'html', label: 'SVG' },
  go: { Icon: FileCode2, tone: 'go', label: 'Go' },
  golang: { Icon: FileCode2, tone: 'go', label: 'Go' },
  rs: { Icon: FileCode2, tone: 'rust', label: 'Rust' },
  rust: { Icon: FileCode2, tone: 'rust', label: 'Rust' },
  sql: { Icon: Database, tone: 'sql', label: 'SQL' },
  postgres: { Icon: Database, tone: 'sql', label: 'PostgreSQL' },
  postgresql: { Icon: Database, tone: 'sql', label: 'PostgreSQL' },
  sqlite: { Icon: Database, tone: 'sql', label: 'SQLite' },
  mysql: { Icon: Database, tone: 'sql', label: 'MySQL' },
  yaml: { Icon: FileCog, tone: 'config', label: 'YAML' },
  yml: { Icon: FileCog, tone: 'config', label: 'YAML' },
  toml: { Icon: FileCog, tone: 'config', label: 'TOML' },
  md: { Icon: Hash, tone: 'md', label: 'Markdown' },
  markdown: { Icon: Hash, tone: 'md', label: 'Markdown' },
  diff: { Icon: FileDiff, tone: 'diff', label: 'Diff' },
  patch: { Icon: FileDiff, tone: 'diff', label: 'Patch' },
  dockerfile: { Icon: Terminal, tone: 'sh', label: 'Dockerfile' },
  docker: { Icon: Terminal, tone: 'sh', label: 'Docker' },
  text: { Icon: FileText, tone: 'generic', label: 'Plain Text' },
  txt: { Icon: FileText, tone: 'generic', label: 'Plain Text' },
  plain: { Icon: FileText, tone: 'generic', label: 'Plain Text' },
};

export function getFileIconMeta(filePath: string, isDirectory = false): FileIconDescriptor {
  if (isDirectory || filePath.endsWith('/')) {
    return { Icon: Folder, tone: 'dir', label: 'Folder' };
  }
  const clean = filePath.split(/[?#]/)[0].replace(/:\d+(?:-\d+)?$/, '');
  const base = (clean.split('/').pop() ?? clean).toLowerCase();
  if (SPECIAL_NAMES[base]) return SPECIAL_NAMES[base];
  if (base.startsWith('.env')) return SPECIAL_NAMES['.env'];
  const dot = base.lastIndexOf('.');
  if (dot > 0) {
    const ext = base.slice(dot + 1);
    if (EXT_MAP[ext]) return EXT_MAP[ext];
  }
  return { Icon: File, tone: 'generic', label: 'File' };
}

export function getLanguageMeta(language?: string): FileIconDescriptor {
  const norm = (language ?? '').trim().toLowerCase();
  if (!norm) return { Icon: FileText, tone: 'generic', label: 'Text' };
  if (LANG_MAP[norm]) return LANG_MAP[norm];
  return { Icon: Code2, tone: 'generic', label: language?.trim() || 'Text' };
}

export function FileTypeIcon({
  path,
  isDirectory = false,
  size = 13,
  className = '',
}: {
  path: string;
  isDirectory?: boolean;
  size?: number;
  className?: string;
}) {
  const { Icon, tone } = getFileIconMeta(path, isDirectory);
  return (
    <Icon
      size={size}
      strokeWidth={1.85}
      className={`ft-ico ft-${tone}${className ? ` ${className}` : ''}`}
      aria-hidden="true"
    />
  );
}

export function LanguageIcon({
  language,
  size = 13,
  className = '',
}: {
  language?: string;
  size?: number;
  className?: string;
}) {
  const { Icon, tone } = getLanguageMeta(language);
  return (
    <Icon
      size={size}
      strokeWidth={1.85}
      className={`ft-ico ft-${tone}${className ? ` ${className}` : ''}`}
      aria-hidden="true"
    />
  );
}
