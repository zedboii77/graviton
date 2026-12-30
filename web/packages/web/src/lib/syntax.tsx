import React from 'react';

export type TokenType =
  | 'comment'
  | 'keyword'
  | 'string'
  | 'number'
  | 'fn'
  | 'type'
  | 'operator'
  | 'var';

interface RawToken {
  type: TokenType | null;
  text: string;
}

type LangFamily =
  | 'ts'
  | 'python'
  | 'bash'
  | 'json'
  | 'css'
  | 'go'
  | 'rust'
  | 'sql'
  | 'yaml'
  | 'plain';

function resolveLangFamily(lang?: string): LangFamily {
  const norm = (lang ?? '').trim().toLowerCase();
  if (!norm) return 'plain';
  if (['ts', 'typescript', 'tsx', 'js', 'javascript', 'jsx', 'mjs', 'cjs'].includes(norm)) return 'ts';
  if (['py', 'python', 'py3'].includes(norm)) return 'python';
  if (['bash', 'sh', 'shell', 'zsh', 'fish'].includes(norm)) return 'bash';
  if (['json', 'jsonc', 'json5'].includes(norm)) return 'json';
  if (['css', 'scss', 'sass', 'less'].includes(norm)) return 'css';
  if (['go', 'golang'].includes(norm)) return 'go';
  if (['rs', 'rust'].includes(norm)) return 'rust';
  if (['sql', 'postgres', 'postgresql', 'sqlite', 'mysql'].includes(norm)) return 'sql';
  if (['yaml', 'yml'].includes(norm)) return 'yaml';
  return 'plain';
}

const TS_KEYWORDS = new Set([
  'import', 'export', 'from', 'default', 'const', 'let', 'var', 'function',
  'async', 'await', 'return', 'if', 'else', 'switch', 'case', 'break',
  'continue', 'for', 'while', 'do', 'of', 'in', 'try', 'catch', 'finally',
  'throw', 'new', 'class', 'extends', 'implements', 'interface', 'type',
  'enum', 'namespace', 'declare', 'as', 'is', 'keyof', 'typeof', 'instanceof',
  'void', 'delete', 'yield', 'static', 'public', 'private', 'protected',
  'readonly', 'abstract', 'override', 'satisfies', 'true', 'false', 'null',
  'undefined', 'this', 'super', 'infer', 'module',
]);

const TS_TYPES = new Set([
  'string', 'number', 'boolean', 'unknown', 'never', 'any', 'object',
  'symbol', 'bigint', 'Record', 'Partial', 'Required', 'Readonly', 'Pick',
  'Omit', 'Promise', 'Array', 'Map', 'Set', 'React', 'Error',
]);

const PY_KEYWORDS = new Set([
  'def', 'class', 'import', 'from', 'as', 'return', 'yield', 'if', 'elif',
  'else', 'for', 'while', 'break', 'continue', 'pass', 'try', 'except',
  'finally', 'raise', 'with', 'async', 'await', 'lambda', 'and', 'or', 'not',
  'in', 'is', 'global', 'nonlocal', 'assert', 'del', 'match', 'case',
  'True', 'False', 'None',
]);

const PY_TYPES = new Set([
  'int', 'str', 'float', 'bool', 'list', 'dict', 'set', 'tuple', 'bytes',
  'object', 'Any', 'Optional', 'Union', 'List', 'Dict', 'Tuple', 'Set',
  'Sequence', 'Mapping', 'Callable', 'Iterable',
]);

const BASH_KEYWORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'case', 'esac', 'for', 'while',
  'until', 'do', 'done', 'in', 'function', 'select', 'time', 'export',
  'local', 'readonly', 'declare', 'unset', 'return', 'exit', 'source',
  'eval', 'exec', 'set', 'shift', 'trap', 'true', 'false',
]);

