export type UiValue =
  | string
  | number
  | boolean
  | null
  | UiValue[]
  | { [k: string]: UiValue }
  | UiElementNode;

export interface UiElementNode {
  type: 'element';
  typeName: string;
  args: UiValue[];
}

export type OpenUiParseResult =
  | { kind: 'ready'; root: UiElementNode; dropped: string[] }
  | { kind: 'streaming'; root: UiElementNode | null }
  | { kind: 'invalid'; errors: string[] };

export function isUiElementNode(value: unknown): value is UiElementNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { type?: unknown }).type === 'element' &&
    typeof (value as { typeName?: unknown }).typeName === 'string' &&
    Array.isArray((value as { args?: unknown }).args)
  );
}

// ============================================================
// Fence recovery (`fenceUiBlocks`)
// ============================================================

const OPEN_TAG = '<openui-lang>';
const CLOSE_TAG = '</openui-lang>';
const OPEN_TAG_LINE = /^ {0,3}<openui-lang>/;
const UI_PROGRAM_RE = /root[ \t]*=[ \t]*Stack[ \t]*\(/;
const UI_PROGRAM_LINE_RE = /^\s*root[ \t]*=[ \t]*Stack[ \t]*\(/;

function firstNonCommentIsRootStack(source: string): boolean {
  const lines = source.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//')) continue;
    return UI_PROGRAM_LINE_RE.test(line);
  }
  return false;
}

export function fenceUiBlocks(markdown: string): string {
  if (!markdown.includes('openui') && !UI_PROGRAM_RE.test(markdown)) {
    return markdown;
  }

  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];

  let i = 0;
  let inTag = false;

  const consumeTagLine = (content: string) => {
    const closeIdx = content.indexOf(CLOSE_TAG);
    if (closeIdx < 0) {
      out.push(content);
      return;
    }
    const body = content.slice(0, closeIdx);
    const after = content.slice(closeIdx + CLOSE_TAG.length).trim();
    if (body.trim()) out.push(body);
    out.push('```');
    if (after) out.push(after);
    inTag = false;
  };

  while (i < lines.length) {
    const line = lines[i];

    if (inTag) {
      consumeTagLine(line);
      i += 1;
      continue;
    }

    // Top-level code fence detection (0-3 leading spaces)
    const fenceOpenMatch = /^( {0,3})(`{3,}|~{3,})([^\n]*)$/.exec(line);
    if (fenceOpenMatch) {
      const indent = fenceOpenMatch[1];
      const marker = fenceOpenMatch[2];
      const markerChar = marker[0];
      const markerLen = marker.length;
      const info = fenceOpenMatch[3].trim();

      const bodyLines: string[] = [];
      let j = i + 1;
      let closeLine: string | null = null;
      while (j < lines.length) {
        const candidate = lines[j];
        const closeMatch = /^( {0,3})(`{3,}|~{3,})[ \t]*$/.exec(candidate);
        if (
          closeMatch &&
          closeMatch[2][0] === markerChar &&
          closeMatch[2].length >= markerLen
        ) {
          closeLine = candidate;
          break;
        }
        bodyLines.push(candidate);
        j += 1;
      }

      const body = bodyLines.join('\n');
      let rewrittenInfo = info;

      if (info === 'openui') {
        rewrittenInfo = 'openui-lang';
      } else if (info === '' && firstNonCommentIsRootStack(body)) {
        // Bare top-level fence whose first non-comment statement starts with `root = Stack(`
        rewrittenInfo = 'openui-lang';
      }

      out.push(`${indent}${marker}${rewrittenInfo}`);
      for (const bl of bodyLines) {
        out.push(bl);
      }
      if (closeLine !== null) {
        out.push(closeLine);
        i = j + 1;
      } else {
        i = j;
      }
      continue;
    }

    // Top-level `<openui-lang>...</openui-lang>` tag (outside code fences)
    if (OPEN_TAG_LINE.test(line)) {
      out.push('```openui-lang');
      inTag = true;
      const afterOpen = line.slice(line.indexOf(OPEN_TAG) + OPEN_TAG.length);
      if (afterOpen.trim()) {
        consumeTagLine(afterOpen);
      }
      i += 1;
      continue;
    }

    out.push(line);
    i += 1;
  }

  return out.join('\n');
}

