import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Retains hashed files in `dist/assets/` across recent local rebuilds so open
 * browser tabs (desktop or mobile) never hit HTTP 404 when lazily opening a
 * panel/modal after a background rebuild.
 *
 * Also avoids `emptyOutDir: true` so `dist/index.html` and existing assets
 * remain servable with zero downtime while Vite compiles.
 */
function retainPreviousHashedAssets(maxGenerations = 6): Plugin {
  let outDir = '';
  let historyFile = '';
  let preExistingAssets: string[] = [];

  const readHistory = (): string[][] => {
    try {
      if (!existsSync(historyFile)) return [];
      const parsed = JSON.parse(readFileSync(historyFile, 'utf8'));
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (entry): entry is string[] =>
          Array.isArray(entry) && entry.every((item) => typeof item === 'string'),
      );
    } catch {
      return [];
    }
  };

  const listDirFiles = (dir: string): string[] => {
    try {
      if (!existsSync(dir)) return [];
      return readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isFile())
        .map((d) => d.name)
        .sort();
    } catch {
      return [];
    }
  };

  return {
    name: 'graviton-retain-previous-assets',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
      historyFile = path.resolve(config.root, 'node_modules/.cache/graviton-build-assets.json');
    },
    buildStart() {
      preExistingAssets = listDirFiles(path.join(outDir, 'assets'));
    },
    writeBundle(_options, bundle) {
      const assetsDir = path.join(outDir, 'assets');
      const currentAssets = Object.keys(bundle)
        .filter((fileName) => fileName.startsWith('assets/'))
        .map((fileName) => path.basename(fileName))
        .sort();

      if (currentAssets.length === 0) return;

      const cleanOnly = process.env.CI === 'true' || process.env.GRAVITON_CLEAN_DIST === '1';
      let generations: string[][];

      if (cleanOnly) {
        generations = [currentAssets];
      } else {
        generations = readHistory();
        const sameList = (a: string[] | undefined, b: string[]): boolean =>
          Boolean(a && a.length === b.length && a.every((v, i) => v === b[i]));

        // Seed history with whatever assets were already deployed before this plugin ran
        // (or if node_modules/.cache was cleared) so open tabs keep working immediately.
        if (preExistingAssets.length > 0 && !sameList(generations[0], preExistingAssets)) {
          const allTracked = new Set(generations.flat());
          if (preExistingAssets.some((f) => !allTracked.has(f))) {
            generations = [preExistingAssets, ...generations];
          }
        }

        if (!sameList(generations[0], currentAssets)) {
          generations = [currentAssets, ...generations];
        }
        generations = generations.slice(0, Math.max(1, maxGenerations));
      }

      const keep = new Set(generations.flat());
      for (const fileName of listDirFiles(assetsDir)) {
        if (!keep.has(fileName)) {
          try {
            unlinkSync(path.join(assetsDir, fileName));
          } catch {
            // Ignore concurrent/already-removed files
          }
        }
      }

      try {
        mkdirSync(path.dirname(historyFile), { recursive: true });
        writeFileSync(historyFile, JSON.stringify(generations, null, 2), 'utf8');
      } catch {
        // Non-fatal: dist/assets is already updated cleanly
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), retainPreviousHashedAssets()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3456',
      },
      '/ws': {
        target: 'ws://127.0.0.1:3456',
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react') || id.includes('node_modules/scheduler')) {
            return 'react-vendor';
          }
          if (id.includes('node_modules/lucide-react')) {
            return 'icons-vendor';
          }
          if (id.includes('/lib/openui/') || id.includes('/lib/markdown') || id.includes('/lib/syntax')) {
            return 'openui-engine';
          }
          return undefined;
        },
      },
    },
  },
});