const BASH_BUILTINS = new Set([
  'echo', 'printf', 'cd', 'pwd', 'ls', 'cat', 'head', 'tail', 'grep', 'rg',
  'sed', 'awk', 'find', 'xargs', 'sort', 'uniq', 'wc', 'curl', 'wget',
  'git', 'npm', 'npx', 'bun', 'pnpm', 'yarn', 'node', 'tsx', 'python',
  'python3', 'pip', 'docker', 'kubectl', 'mkdir', 'rm', 'cp', 'mv', 'touch',
  'chmod', 'chown', 'sudo', 'agy', 'test', 'read',
]);

const GO_KEYWORDS = new Set([
  'package', 'import', 'func', 'return', 'var', 'const', 'type', 'struct',
  'interface', 'map', 'chan', 'if', 'else', 'for', 'range', 'switch', 'case',
  'default', 'break', 'continue', 'fallthrough', 'goto', 'defer', 'go',
  'select', 'true', 'false', 'nil', 'iota',
]);

const GO_TYPES = new Set([
  'string', 'int', 'int8', 'int16', 'int32', 'int64', 'uint', 'uint8',
  'uint16', 'uint32', 'uint64', 'uintptr', 'float32', 'float64', 'complex64',
  'complex128', 'bool', 'byte', 'rune', 'error', 'any',
]);

const RUST_KEYWORDS = new Set([
  'fn', 'let', 'mut', 'const', 'static', 'pub', 'crate', 'mod', 'use', 'as',
  'struct', 'enum', 'trait', 'impl', 'for', 'in', 'while', 'loop', 'if',
  'else', 'match', 'return', 'break', 'continue', 'where', 'type', 'unsafe',
  'async', 'await', 'move', 'dyn', 'ref', 'self', 'Self', 'super', 'true',
  'false', 'extern',
]);

const RUST_TYPES = new Set([
  'i8', 'i16', 'i32', 'i64', 'i128', 'isize', 'u8', 'u16', 'u32', 'u64',
  'u128', 'usize', 'f32', 'f64', 'bool', 'char', 'str', 'String', 'Vec',
  'Option', 'Result', 'Box', 'Arc', 'Rc', 'HashMap', 'HashSet',
]);

const SQL_KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET',
  'DELETE', 'CREATE', 'ALTER', 'DROP', 'TABLE', 'INDEX', 'VIEW', 'JOIN',
  'INNER', 'LEFT', 'RIGHT', 'OUTER', 'FULL', 'CROSS', 'ON', 'AS', 'AND',
  'OR', 'NOT', 'IN', 'IS', 'NULL', 'TRUE', 'FALSE', 'ORDER', 'BY', 'GROUP',
  'HAVING', 'LIMIT', 'OFFSET', 'DISTINCT', 'UNION', 'ALL', 'CASE', 'WHEN',
  'THEN', 'ELSE', 'END', 'ASC', 'DESC', 'PRIMARY', 'KEY', 'FOREIGN',
  'REFERENCES', 'UNIQUE', 'DEFAULT', 'CHECK', 'CONSTRAINT', 'BEGIN',
  'COMMIT', 'ROLLBACK', 'WITH', 'RECURSIVE', 'RETURNING', 'EXISTS', 'LIKE',
  'ILIKE', 'BETWEEN', 'IF', 'CASCADE', 'TRUNCATE', 'EXPLAIN', 'ANALYZE',
]);

const SQL_TYPES = new Set([
  'INT', 'INTEGER', 'BIGINT', 'SMALLINT', 'TINYINT', 'TEXT', 'VARCHAR',
  'CHAR', 'BOOLEAN', 'BOOL', 'DATE', 'TIME', 'TIMESTAMP', 'TIMESTAMPTZ',
  'NUMERIC', 'DECIMAL', 'FLOAT', 'DOUBLE', 'REAL', 'JSON', 'JSONB', 'UUID',
  'SERIAL', 'BIGSERIAL', 'BLOB', 'BYTEA',
]);

function matchSticky(re: RegExp, src: string, index: number): RegExpExecArray | null {
  re.lastIndex = index;
  return re.exec(src);
}