// ============================================================
// Tokenizer
// ============================================================

type TokKind =
  | 'ident'
  | 'string'
  | 'number'
  | 'lparen'
  | 'rparen'
  | 'lbracket'
  | 'rbracket'
  | 'lbrace'
  | 'rbrace'
  | 'comma'
  | 'colon'
  | 'equals'
  | 'newline'
  | 'unknown'
  | 'eof';

interface Tok {
  kind: TokKind;
  value: string;
  line: number;
  col: number;
  unterminated?: boolean;
}

function tokenizeOpenUi(source: string): { tokens: Tok[] } {
  const tokens: Tok[] = [];
  const src = source.replace(/\r\n/g, '\n');

  let i = 0;
  let line = 1;
  let col = 1;

  const advance = (count = 1) => {
    for (let k = 0; k < count; k += 1) {
      if (src[i] === '\n') {
        line += 1;
        col = 1;
      } else {
        col += 1;
      }
      i += 1;
    }
  };

  while (i < src.length) {
    const ch = src[i];

    // Spaces and tabs
    if (ch === ' ' || ch === '\t') {
      advance();
      continue;
    }

    // Newline
    if (ch === '\n') {
      tokens.push({ kind: 'newline', value: '\n', line, col });
      advance();
      continue;
    }

    // Semicolons (treat as statement separator like newline)
    if (ch === ';') {
      tokens.push({ kind: 'newline', value: ';', line, col });
      advance();
      continue;
    }

    // Line comments //
    if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') {
        advance();
      }
      continue;
    }

    // Block comments /* ... */
    if (ch === '/' && src[i + 1] === '*') {
      advance(2);
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        advance();
      }
      if (i < src.length) advance(2);
      continue;
    }

    // String literals "..." or '...'
    if (ch === '"' || ch === "'") {
      const startLine = line;
      const startCol = col;
      const quote = ch;
      advance();
      let str = '';
      let closed = false;
      while (i < src.length) {
        const c = src[i];
        if (c === '\\') {
          advance();
          if (i >= src.length) break;
          const esc = src[i];
          if (esc === 'n') str += '\n';
          else if (esc === 't') str += '\t';
          else if (esc === 'r') str += '\r';
          else if (esc === '\\') str += '\\';
          else if (esc === '"') str += '"';
          else if (esc === "'") str += "'";
          else str += esc;
          advance();
          continue;
        }
        if (c === quote) {
          advance();
          closed = true;
          break;
        }
        str += c;
        advance();
      }
      tokens.push({
        kind: 'string',
        value: str,
        line: startLine,
        col: startCol,
        ...(closed ? {} : { unterminated: true }),
      });
      continue;
    }

    // Numbers (int / float / negative)
    if (
      /[0-9]/.test(ch) ||
      (ch === '-' && (/[0-9]/.test(src[i + 1] ?? '') || (src[i + 1] === '.' && /[0-9]/.test(src[i + 2] ?? ''))))
    ) {
      const startLine = line;
      const startCol = col;
      const start = i;
      if (ch === '-') advance();
      while (i < src.length && /[0-9]/.test(src[i])) advance();
      if (src[i] === '.' && /[0-9]/.test(src[i + 1] ?? '')) {
        advance();
        while (i < src.length && /[0-9]/.test(src[i])) advance();
      }
      if ((src[i] === 'e' || src[i] === 'E') && /[0-9+-]/.test(src[i + 1] ?? '')) {
        advance();
        if (src[i] === '+' || src[i] === '-') advance();
        while (i < src.length && /[0-9]/.test(src[i])) advance();
      }
      tokens.push({ kind: 'number', value: src.slice(start, i), line: startLine, col: startCol });
      continue;
    }

    // Identifiers (including $state / $var rejection awareness)
    if (/[A-Za-z_$]/.test(ch)) {
      const startLine = line;
      const startCol = col;
      const start = i;
      advance();
      while (i < src.length && /[A-Za-z0-9_$-]/.test(src[i])) {
        // Stop before '-' unless it looks like nothing (actually identifiers shouldn't swallow '-' in expressions)
        if (src[i] === '-') break;
        advance();
      }
      tokens.push({ kind: 'ident', value: src.slice(start, i), line: startLine, col: startCol });
      continue;
    }

    // Single-char punctuation
    const punctMap: Record<string, TokKind> = {
      '(': 'lparen',
      ')': 'rparen',
      '[': 'lbracket',
      ']': 'rbracket',
      '{': 'lbrace',
      '}': 'rbrace',
      ',': 'comma',
      ':': 'colon',
      '=': 'equals',
    };
    const pKind = punctMap[ch];
    if (pKind) {
      tokens.push({ kind: pKind, value: ch, line, col });
      advance();
      continue;
    }

    tokens.push({ kind: 'unknown', value: ch, line, col });
    advance();
  }

  tokens.push({ kind: 'eof', value: '', line, col });
  return { tokens };
}

