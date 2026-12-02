import type { Locator, Page } from '@/cdp/browser';

export function runErrorCard(page: Page): Locator {
  return page.locator('.run-error').last();
}
