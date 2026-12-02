import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test as base } from 'vitest';
import { newTestPage } from './browser.ts';
import { launchChrome } from './chrome.ts';
import { createToolsDevSuite, e2eWorkspaceRoot } from '../tools-dev/runtime.ts';

export { expect } from './expect.ts';

export const test = base
  .extend('toolsDev', { scope: 'worker' }, async ({}, { onCleanup }) => {
    const name = (process.env.OD_E2E_NAMESPACE ?? 'cdp').replace(/[^A-Za-z0-9._-]+/g, '-');
    const namespace = `${name}-${process.pid}`;
    const root = join(e2eWorkspaceRoot(), '.tmp', 'e2e', namespace);
    const scratchDir = join(root, 'scratch');
    const suite = createToolsDevSuite({
      codexHomeDir: join(scratchDir, 'codex-home'),
      dataDir: join(scratchDir, 'data'),
      namespace,
      root,
      toolsDevRoot: join(scratchDir, 'tools-dev'),
    });
    let failed = true;
    onCleanup(async () => {
      await suite.stopWeb();
      if (!failed) await rm(root, { force: true, recursive: true });
    });
    await mkdir(scratchDir, { recursive: true });
    // Server mode lets Next dev serve arbitrary project links and reloads.
    await suite.startWeb({ OD_WEB_OUTPUT_MODE: 'server' });
    const response = await fetch(suite.url.web('/'));
    if (!response.ok) throw new Error(`UI web warmup failed with ${response.status} ${response.statusText}`);
    await response.arrayBuffer();
    failed = false;
    return Object.assign(suite, { markFailed: () => { failed = true; } });
  })
  .extend('chrome', { scope: 'worker' }, async ({}, { onCleanup }) => {
    const browser = await launchChrome();
    onCleanup(() => browser.close());
    return browser;
  })
  .extend('baseURL', async ({ toolsDev }) => toolsDev.url.web())
  .extend('page', async ({ toolsDev, baseURL, chrome, task }, { onCleanup }) => {
    const visual = process.env.OD_CDP_VISUAL === '1';
    const page = await newTestPage(chrome, baseURL, visual ? { width: 1440, height: 900 } : undefined);
    async function captureFailure() {
      toolsDev.markFailed();
      const out = join('ui', 'reports', visual ? 'visual-test-results' : 'test-results', task.id);
      await mkdir(out, { recursive: true });
      await writeFile(join(out, 'tools-dev-runtime.json'), JSON.stringify({
        errors: task.result?.errors,
        dataDir: toolsDev.dataDir,
        daemonPort: toolsDev.daemonPort,
        daemonUrl: toolsDev.daemonUrl,
        namespace: toolsDev.namespace,
        root: toolsDev.root,
        toolsDevRoot: toolsDev.toolsDevRoot,
        webPort: toolsDev.webPort,
        webUrl: toolsDev.webUrl,
      }, null, 2));
      if (!visual) {
        await page.screenshot({ path: join(out, 'failure.png') }).catch((error) => {
          console.warn('Could not capture the failed browser page:', error);
        });
        await writeFile(join(out, 'page.txt'), await page.chrome.evaluate(() => document.body?.innerText ?? '').catch(String));
      }
    }
    onCleanup(async () => {
      try {
        page.assertNoRouteErrors();
        if (task.result?.state === 'fail') await captureFailure();
      } catch (error) {
        await captureFailure();
        throw error;
      } finally {
        await page.close();
      }
    });
    return page;
  });