// ============================================================
// Recursive-descent AST & evaluator
// ============================================================

interface AstCallArg {
  name?: string;
  expr: AstExpr;
}

type AstExpr =
  | { kind: 'literal'; value: string | number | boolean | null }
  | { kind: 'ref'; name: string; line: number }
  | { kind: 'array'; items: AstExpr[] }
  | { kind: 'object'; entries: Array<[string, AstExpr]> }
  | { kind: 'call'; name: string; args: AstCallArg[]; line: number };

const COMPONENT_PARAMS: Record<string, readonly string[]> = {
  Stack: ['children'],
  Row: ['children'],
  Card: ['title', 'children'],
  Tabs: ['tabs'],
  Tab: ['label', 'children'],
  Details: ['title', 'children'],
  Text: ['markdown'],
  Badge: ['label', 'tone'],
  Callout: ['markdown', 'tone', 'title'],
  KeyValue: ['items'],
  Table: ['columns', 'rows'],
  Stat: ['label', 'value', 'delta', 'tone'],
  Progress: ['label', 'value', 'max'],
  Steps: ['items', 'direction'],
  BarChart: ['labels', 'series', 'unit', 'whole'],
  LineChart: ['labels', 'series', 'unit'],
  Series: ['name', 'values'],
  Choice: ['name', 'options', 'label', 'multiple'],
  Input: ['name', 'label', 'placeholder', 'multiline'],
  Slider: ['name', 'min', 'max', 'label', 'step', 'value', 'unit'],
  DateInput: ['name', 'label', 'time', 'value'],
  Button: ['label', 'variant', 'value'],
};

const COMPONENT_PARAM_ALIASES: Record<string, Record<string, number>> = {
  Tabs: { children: 0 },
  Tab: { title: 0 },
  Details: { label: 0 },
  Text: { text: 0, content: 0 },
  Badge: { text: 0 },
  Callout: { text: 0, content: 0 },
  Stat: { title: 0 },
  Progress: { title: 0 },
  Series: { label: 0 },
  Button: { text: 0 },
};

const KNOWN_COMPONENTS = new Set(Object.keys(COMPONENT_PARAMS));

function lookupParamIndex(componentName: string, paramName: string): number {
  const schema = COMPONENT_PARAMS[componentName];
  if (!schema) return -1;
  const direct = schema.indexOf(paramName);
  if (direct >= 0) return direct;
  const alias = COMPONENT_PARAM_ALIASES[componentName]?.[paramName];
  return alias !== undefined ? alias : -1;
}

class OpenUiParser {
  private readonly tokens: Tok[];
  private pos = 0;
  readonly errors: string[] = [];

  constructor(tokens: Tok[]) {
    this.tokens = tokens;
  }

  private peek(offset = 0): Tok {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
  }

  private consume(): Tok {
    const tok = this.peek();
    if (this.pos < this.tokens.length - 1) this.pos += 1;
    return tok;
  }

  private skipNewlines(): void {
    while (this.peek().kind === 'newline') {
      this.consume();
    }
  }

