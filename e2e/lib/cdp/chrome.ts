import puppeteer from 'puppeteer-core';

// puppeteer-core never provisions a browser. The private pipe and Puppeteer's
// disposable profile isolate each launch from any signed-in browser.
export function launchChrome() {
  return puppeteer.launch({
    executablePath: process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : '/usr/bin/google-chrome',
    headless: true,
    pipe: true,
    args: ['--lang=en-US'],
  });
}
