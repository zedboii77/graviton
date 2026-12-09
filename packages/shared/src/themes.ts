export interface ThemePalette {
  id: string;
  name: string;
  variant: 'dark' | 'light';
  description: string;
  primary: string;
  primaryHover: string;
  primaryActive: string;
  primaryInk: string;
  bgCanvas: string;
  bgSidebar: string;
  bgSurface: string;
  bgElevated: string;
  bgSubtle: string;
  bgCode: string;
  userBubble: string;
  userBubbleText?: string;
  foreground: string;
  mutedForeground: string;
  textMuted?: string;
  mdBody?: string;
  border: string;
  borderSubtle?: string;
  borderHover: string;
  selection: string;
  hover: string;
  active: string;
  success: string;
  warning: string;
  error: string;
  info: string;
  link: string;
  linkHover?: string;
  inlineCode: string;
  inlineCodeBg: string;
  blockquote?: string;
  blockquoteBorder?: string;
  listMarker?: string;
  chatDivider?: string;
  syntax: {
    comment: string;
    keyword: string;
    string: string;
    number: string;
    fn: string;
    variable: string;
    type: string;
    operator: string;
  };
  diffAdded: string;
  diffAddedText?: string;
  diffRemoved: string;
  diffRemovedText?: string;
}

export const THEME_PRESETS: ThemePalette[] = [
  {
    id: 'openchamber-dark',
    name: 'Dark',
    variant: 'dark',
    description: 'Warm dark with terracotta accents',
    primary: '#da7c47',
    primaryHover: '#eb8c57',
    primaryActive: '#fd9b66',
    primaryInk: '#120f0e',
    bgCanvas: '#120f0e',
    bgSidebar: '#0e0c0b',
    bgSurface: '#171616',
    bgElevated: '#1b1918',
    bgSubtle: '#151312',
    bgCode: '#100e0d',
    userBubble: '#2d1c12',
    foreground: '#ebe7dc',
    mutedForeground: '#9a978d',
    border: 'rgba(64, 59, 55, 0.55)',
    borderHover: '#504e4c',
    selection: 'rgba(200, 198, 197, 0.17)',
    hover: 'rgba(255, 255, 255, 0.055)',
    active: 'rgba(255, 255, 255, 0.095)',
    success: '#76ad4f',
    warning: '#c67f13',
    error: '#da5b4a',
    info: '#479fe6',
    link: '#5d99a9',
    linkHover: '#6ba7b8',
    inlineCode: '#99b985',
    inlineCodeBg: '#171616',
    blockquote: '#949187',
    blockquoteBorder: '#302e2b',
    listMarker: 'rgba(77, 147, 78, 0.65)',
    chatDivider: '#302e2b',
    syntax: {
      comment: '#7d917d',
      keyword: '#34983a',
      string: '#d58373',
      number: '#279e93',
      fn: '#78a952',
      variable: '#c69457',
      type: '#479cb1',
      operator: '#da6b6d',
    },
    diffAdded: '#4d934e',
    diffRemoved: '#e0605c',
  },
  {
    id: 'openchamber-light',
    name: 'Light',
    variant: 'light',
    description: 'Warm paper with sienna accents',
    primary: '#b35017',
    primaryHover: '#9a4310',
    primaryActive: '#85390c',
    primaryInk: '#fdfcfa',
    bgCanvas: '#fdfcfa',
    bgSidebar: '#f6f5f2',
    bgSurface: '#ffffff',
    bgElevated: '#f3f2ee',
    bgSubtle: '#faf9f6',
    bgCode: '#f8f7f3',
    userBubble: '#f4ebe4',
    foreground: '#1f1e1a',
    mutedForeground: '#4f4e47',
    border: 'rgba(176, 170, 162, 0.65)',
    borderHover: '#aca59c',
    selection: 'rgba(31, 30, 26, 0.12)',
    hover: 'rgba(28, 26, 22, 0.05)',
    active: 'rgba(28, 26, 22, 0.09)',
    success: '#3a6c22',
    warning: '#965908',
    error: '#b4372f',
    info: '#1d5fa8',
    link: '#1b6978',
    linkHover: '#13505c',
    inlineCode: '#1e5a2e',
    inlineCodeBg: '#efeee9',
    blockquote: '#4d4c45',
    blockquoteBorder: '#cbc6be',
    listMarker: 'rgba(28, 108, 66, 0.82)',
    chatDivider: '#dcd8d1',
    syntax: {
      comment: '#5d705d',
      keyword: '#126b46',
      string: '#b04834',
      number: '#126b7d',
      fn: '#3f7611',
      variable: '#9f611c',
      type: '#0b6e7f',
      operator: '#a63e42',
    },
    diffAdded: '#1d7a31',
    diffRemoved: '#b83732',
  },
  {
    id: 'flexoki-dark',
    name: 'Ink',
    variant: 'dark',
    description: 'Inky black with ochre tones',
    primary: '#d0a215',
    primaryHover: '#e0b326',
    primaryActive: '#f0c437',
    primaryInk: '#100f0f',
    bgCanvas: '#100f0f',
    bgSidebar: '#0b0a0a',
    bgSurface: '#1c1b1a',
    bgElevated: '#232120',
    bgSubtle: '#161514',
    bgCode: '#141312',
    userBubble: '#282214',
    foreground: '#cecdc3',
    mutedForeground: '#878580',
    border: 'rgba(87, 86, 83, 0.45)',
    borderHover: '#6f6e69',
    selection: 'rgba(206, 205, 195, 0.16)',
    hover: 'rgba(255, 255, 255, 0.05)',
    active: 'rgba(255, 255, 255, 0.09)',
    success: '#879a39',
    warning: '#da702c',
    error: '#d14d41',
    info: '#4385be',
    link: '#3aa99f',
    linkHover: '#5ec2b8',
    inlineCode: '#879a39',
    inlineCodeBg: '#1c1b1a',
    blockquote: '#878580',
    blockquoteBorder: '#343331',
    listMarker: 'rgba(208, 162, 21, 0.65)',
    chatDivider: '#282726',
    syntax: {
      comment: '#6f6e69',
      keyword: '#879a39',
      string: '#3aa99f',
      number: '#d0a215',
      fn: '#da702c',
      variable: '#4385be',
      type: '#3aa99f',
      operator: '#d14d41',
    },
    diffAdded: '#879a39',
    diffRemoved: '#d14d41',
  },
  {
    id: 'flexoki-light',
    name: 'Cream',
    variant: 'light',
    description: 'Cream paper with crisp ink',
    primary: '#9c7400',
    primaryHover: '#826000',
    primaryActive: '#694d00',
    primaryInk: '#fffcf0',
    bgCanvas: '#fffcf0',
    bgSidebar: '#f2f0e5',
    bgSurface: '#ffffff',
    bgElevated: '#f6f4ea',
    bgSubtle: '#f9f7ee',
    bgCode: '#f3f1e7',
    userBubble: '#efe9d4',
    foreground: '#100f0f',
    mutedForeground: '#4e4d47',
    border: 'rgba(166, 163, 152, 0.65)',
    borderHover: '#96938a',
    selection: 'rgba(16, 15, 15, 0.11)',
    hover: 'rgba(16, 15, 15, 0.05)',
    active: 'rgba(16, 15, 15, 0.09)',
    success: '#556b08',
    warning: '#a84710',
    error: '#a82c25',
    info: '#1c5496',
    link: '#196e67',
    linkHover: '#11554f',
    inlineCode: '#1c665f',
    inlineCodeBg: '#ebe8dc',
    blockquote: '#4f4e48',
    blockquoteBorder: '#cbc8bc',
    listMarker: 'rgba(148, 110, 0, 0.82)',
    chatDivider: '#dcd9cd',
    syntax: {
      comment: '#62605a',
      keyword: '#556b08',
      string: '#196e67',
      number: '#946e00',
      fn: '#a84710',
      variable: '#1c5496',
      type: '#196e67',
      operator: '#a82c25',
    },
    diffAdded: '#556b08',
    diffRemoved: '#a82c25',
  },
  {
    id: 'osaka-jade-dark',
    name: 'Jade',
    variant: 'dark',
    description: 'Deep slate with jade accents',
    primary: '#2db4ab',
    primaryHover: '#3cc7be',
    primaryActive: '#4ed8cf',
    primaryInk: '#091514',
    bgCanvas: '#0f1314',
    bgSidebar: '#0b0e0f',
    bgSurface: '#151a1c',
    bgElevated: '#1a2023',
    bgSubtle: '#121618',
    bgCode: '#0d1112',
    userBubble: '#132625',
    foreground: '#e6eeed',
    mutedForeground: '#8a9b99',
    border: 'rgba(138, 155, 153, 0.18)',
    borderHover: 'rgba(138, 155, 153, 0.34)',
    selection: 'rgba(45, 180, 171, 0.2)',
    hover: 'rgba(255, 255, 255, 0.05)',
    active: 'rgba(255, 255, 255, 0.09)',
    success: '#4cc38a',
    warning: '#e0a43b',
    error: '#e16368',
    info: '#52a8e8',
    link: '#4fd1c5',
    linkHover: '#6ee0d5',
    inlineCode: '#74d3a7',
    inlineCodeBg: '#151d1f',
    blockquote: '#8a9b99',
    blockquoteBorder: 'rgba(138, 155, 153, 0.28)',
    listMarker: 'rgba(45, 180, 171, 0.65)',
    chatDivider: 'rgba(138, 155, 153, 0.2)',
    syntax: {
      comment: '#687d7b',
      keyword: '#4fd1c5',
      string: '#e29d70',
      number: '#63b3ed',
      fn: '#74d3a7',
      variable: '#d9b566',
      type: '#56c2d6',
      operator: '#e17c7c',
    },
    diffAdded: '#4cc38a',
    diffRemoved: '#e16368',
  },
  {
    id: 'github-dark',
    name: 'Graphite',
    variant: 'dark',
    description: 'Neutral charcoal with blue accents',
    primary: '#58a6ff',
    primaryHover: '#79b8ff',
    primaryActive: '#96c8ff',
    primaryInk: '#0d1117',
    bgCanvas: '#0d1117',
    bgSidebar: '#090c10',
    bgSurface: '#161b22',
    bgElevated: '#1c2128',
    bgSubtle: '#13171d',
    bgCode: '#0d1117',
    userBubble: '#162436',
    foreground: '#e6edf3',
    mutedForeground: '#8b949e',
    border: 'rgba(240, 246, 252, 0.12)',
    borderHover: 'rgba(240, 246, 252, 0.24)',
    selection: 'rgba(88, 166, 255, 0.2)',
    hover: 'rgba(255, 255, 255, 0.05)',
    active: 'rgba(255, 255, 255, 0.09)',
    success: '#3fb950',
    warning: '#d29922',
    error: '#f85149',
    info: '#58a6ff',
    link: '#58a6ff',
    linkHover: '#79b8ff',
    inlineCode: '#7ee787',
    inlineCodeBg: '#161b22',
    blockquote: '#8b949e',
    blockquoteBorder: '#30363d',
    listMarker: 'rgba(88, 166, 255, 0.65)',
    chatDivider: '#21262d',
    syntax: {
      comment: '#8b949e',
      keyword: '#ff7b72',
      string: '#a5d6ff',
      number: '#79c0ff',
      fn: '#d2a8ff',
      variable: '#ffa657',
      type: '#79c0ff',
      operator: '#ff7b72',
    },
    diffAdded: '#3fb950',
    diffRemoved: '#f85149',
  },
];