  parseProgram(streaming = false): Map<string, AstExpr> {
    const statements = new Map<string, AstExpr>();

    while (this.peek().kind !== 'eof') {
      this.skipNewlines();
      if (this.peek().kind === 'eof') break;

      const errCountBefore = this.errors.length;
      const nameTok = this.peek();
      if (nameTok.kind === 'unknown') {
        this.errors.push(`Unexpected character "${nameTok.value}" at line ${nameTok.line}:${nameTok.col}`);
        while (this.peek().kind !== 'newline' && this.peek().kind !== 'eof') this.consume();
        continue;
      }
      if (nameTok.kind !== 'ident') {
        this.errors.push(`Expected statement identifier at line ${nameTok.line}:${nameTok.col}, got "${nameTok.value || nameTok.kind}"`);
        // Skip to next newline
        while (this.peek().kind !== 'newline' && this.peek().kind !== 'eof') this.consume();
        continue;
      }

      if (nameTok.value.startsWith('$') || nameTok.value === 'query' || nameTok.value === 'mutation') {
        this.errors.push(`State, queries and mutations are not supported ("${nameTok.value}" at line ${nameTok.line})`);
        while (this.peek().kind !== 'newline' && this.peek().kind !== 'eof') this.consume();
        continue;
      }

      this.consume(); // ident
      const eqTok = this.peek();
      if (eqTok.kind !== 'equals') {
        this.errors.push(`Expected "=" after "${nameTok.value}" at line ${nameTok.line}:${nameTok.col}`);
        while (this.peek().kind !== 'newline' && this.peek().kind !== 'eof') this.consume();
        continue;
      }
      this.consume(); // '='
      this.skipNewlines();

      const expr = this.parseExpr();

      // After statement, consume optional trailing newlines
      if (this.peek().kind !== 'newline' && this.peek().kind !== 'eof') {
        const stray = this.peek();
        this.errors.push(`Unexpected token "${stray.value}" after statement "${nameTok.value}" at line ${stray.line}:${stray.col}`);
        while (this.peek().kind !== 'newline' && this.peek().kind !== 'eof') this.consume();
      }

      if (expr && (!streaming || this.errors.length === errCountBefore)) {
        statements.set(nameTok.value, expr);
      }
    }

    return statements;
  }

  private parseExpr(): AstExpr | null {
    const tok = this.peek();

    if (tok.kind === 'string') {
      this.consume();
      if (tok.unterminated) {
        this.errors.push(`Unterminated string literal at line ${tok.line}:${tok.col}`);
      }
      return { kind: 'literal', value: tok.value };
    }

    if (tok.kind === 'unknown') {
      this.consume();
      this.errors.push(`Unexpected character "${tok.value}" at line ${tok.line}:${tok.col}`);
      return null;
    }

    if (tok.kind === 'number') {
      this.consume();
      const num = Number(tok.value);
      if (!Number.isFinite(num)) {
        this.errors.push(`Invalid number "${tok.value}" at line ${tok.line}`);
        return { kind: 'literal', value: 0 };
      }
      return { kind: 'literal', value: num };
    }

    if (tok.kind === 'lbracket') {
      return this.parseArray();
    }

    if (tok.kind === 'lbrace') {
      return this.parseObject();
    }

    if (tok.kind === 'ident') {
      this.consume();
      if (tok.value === 'true') return { kind: 'literal', value: true };
      if (tok.value === 'false') return { kind: 'literal', value: false };
      if (tok.value === 'null') return { kind: 'literal', value: null };

      // Check for call: Ident(...)
      // Allow optional whitespace/newlines only if '(' is next
      if (this.peek().kind === 'lparen') {
        return this.parseCall(tok.value, tok.line);
      }

      return { kind: 'ref', name: tok.value, line: tok.line };
    }

    this.errors.push(`Unexpected token "${tok.value || tok.kind}" at line ${tok.line}:${tok.col}`);
    return null;
  }

  private parseCall(name: string, line: number): AstExpr {
    this.consume(); // '('
    const args: AstCallArg[] = [];
    this.skipNewlines();

    while (this.peek().kind !== 'rparen' && this.peek().kind !== 'eof') {
      let argName: string | undefined;
      if (
        this.peek().kind === 'ident' &&
        (this.peek(1).kind === 'colon' || this.peek(1).kind === 'equals')
      ) {
        argName = this.consume().value;
        this.consume(); // ':' or '='
        this.skipNewlines();
      }

      const arg = this.parseExpr();
      if (arg) {
        args.push(argName !== undefined ? { name: argName, expr: arg } : { expr: arg });
      } else {
        // Recover to comma or rparen
        while (
          this.peek().kind !== 'comma' &&
          this.peek().kind !== 'rparen' &&
          this.peek().kind !== 'eof'
        ) {
          this.consume();
        }
      }

      this.skipNewlines();
      if (this.peek().kind === 'comma') {
        this.consume();
        this.skipNewlines();
      } else {
        break;
      }
    }

    this.skipNewlines();
    if (this.peek().kind === 'rparen') {
      this.consume();
    } else {
      this.errors.push(`Unclosed "(" for ${name} starting at line ${line}`);
    }

    return { kind: 'call', name, args, line };
  }

