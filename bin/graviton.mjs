#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

function readVersion() {
  try {
    const raw = fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8');
    const pkg = JSON.parse(raw);
    if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {
    // Fall through
  }
  return '0.0.0';
}

function printHelp() {
  console.log(`Graviton v${readVersion()} — Antigravity WebUI (agy)

Usage:
  graviton [options]

Options:
  --port <number>         Server port (default: 3456)
  --host <address>        Bind host (default: 127.0.0.1)
  --dir <path>            Default workspace directory (default: cwd)
  --data-dir <path>       Data & session directory (default: ~/.graviton)
  --agy-bin <path>            Path or name of agy executable (default: agy)
  --claude-bin <path>         Path or name of claude executable (default: claude)
  --ui-password <secret>      Optional WebUI access password (prefer GRAVITON_PASSWORD or --ui-password-file)
  --ui-password-file <path>   Read WebUI access password from a file
  -v, --version               Print Graviton version and exit
  -h, --help                  Show this help message
`);
}

function parseArgs(argv) {
  const args = argv.slice(2);

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];

    if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    }

    if (arg === '--version' || arg === '-v') {
      console.log(`graviton v${readVersion()}`);
      process.exit(0);
    }

    const eqIdx = arg.indexOf('=');
    const flag = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
    let value = eqIdx !== -1 ? arg.slice(eqIdx + 1) : undefined;

    const readNextValue = () => {
      if (value !== undefined) return value;
      if (i + 1 >= args.length) {
        console.error(`Missing value for ${flag}`);
        process.exit(1);
      }
      i += 1;
      return args[i];
    };

    switch (flag) {
      case '--port':
        process.env.GRAVITON_PORT = readNextValue();
        break;
      case '--host':
        process.env.GRAVITON_HOST = readNextValue();
        break;
      case '--dir':
        process.env.GRAVITON_CWD = path.resolve(readNextValue());
        break;
      case '--data-dir':
        process.env.GRAVITON_DATA_DIR = path.resolve(readNextValue());
        break;
      case '--driver':
        // ACP is the only backend now; accept the old flag so existing launch scripts keep working.
        readNextValue();
        console.warn('Warning: --driver is no longer used (Graviton always uses agy acp) and was ignored.');
        break;
      case '--agy-bin':
        process.env.GRAVITON_AGY_BIN = readNextValue();
        break;
      case '--claude-bin':
        process.env.GRAVITON_CLAUDE_BIN = readNextValue();
        break;
      case '--ui-password':
        console.warn(
          'Warning: --ui-password exposes the secret in process listings and shell history. Prefer GRAVITON_PASSWORD or --ui-password-file.',
        );
        process.env.GRAVITON_PASSWORD = readNextValue();
        break;
      case '--ui-password-file':
        process.env.GRAVITON_PASSWORD_FILE = path.resolve(readNextValue());
        break;
      default:
        console.error(`Unknown option: ${arg}`);
        printHelp();
        process.exit(1);
    }
  }
}

parseArgs(process.argv);

const webDistDir = path.join(rootDir, 'packages', 'web', 'dist');
if (!process.env.GRAVITON_STATIC_DIR && fs.existsSync(webDistDir)) {
  process.env.GRAVITON_STATIC_DIR = webDistDir;
}

const serverEntry = path.join(rootDir, 'packages', 'server', 'dist', 'index.js');
if (!fs.existsSync(serverEntry)) {
  console.error(
    `Server build not found at ${serverEntry}. Run "npm run build" in ${rootDir} first.`,
  );
  process.exit(1);
}

const { startServer } = await import(pathToFileURL(serverEntry).href);
await startServer();
