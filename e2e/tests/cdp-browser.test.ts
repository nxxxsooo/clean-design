import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from 'vitest';
import { newTestPage } from '@/cdp/browser';
import { launchChrome } from '@/cdp/chrome';

test('isolates a browser test and handles a frame, route fallback, and download', async () => {
  const server = createServer((request, response) => {
    if (request.url === '/frame') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<h1>Frame heading</h1>');
      return;
    }
    if (request.url === '/report') {
      response.writeHead(200, { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="report.json"' });
      response.end('{}');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<iframe id="unused" hidden></iframe><iframe id="active" src="/frame"></iframe>
      <div contenteditable id="title">Original title</div>
      <span class="badge">Shipped</span><span class="badge">Interrupted</span>
      <input type="file" id="file" hidden><div id="attached" style="display: contents"></div>
      <script>document.querySelector('#file').onchange = ({ target }) => {
        document.querySelector('#attached').textContent = target.files[0].name;
      };</script><a href="/report">Download report</a>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server has no TCP address');
  const baseURL = `http://127.0.0.1:${address.port}`;

  try {
    const browser = await launchChrome();
    try {
      const page = await newTestPage(browser, baseURL);
      try {
        const report = await page.request.get('/report');
        expect(await report.text()).toBe('{}');
        expect(await report.json()).toEqual({});
        await page.route('**/frame', (route) => route.fulfill({ contentType: 'text/html', body: '<h1>Mocked frame heading</h1>' }));
        await page.route('**/frame', (route) => route.fallback());
        await page.goto('/');
        await expect(page.frameLocator('#unused:visible, #active:visible').getByRole('heading', { name: 'Mocked frame heading' }))
          .toBeVisible();
        await page.waitForSelector('.badge');
        await expect(page.locator('.badge').getByText('Shipped', { exact: true })).toBeVisible();
        await page.locator('#title').press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
        expect(await page.evaluate(() => getSelection()?.toString())).toBe('Original title');
        await page.locator('#file').setInputFiles({ name: 'input.fig', mimeType: 'application/octet-stream', buffer: Buffer.from('fixture') });
        await expect(page.locator('#attached')).toBeVisible();
        await expect(page.locator('#attached')).toHaveText('input.fig');
        let upload: string | null = null;
        await page.route('**/upload', async (route) => {
          upload = route.request().postData();
          await route.fulfill({ status: 200, body: 'ok' });
        });
        await page.evaluate(async () => {
          const body = new FormData();
          body.set('file', new File(['fixture content'], 'input.fig'));
          body.set('note', 'keep the original hierarchy');
          const response = await fetch('/upload', { method: 'POST', body });
          await response.text();
        });
        expect(upload).toContain('filename="input.fig"');
        expect(upload).toContain('keep the original hierarchy');
        await page.evaluate(() => localStorage.setItem('private', 'first test'));
        const downloaded = page.waitForEvent('download', { timeout: 5000 });
        await page.getByRole('link', { name: 'Download report' }).click();
        expect((await downloaded).suggestedFilename()).toBe('report.json');
        page.assertNoRouteErrors();
      } finally {
        await page.close();
      }

      const fresh = await newTestPage(browser, baseURL);
      try {
        await fresh.goto('/');
        expect(await fresh.evaluate(() => localStorage.getItem('private'))).toBeNull();
      } finally {
        await fresh.close();
      }
    } finally {
      await browser.close();
    }
  } finally {
    server.close();
  }
}, 30_000);