  private parseArray(): AstExpr {
    const open = this.consume(); // '['
    const items: AstExpr[] = [];
    this.skipNewlines();

    while (this.peek().kind !== 'rbracket' && this.peek().kind !== 'eof') {
      const item = this.parseExpr();
      if (item) {
        items.push(item);
      } else {
        while (
          this.peek().kind !== 'comma' &&
          this.peek().kind !== 'rbracket' &&
          this.peek().kind !== 'eof'
        ) {
          this.consume();
        }
      }

      this.skipNewlines();
      if (this.peek().kind === 'comma') {
        this.consume();
        this.skipNewlines();
      } else {
        break;
      }
    }

    this.skipNewlines();
    if (this.peek().kind === 'rbracket') {
      this.consume();
    } else {
      this.errors.push(`Unclosed "[" starting at line ${open.line}:${open.col}`);
    }

    return { kind: 'array', items };
  }

  private parseObject(): AstExpr {
    const open = this.consume(); // '{'
    const entries: Array<[string, AstExpr]> = [];
    this.skipNewlines();

    while (this.peek().kind !== 'rbrace' && this.peek().kind !== 'eof') {
      const keyTok = this.peek();
      if (keyTok.kind !== 'ident' && keyTok.kind !== 'string') {
        this.errors.push(`Expected object key at line ${keyTok.line}:${keyTok.col}`);
        while (
          this.peek().kind !== 'comma' &&
          this.peek().kind !== 'rbrace' &&
          this.peek().kind !== 'eof'
        ) {
          this.consume();
        }
        if (this.peek().kind === 'comma') {
          this.consume();
          this.skipNewlines();
          continue;
        }
        break;
      }

      const key = this.consume().value;
      this.skipNewlines();

      if (this.peek().kind !== 'colon') {
        this.errors.push(`Expected ":" after object key "${key}" at line ${keyTok.line}:${keyTok.col}`);
        while (
          this.peek().kind !== 'comma' &&
          this.peek().kind !== 'rbrace' &&
          this.peek().kind !== 'eof'
        ) {
          this.consume();
        }
        if (this.peek().kind === 'comma') {
          this.consume();
          this.skipNewlines();
          continue;
        }
        break;
      }
      this.consume(); // ':'
      this.skipNewlines();

      const val = this.parseExpr();
      if (val) {
        entries.push([key, val]);
      }

      this.skipNewlines();
      if (this.peek().kind === 'comma') {
        this.consume();
        this.skipNewlines();
      } else {
        break;
      }
    }

    this.skipNewlines();
    if (this.peek().kind === 'rbrace') {
      this.consume();
    } else {
      this.errors.push(`Unclosed "{" starting at line ${open.line}:${open.col}`);
    }

    return { kind: 'object', entries };
  }
}