const RE_RUST_RAW = /r(#*)"/y;
const RE_RUST_LIFETIME = /'[A-Za-z_][A-Za-z0-9_]*/y;
const RE_CLIKE_OP =
  /(?:=>|===|!==|==|!=|<=|>=|&&|\|\||\?\?|\?\.|\.\.\.|::|<-|->|<<|>>|[+\-*/%=<>!&|^~?:])/y;

const RE_PY_STR_PREFIX = /[rfbuRFBU]{0,2}(['"])/y;
const RE_PY_DECORATOR = /@[A-Za-z_][A-Za-z0-9_.]*/y;
const RE_PY_OP = /(?:->|:=|\*\*|\/\/|==|!=|<=|>=|[+\-*/%=<>!&|^~:])/y;

const RE_BASH_VAR = /\$(?:\{[^}]+\}|[A-Za-z_][A-Za-z0-9_]*|[0-9@*?#$!-])/y;
const RE_BASH_FLAG = /--?[A-Za-z0-9][A-Za-z0-9_-]*/y;
const RE_BASH_OP = /(?:&&|\|\||>>|<<|2>&1|[|><;&=])/y;

const RE_CSS_AT = /@[A-Za-z_-][A-Za-z0-9_-]*/y;
const RE_CSS_VAR = /--[A-Za-z0-9_-]+/y;
const RE_CSS_HEX = /#[0-9a-fA-F]{3,8}/y;
const RE_CSS_NUM = /(?:[0-9]*\.[0-9]+|[0-9]+)(?:px|rem|em|vh|vw|vmin|vmax|ch|ex|s|ms|deg|rad|fr|%)?/y;
const RE_CSS_IDENT = /[.#]?[A-Za-z_-][A-Za-z0-9_-]*/y;

const RE_SQL_OP = /(?:<>|!=|<=|>=|\|\||::|[+\-*/%=<>])/y;

const RE_YAML_DOC_MARKER = /^\s*(?:---|\.\.\.)\s*$/;
const RE_YAML_LEAD = /^(\s*)(-\s+)?/;
const RE_YAML_KEY = /([A-Za-z0-9_."'-]+)(\s*:)/y;
const RE_YAML_ANCHOR = /[&*][A-Za-z0-9_-]+/y;
const RE_YAML_NUMBER = /-?[0-9]+(?:\.[0-9]+)?(?=[\s,#]|$)/y;
const RE_YAML_KEYWORD = /(?:true|false|yes|no|null|~)(?=[\s,#\]]|$)/y;

function readString(src: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    if (quote !== '`' && ch === '\n') {
      return i;
    }
    i += 1;
  }
  return src.length;
}

function readTripleString(src: string, start: number, quote: string): number {
  const triple = quote === '"' ? '"""' : "'''";
  let i = start + 3;
  while (i < src.length) {
    if (src[i] === '\\') {
      i += 2;
      continue;
    }
    if (src.startsWith(triple, i)) {
      return i + 3;
    }
    i += 1;
  }
  return src.length;
}

function readNumber(src: string, start: number): number {
  let i = start;
  if (src[i] === '0' && (src[i + 1] === 'x' || src[i + 1] === 'X' || src[i + 1] === 'b' || src[i + 1] === 'B' || src[i + 1] === 'o' || src[i + 1] === 'O')) {
    i += 2;
    while (i < src.length && /[0-9a-fA-F_]/.test(src[i])) i += 1;
    return i;
  }
  while (i < src.length && /[0-9_]/.test(src[i])) i += 1;
  if (src[i] === '.' && /[0-9]/.test(src[i + 1] ?? '')) {
    i += 1;
    while (i < src.length && /[0-9_]/.test(src[i])) i += 1;
  }
  if ((src[i] === 'e' || src[i] === 'E') && /[0-9+-]/.test(src[i + 1] ?? '')) {
    i += 1;
    if (src[i] === '+' || src[i] === '-') i += 1;
    while (i < src.length && /[0-9_]/.test(src[i])) i += 1;
  }
  if (src[i] === 'n') i += 1;
  return i;
}

function peekNextNonSpace(src: string, index: number): string {
  let i = index;
  while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i += 1;
  return src[i] ?? '';
}

function tokenizeClike(src: string, family: 'ts' | 'go' | 'rust'): RawToken[] {
  const tokens: RawToken[] = [];
  const keywords = family === 'ts' ? TS_KEYWORDS : family === 'go' ? GO_KEYWORDS : RUST_KEYWORDS;
  const types = family === 'ts' ? TS_TYPES : family === 'go' ? GO_TYPES : RUST_TYPES;
  let i = 0;

  while (i < src.length) {
    const ch = src[i];

    // Line comment
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      const end = nl === -1 ? src.length : nl;
      tokens.push({ type: 'comment', text: src.slice(i, end) });
      i = end;
      continue;
    }

    // Block comment
    if (ch === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      const end = close === -1 ? src.length : close + 2;
      tokens.push({ type: 'comment', text: src.slice(i, end) });
      i = end;
      continue;
    }

    // Rust raw string r#"..."#
    if (family === 'rust' && ch === 'r' && (src[i + 1] === '"' || src[i + 1] === '#')) {
      const m = matchSticky(RE_RUST_RAW, src, i);
      if (m) {
        const hashes = m[1];
        const closeMarker = `"${hashes}`;
        const close = src.indexOf(closeMarker, i + m[0].length);
        const end = close === -1 ? src.length : close + closeMarker.length;
        tokens.push({ type: 'string', text: src.slice(i, end) });
        i = end;
        continue;
      }
    }

    // Rust lifetime 'a
    if (family === 'rust' && ch === "'" && /[A-Za-z_]/.test(src[i + 1] ?? '') && src[i + 2] !== "'") {
      const m = matchSticky(RE_RUST_LIFETIME, src, i);
      if (m) {
        tokens.push({ type: 'var', text: m[0] });
        i += m[0].length;
        continue;
      }
    }

    // Strings
    if (ch === '"' || ch === "'" || (family !== 'rust' && ch === '`')) {
      const end = readString(src, i, ch);
      tokens.push({ type: 'string', text: src.slice(i, end) });
      i = end;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const end = readNumber(src, i);
      tokens.push({ type: 'number', text: src.slice(i, end) });
      i = end;
      continue;
    }

    // Identifiers
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < src.length && /[A-Za-z0-9_$]/.test(src[end])) end += 1;
      const word = src.slice(i, end);
      const next = peekNextNonSpace(src, end);
      let type: TokenType | null = null;
      if (keywords.has(word)) {
        type = 'keyword';
      } else if (family === 'rust' && src[end] === '!') {
        end += 1;
        tokens.push({ type: 'fn', text: src.slice(i, end) });
        i = end;
        continue;
      } else if (types.has(word) || /^[A-Z][A-Za-z0-9_]*$/.test(word)) {
        type = next === '(' && family === 'ts' ? 'type' : 'type';
      } else if (next === '(') {
        type = 'fn';
      } else if (word === 'console' || word === 'window' || word === 'document' || word === 'process') {
        type = 'var';
      }
      tokens.push({ type, text: word });
      i = end;
      continue;
    }

    // Operators
    const opMatch = matchSticky(RE_CLIKE_OP, src, i);
    if (opMatch) {
      tokens.push({ type: 'operator', text: opMatch[0] });
      i += opMatch[0].length;
      continue;
    }

    // Plain character (whitespace, punctuation, newline)
    tokens.push({ type: null, text: ch });
    i += 1;
  }

  return tokens;
}

function tokenizePython(src: string): RawToken[] {
  const tokens: RawToken[] = [];
  let i = 0;
  let afterDef = false;

  while (i < src.length) {
    const ch = src[i];

    if (ch === '#') {
      const nl = src.indexOf('\n', i);
      const end = nl === -1 ? src.length : nl;
      tokens.push({ type: 'comment', text: src.slice(i, end) });
      i = end;
      continue;
    }

    // Prefixed or triple-quoted strings
    if (
      ch === "'" ||
      ch === '"' ||
      ((ch === 'r' || ch === 'f' || ch === 'b' || ch === 'u' || ch === 'R' || ch === 'F' || ch === 'B' || ch === 'U') &&
        (src[i + 1] === "'" || src[i + 1] === '"' || src[i + 2] === "'" || src[i + 2] === '"'))
    ) {
      const strMatch = matchSticky(RE_PY_STR_PREFIX, src, i);
      if (strMatch) {
        const pLen = strMatch[0].length - 1;
        const qChar = strMatch[1];
        const triple = qChar === '"' ? '"""' : "'''";
        const end = src.startsWith(triple, i + pLen)
          ? readTripleString(src, i + pLen, qChar)
          : readString(src, i + pLen, qChar);
        tokens.push({ type: 'string', text: src.slice(i, end) });
        i = end;
        afterDef = false;
        continue;
      }
    }

    if (ch === '@') {
      const m = matchSticky(RE_PY_DECORATOR, src, i);
      if (m) {
        tokens.push({ type: 'fn', text: m[0] });
        i += m[0].length;
        continue;
      }
    }

    if (/[0-9]/.test(ch)) {
      const end = readNumber(src, i);
      tokens.push({ type: 'number', text: src.slice(i, end) });
      i = end;
      afterDef = false;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < src.length && /[A-Za-z0-9_]/.test(src[end])) end += 1;
      const word = src.slice(i, end);
      const next = peekNextNonSpace(src, end);
      let type: TokenType | null = null;
      if (PY_KEYWORDS.has(word)) {
        type = 'keyword';
        afterDef = word === 'def';
      } else if (afterDef || next === '(') {
        type = 'fn';
        afterDef = false;
      } else if (PY_TYPES.has(word) || /^[A-Z][A-Za-z0-9_]*$/.test(word)) {
        type = 'type';
      } else if (word === 'self' || word === 'cls') {
        type = 'var';
      }
      tokens.push({ type, text: word });
      i = end;
      continue;
    }

    const opMatch = matchSticky(RE_PY_OP, src, i);
    if (opMatch) {
      tokens.push({ type: 'operator', text: opMatch[0] });
      i += opMatch[0].length;
      continue;
    }

    tokens.push({ type: null, text: ch });
    i += 1;
  }

  return tokens;
}

function tokenizeBash(src: string): RawToken[] {
  const tokens: RawToken[] = [];
  let i = 0;

  while (i < src.length) {
    const ch = src[i];

    if (ch === '#') {
      const nl = src.indexOf('\n', i);
      const end = nl === -1 ? src.length : nl;
      tokens.push({ type: 'comment', text: src.slice(i, end) });
      i = end;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      const end = readString(src, i, ch);
      tokens.push({ type: 'string', text: src.slice(i, end) });
      i = end;
      continue;
    }

    if (ch === '$') {
      const m = matchSticky(RE_BASH_VAR, src, i);
      if (m) {
        tokens.push({ type: 'var', text: m[0] });
        i += m[0].length;
        continue;
      }
    }

    if (ch === '-' && /[A-Za-z-]/.test(src[i + 1] ?? '')) {
      const m = matchSticky(RE_BASH_FLAG, src, i);
      if (m) {
        tokens.push({ type: 'type', text: m[0] });
        i += m[0].length;
        continue;
      }
    }

    if (/[0-9]/.test(ch)) {
      const end = readNumber(src, i);
      tokens.push({ type: 'number', text: src.slice(i, end) });
      i = end;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < src.length && /[A-Za-z0-9_-]/.test(src[end])) end += 1;
      const word = src.slice(i, end);
      let type: TokenType | null = null;
      if (src[end] === '=') {
        type = 'var';
      } else if (BASH_KEYWORDS.has(word)) {
        type = 'keyword';
      } else if (BASH_BUILTINS.has(word) || peekNextNonSpace(src, end) === '(') {
        type = 'fn';
      }
      tokens.push({ type, text: word });
      i = end;
      continue;
    }

    const opMatch = matchSticky(RE_BASH_OP, src, i);
    if (opMatch) {
      tokens.push({ type: 'operator', text: opMatch[0] });
      i += opMatch[0].length;
      continue;
    }

    tokens.push({ type: null, text: ch });
    i += 1;
  }

  return tokens;
}

function tokenizeJson(src: string): RawToken[] {
  const tokens: RawToken[] = [];
  let i = 0;

  while (i < src.length) {
    const ch = src[i];

    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      const end = nl === -1 ? src.length : nl;
      tokens.push({ type: 'comment', text: src.slice(i, end) });
      i = end;
      continue;
    }

    if (ch === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      const end = close === -1 ? src.length : close + 2;
      tokens.push({ type: 'comment', text: src.slice(i, end) });
      i = end;
      continue;
    }

    if (ch === '"') {
      const end = readString(src, i, '"');
      const next = peekNextNonSpace(src, end);
      tokens.push({ type: next === ':' ? 'var' : 'string', text: src.slice(i, end) });
      i = end;
      continue;
    }

    if ((ch === '-' && /[0-9]/.test(src[i + 1] ?? '')) || /[0-9]/.test(ch)) {
      const start = i;
      if (ch === '-') i += 1;
      const end = readNumber(src, i);
      tokens.push({ type: 'number', text: src.slice(start, end) });
      i = end;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < src.length && /[A-Za-z0-9_]/.test(src[end])) end += 1;
      const word = src.slice(i, end);
      const type: TokenType | null = word === 'true' || word === 'false' || word === 'null' ? 'keyword' : null;
      tokens.push({ type, text: word });
      i = end;
      continue;
    }

    if (ch === ':' || ch === ',') {
      tokens.push({ type: 'operator', text: ch });
      i += 1;
      continue;
    }

    tokens.push({ type: null, text: ch });
    i += 1;
  }

  return tokens;
}

function tokenizeCss(src: string): RawToken[] {
  const tokens: RawToken[] = [];
  let i = 0;

  while (i < src.length) {
    const ch = src[i];

    if (ch === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      const end = close === -1 ? src.length : close + 2;
      tokens.push({ type: 'comment', text: src.slice(i, end) });
      i = end;
      continue;
    }

    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      const end = nl === -1 ? src.length : nl;
      tokens.push({ type: 'comment', text: src.slice(i, end) });
      i = end;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const end = readString(src, i, ch);
      tokens.push({ type: 'string', text: src.slice(i, end) });
      i = end;
      continue;
    }

    if (ch === '@') {
      const m = matchSticky(RE_CSS_AT, src, i);
      if (m) {
        tokens.push({ type: 'keyword', text: m[0] });
        i += m[0].length;
        continue;
      }
    }

    if (ch === '-' && src[i + 1] === '-') {
      const m = matchSticky(RE_CSS_VAR, src, i);
      if (m) {
        tokens.push({ type: 'var', text: m[0] });
        i += m[0].length;
        continue;
      }
    }

    if (ch === '#' && /[0-9a-fA-F]/.test(src[i + 1] ?? '')) {
      const m = matchSticky(RE_CSS_HEX, src, i);
      if (m) {
        tokens.push({ type: 'number', text: m[0] });
        i += m[0].length;
        continue;
      }
    }

    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = matchSticky(RE_CSS_NUM, src, i);
      if (m) {
        tokens.push({ type: 'number', text: m[0] });
        i += m[0].length;
        continue;
      }
    }

    if (/[A-Za-z_.-]/.test(ch)) {
      const m = matchSticky(RE_CSS_IDENT, src, i);
      if (m) {
        const word = m[0];
        const next = peekNextNonSpace(src, i + word.length);
        let type: TokenType | null = null;
        if (next === '(') type = 'fn';
        else if (next === ':') type = 'type';
        else if (word.startsWith('.') || word.startsWith('#')) type = 'type';
        tokens.push({ type, text: word });
        i += word.length;
        continue;
      }
    }

    if (':;{},()+>~*'.includes(ch)) {
      tokens.push({ type: 'operator', text: ch });
      i += 1;
      continue;
    }

    tokens.push({ type: null, text: ch });
    i += 1;
  }

  return tokens;
}

function tokenizeSql(src: string): RawToken[] {
  const tokens: RawToken[] = [];
  let i = 0;

  while (i < src.length) {
    const ch = src[i];

    if (ch === '-' && src[i + 1] === '-') {
      const nl = src.indexOf('\n', i);
      const end = nl === -1 ? src.length : nl;
      tokens.push({ type: 'comment', text: src.slice(i, end) });
      i = end;
      continue;
    }

    if (ch === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      const end = close === -1 ? src.length : close + 2;
      tokens.push({ type: 'comment', text: src.slice(i, end) });
      i = end;
      continue;
    }

    if (ch === "'") {
      const end = readString(src, i, "'");
      tokens.push({ type: 'string', text: src.slice(i, end) });
      i = end;
      continue;
    }

    if (ch === '"') {
      const end = readString(src, i, '"');
      tokens.push({ type: 'var', text: src.slice(i, end) });
      i = end;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      const end = readNumber(src, i);
      tokens.push({ type: 'number', text: src.slice(i, end) });
      i = end;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < src.length && /[A-Za-z0-9_]/.test(src[end])) end += 1;
      const word = src.slice(i, end);
      const upper = word.toUpperCase();
      const next = peekNextNonSpace(src, end);
      let type: TokenType | null = null;
      if (SQL_KEYWORDS.has(upper)) type = 'keyword';
      else if (SQL_TYPES.has(upper)) type = 'type';
      else if (next === '(') type = 'fn';
      tokens.push({ type, text: word });
      i = end;
      continue;
    }

    const opMatch = matchSticky(RE_SQL_OP, src, i);
    if (opMatch) {
      tokens.push({ type: 'operator', text: opMatch[0] });
      i += opMatch[0].length;
      continue;
    }

    tokens.push({ type: null, text: ch });
    i += 1;
  }

  return tokens;
}

