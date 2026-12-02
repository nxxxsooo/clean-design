import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const requireHere = createRequire(import.meta.url);
const requireFromRepo = createRequire(new URL('../../../../e2e/package.json', import.meta.url));

export async function launchChrome() {
  // Installed skills can be copied outside this repo. In that case, use the
  // workspace that invoked the script as the dependency resolution anchor.
  const requireFromProject = createRequire(resolve('package.json'));
  const puppeteer = resolveModule(requireHere) ?? resolveModule(requireFromRepo) ?? resolveModule(requireFromProject);
  if (!puppeteer) {
    throw new Error('Install puppeteer-core in the invoking project: npm install -D puppeteer-core');
  }
  return puppeteer.default.launch({
    executablePath: process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : '/usr/bin/google-chrome',
    headless: true,
    pipe: true,
  });
}

function resolveModule(require) {
  let file;
  try {
    file = require.resolve('puppeteer-core');
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return null;
  }
  return require(file);
}

export async function openPage(browser, width = 1440, height = 900, deviceScaleFactor = 1) {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor });
  return page;
}