function resolveExpr(
  expr: AstExpr,
  statements: Map<string, AstExpr>,
  visiting: Set<string>,
  usedNames: Set<string>,
  errors: string[],
  dropped: string[],
  streaming = false
): UiValue {
  switch (expr.kind) {
    case 'literal':
      return expr.value;

    case 'ref': {
      if (visiting.has(expr.name)) {
        errors.push(`Circular variable reference "${expr.name}" at line ${expr.line}`);
        return null;
      }
      const target = statements.get(expr.name);
      if (!target) {
        // Models write these for an argument they leave out.
        if (expr.name === 'undefined' || expr.name === 'None') return null;
        if (!streaming) {
          errors.push(`Undefined name: ${expr.name}`);
        }
        return null;
      }
      usedNames.add(expr.name);
      visiting.add(expr.name);
      const resolved = resolveExpr(target, statements, visiting, usedNames, errors, dropped, streaming);
      visiting.delete(expr.name);
      return resolved;
    }

    case 'array':
      return expr.items.map((item) => resolveExpr(item, statements, visiting, usedNames, errors, dropped, streaming));

    case 'object': {
      const obj: { [k: string]: UiValue } = {};
      for (const [k, v] of expr.entries) {
        obj[k] = resolveExpr(v, statements, visiting, usedNames, errors, dropped, streaming);
      }
      return obj;
    }

    case 'call': {
      const args: UiValue[] = [];
      let positionalIdx = 0;
      for (const arg of expr.args) {
        const val = resolveExpr(arg.expr, statements, visiting, usedNames, errors, dropped, streaming);
        if (arg.name === undefined) {
          while (args.length < positionalIdx) args.push(null);
          args[positionalIdx] = val;
          positionalIdx += 1;
        } else {
          const idx = lookupParamIndex(expr.name, arg.name);
          if (idx >= 0) {
            while (args.length <= idx) args.push(null);
            args[idx] = val;
          }
        }
      }
      if (!KNOWN_COMPONENTS.has(expr.name)) {
        dropped.push(`Unknown component "${expr.name}" at line ${expr.line}`);
      }
      return {
        type: 'element',
        typeName: expr.name,
        args,
      };
    }
  }
}

function hasRenderableContent(node: UiElementNode): boolean {
  switch (node.typeName) {
    case 'Stack':
    case 'Row':
      return (
        Array.isArray(node.args[0]) &&
        node.args[0].some((child) => isUiElementNode(child) && hasRenderableContent(child))
      );
    case 'Card':
    case 'Details':
      return (
        (typeof node.args[0] === 'string' && node.args[0].trim().length > 0) ||
        (Array.isArray(node.args[1]) &&
          node.args[1].some((child) => isUiElementNode(child) && hasRenderableContent(child)))
      );
    case 'Tabs':
      return (
        Array.isArray(node.args[0]) &&
        node.args[0].some((child) => isUiElementNode(child) && child.typeName === 'Tab')
      );
    case 'BarChart':
    case 'LineChart':
      return (
        Array.isArray(node.args[1]) &&
        node.args[1].some((child) => isUiElementNode(child) && child.typeName === 'Series')
      );
    default:
      return KNOWN_COMPONENTS.has(node.typeName);
  }
}

export function parseOpenUiLang(
  source: string,
  opts?: { streaming?: boolean },
): OpenUiParseResult {
  const streaming = Boolean(opts?.streaming);
  const trimmed = source.trim();
  if (!trimmed) {
    return streaming
      ? { kind: 'streaming', root: null }
      : { kind: 'invalid', errors: ['The UI block is empty'] };
  }

  const { tokens } = tokenizeOpenUi(trimmed);
  const parser = new OpenUiParser(tokens);
  const statements = parser.parseProgram(streaming);

  if (!streaming && parser.errors.length > 0) {
    return { kind: 'invalid', errors: parser.errors };
  }

  const rootExpr = statements.get('root');
  if (!rootExpr) {
    return streaming
      ? { kind: 'streaming', root: null }
      : { kind: 'invalid', errors: ['The block needs root = Stack([...])'] };
  }

  const resolveErrors: string[] = [];
  const dropped: string[] = [];
  const usedNames = new Set<string>(['root']);
  const visiting = new Set<string>(['root']);

  const rootValue = resolveExpr(
    rootExpr,
    statements,
    visiting,
    usedNames,
    resolveErrors,
    dropped,
    streaming,
  );

  if (!streaming && resolveErrors.length > 0) {
    return { kind: 'invalid', errors: resolveErrors };
  }

  if (!isUiElementNode(rootValue) || rootValue.typeName !== 'Stack') {
    return streaming
      ? { kind: 'streaming', root: null }
      : { kind: 'invalid', errors: ['The root statement must be root = Stack([...])'] };
  }

  if (streaming) {
    return {
      kind: 'streaming',
      root: hasRenderableContent(rootValue) ? rootValue : null,
    };
  }

  return {
    kind: 'ready',
    root: rootValue,
    dropped,
  };
}