function tokenizeYaml(src: string): RawToken[] {
  const tokens: RawToken[] = [];
  const lines = src.split('\n');

  lines.forEach((line, lineIdx) => {
    if (lineIdx > 0) tokens.push({ type: null, text: '\n' });
    let pos = 0;

    if (RE_YAML_DOC_MARKER.test(line)) {
      tokens.push({ type: 'operator', text: line });
      return;
    }

    // Leading indent and optional list dash
    const leadMatch = RE_YAML_LEAD.exec(line);
    if (leadMatch && leadMatch[0]) {
      if (leadMatch[1]) tokens.push({ type: null, text: leadMatch[1] });
      if (leadMatch[2]) tokens.push({ type: 'operator', text: leadMatch[2] });
      pos = leadMatch[0].length;
    }

    // Key: value
    if (line[pos] !== '#') {
      const keyMatch = matchSticky(RE_YAML_KEY, line, pos);
      if (keyMatch) {
        tokens.push({ type: 'var', text: keyMatch[1] });
        tokens.push({ type: 'operator', text: keyMatch[2] });
        pos += keyMatch[0].length;
      }
    }

    // Remainder of line (scanned directly via indices — no substring copies)
    let r = pos;
    while (r < line.length) {
      const ch = line[r];
      if (ch === '#' && (r === pos || /\s/.test(line[r - 1] ?? ''))) {
        tokens.push({ type: 'comment', text: line.slice(r) });
        break;
      }
      if (ch === '"' || ch === "'") {
        const end = readString(line, r, ch);
        tokens.push({ type: 'string', text: line.slice(r, end) });
        r = end;
        continue;
      }
      if (ch === '&' || ch === '*') {
        const m = matchSticky(RE_YAML_ANCHOR, line, r);
        if (m) {
          tokens.push({ type: 'type', text: m[0] });
          r += m[0].length;
          continue;
        }
      }
      if ((ch === '-' || (ch >= '0' && ch <= '9')) && (r === pos || /[\s,[]/.test(line[r - 1] ?? ''))) {
        const m = matchSticky(RE_YAML_NUMBER, line, r);
        if (m) {
          tokens.push({ type: 'number', text: m[0] });
          r += m[0].length;
          continue;
        }
      }
      if ((ch === 't' || ch === 'f' || ch === 'y' || ch === 'n' || ch === '~') && (r === pos || /[\s,[]/.test(line[r - 1] ?? ''))) {
        const m = matchSticky(RE_YAML_KEYWORD, line, r);
        if (m) {
          tokens.push({ type: 'keyword', text: m[0] });
          r += m[0].length;
          continue;
        }
      }
      tokens.push({ type: null, text: ch });
      r += 1;
    }
  });

  return tokens;
}

function tokenizeCode(code: string, family: LangFamily): RawToken[] {
  switch (family) {
    case 'ts':
    case 'go':
    case 'rust':
      return tokenizeClike(code, family);
    case 'python':
      return tokenizePython(code);
    case 'bash':
      return tokenizeBash(code);
    case 'json':
      return tokenizeJson(code);
    case 'css':
      return tokenizeCss(code);
    case 'sql':
      return tokenizeSql(code);
    case 'yaml':
      return tokenizeYaml(code);
    case 'plain':
      return [{ type: null, text: code }];
  }
}

const MAX_HIGHLIGHT_CHARS = 50_000;
const HIGHLIGHT_CACHE_MAX = 80;
const HIGHLIGHT_CACHE_MAX_CHARS = 300_000;
const HIGHLIGHT_CACHE_MAX_ENTRY_CHARS = 16_000;
const highlightCache = new Map<string, { nodes: React.ReactNode[]; chars: number }>();
let highlightCacheChars = 0;

export function clearHighlightCache(): void {
  highlightCache.clear();
  highlightCacheChars = 0;
}

export function highlightCodeLines(
  code: string,
  lang?: string,
  options?: { cache?: boolean },
): React.ReactNode[] {
  if (code.length > MAX_HIGHLIGHT_CHARS) {
    return code.replace(/\r\n/g, '\n').split('\n');
  }

  const shouldCache = options?.cache !== false && code.length <= HIGHLIGHT_CACHE_MAX_ENTRY_CHARS;
  const cacheKey = shouldCache ? `${lang ?? ''}\0${code}` : '';
  if (shouldCache) {
    const cached = highlightCache.get(cacheKey);
    if (cached !== undefined) {
      highlightCache.delete(cacheKey);
      highlightCache.set(cacheKey, cached);
      return cached.nodes;
    }
  }

  const normalized = code.replace(/\r\n/g, '\n');
  const family = resolveLangFamily(lang);

  let result: React.ReactNode[];
  if (family === 'plain') {
    result = normalized.split('\n');
  } else {
    const rawTokens = tokenizeCode(normalized, family);
    const lines: React.ReactNode[][] = [[]];

    const pushSegment = (type: TokenType | null, text: string) => {
      if (!text) return;
      const currentLine = lines[lines.length - 1];
      if (type === null) {
        const prev = currentLine[currentLine.length - 1];
        if (typeof prev === 'string') {
          currentLine[currentLine.length - 1] = prev + text;
        } else {
          currentLine.push(text);
        }
        return;
      }
      const key = `${lines.length - 1}-${currentLine.length}`;
      currentLine.push(
        <span key={key} className={`tok-${type}`}>
          {text}
        </span>
      );
    };

    for (const token of rawTokens) {
      if (!token.text.includes('\n')) {
        pushSegment(token.type, token.text);
        continue;
      }
      const parts = token.text.split('\n');
      for (let idx = 0; idx < parts.length; idx += 1) {
        if (idx > 0) {
          lines.push([]);
        }
        pushSegment(token.type, parts[idx]);
      }
    }

    result = lines.map((lineNodes, lineIdx) => {
      if (lineNodes.length === 0) return '';
      if (lineNodes.length === 1) return lineNodes[0];
      return <React.Fragment key={lineIdx}>{lineNodes}</React.Fragment>;
    });
  }

  if (shouldCache) {
    const entryChars = cacheKey.length;
    while (
      highlightCache.size >= HIGHLIGHT_CACHE_MAX ||
      (highlightCache.size > 0 && highlightCacheChars + entryChars > HIGHLIGHT_CACHE_MAX_CHARS)
    ) {
      const oldestKey = highlightCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = highlightCache.get(oldestKey);
      highlightCache.delete(oldestKey);
      if (oldest) highlightCacheChars -= oldest.chars;
    }
    highlightCache.set(cacheKey, { nodes: result, chars: entryChars });
    highlightCacheChars += entryChars;
  }
  return result;
}
