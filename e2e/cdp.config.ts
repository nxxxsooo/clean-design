import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export function defineUiConfig(visual: boolean) {
  const maxWorkers = Number(process.env.OD_CDP_WORKERS ?? (visual ? 3 : 2));
  if (!Number.isInteger(maxWorkers) || maxWorkers < 1) {
    throw new Error('OD_CDP_WORKERS must be a positive integer');
  }
  return defineConfig({
    resolve: { alias: { '@': fileURLToPath(new URL('./lib', import.meta.url)) } },
    test: {
      pool: 'forks',
      isolate: false,
      include: [visual ? 'ui/visual-*.test.ts' : 'ui/*.test.ts'],
      exclude: visual ? [] : ['ui/visual-*.test.ts'],
      setupFiles: ['./lib/cdp/setup.ts'],
      env: { OD_CDP_VISUAL: visual ? '1' : '0' },
      testTimeout: Number(process.env.OD_CDP_TIMEOUT) || (visual ? 240_000 : 45_000),
      hookTimeout: process.env.CI ? 300_000 : 120_000,
      maxWorkers,
      retry: process.env.CI && !visual ? 1 : 0,
      reporters: visual ? ['default', 'json'] : ['default', 'json', 'junit'],
      outputFile: visual ? { json: 'ui/reports/visual-results.json' } : {
        json: 'ui/reports/results.json', junit: 'ui/reports/junit.xml',
      },
    },
  });
}

export default defineUiConfig(false);
