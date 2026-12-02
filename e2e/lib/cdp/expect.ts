import { expect as vitestExpect } from 'vitest';
import { Locator } from './locator.ts';
import type { Page } from './browser.ts';

type Text = string | RegExp;
type Options = { timeout?: number };
type Result = { pass: boolean; message: () => string };

function normalize(value: string) { return value.replace(/\s+/g, ' ').trim(); }
function matches(value: string | null | undefined, expected: Text, substring = false) {
  if (value == null) return false;
  if (expected instanceof RegExp) return new RegExp(expected.source, expected.flags).test(value);
  return substring ? normalize(value).includes(normalize(expected)) : normalize(value) === normalize(expected);
}

async function matching<T>(
  isNot: boolean | undefined, read: () => T | Promise<T>, check: (value: T) => boolean,
  expected: unknown, description: string, { timeout = 10_000 }: Options = {},
): Promise<Result> {
  const end = Date.now() + timeout;
  const negated = Boolean(isNot);
  let actual: T | undefined;
  let lastError: unknown;
  let pass = negated;
  do {
    try {
      actual = await read();
      pass = check(actual);
      lastError = undefined;
      if (pass !== negated) break;
    } catch (error) {
      lastError = error;
      pass = negated;
    }
    if (Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < end);
  return { pass, message: () => `${description}: expected ${negated ? 'not ' : ''}${String(expected)}, got ${
    lastError instanceof Error ? lastError.message : JSON.stringify(actual)}` };
}

interface BrowserMatchers {
  toBeVisible(options?: Options): Promise<void>;
  toBeHidden(options?: Options): Promise<void>;
  toBeAttached(options?: Options): Promise<void>;
  toBeDisabled(options?: Options): Promise<void>;
  toBeEnabled(options?: Options): Promise<void>;
  toBeFocused(options?: Options): Promise<void>;
  toBeChecked(options?: Options & { checked?: boolean }): Promise<void>;
  toBeInViewport(options?: Options & { ratio?: number }): Promise<void>;
  toHaveCount(count: number, options?: Options): Promise<void>;
  toHaveText(value: Text, options?: Options & { useInnerText?: boolean }): Promise<void>;
  toBeEmpty(options?: Options): Promise<void>;
  toPass(options?: Options): Promise<void>;
  toContainText(value: Text, options?: Options & { useInnerText?: boolean }): Promise<void>;
  toHaveAttribute(key: string, value?: Text | Options, options?: Options): Promise<void>;
  toHaveClass(value: Text, options?: Options): Promise<void>;
  toHaveCSS(key: string, value: Text, options?: Options): Promise<void>;
  toHaveValue(value: Text, options?: Options): Promise<void>;
  toHaveURL(value: Text, options?: Options): Promise<void>;
  toHaveAccessibleName(value: Text, options?: Options): Promise<void>;
}
declare module 'vitest' {
  interface Matchers<T> extends BrowserMatchers {}
}

function readElement<T>(el: Locator, fn: (element: HTMLElement) => T) {
  return el.withElementOrNull((handle) => handle.evaluate(fn as (element: Element) => T));
}

function isDisabled(el: HTMLElement) {
  return el.matches(':disabled') || Boolean(el.closest('[aria-disabled="true"]'));
}
function elementText(el: Locator, inner: boolean) {
  return readElement(el, inner ? (node) => node.innerText : (node) => node.textContent);
}

vitestExpect.extend({
  toPass(action: () => Promise<void>, options?: Options) {
    return matching(this.isNot, async () => { await action(); return true; }, Boolean, 'pass', 'callback', options);
  },
  toBeEmpty(el: Locator, options?: Options) {
    return matching(this.isNot, () => readElement(el, (element) => {
      if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) return element.value === '';
      return (element.textContent ?? '').trim() === '';
    }), Boolean, 'empty', el.description, options);
  },
  toBeVisible(el: Locator, options?: Options) {
    return matching(this.isNot, () => el.isVisible(), Boolean, 'visible', el.description, options);
  },
  toBeHidden(el: Locator, options?: Options) {
    return matching(this.isNot, () => el.isHidden(), Boolean, 'hidden', el.description, options);
  },
  toBeAttached(el: Locator, options?: Options) {
    return matching(this.isNot, () => el.count(), (value) => value === 1, 'attached', el.description, options);
  },
  toBeDisabled(el: Locator, options?: Options) {
    return matching(this.isNot, () => readElement(el, isDisabled), (value) => value === true, 'disabled', el.description, options);
  },
  toBeEnabled(el: Locator, options?: Options) {
    return matching(this.isNot, () => readElement(el, isDisabled), (value) => value === false, 'enabled', el.description, options);
  },
  toBeFocused(el: Locator, options?: Options) {
    return matching(this.isNot, () => readElement(el, (element) => document.activeElement === element),
      Boolean, 'focused', el.description, options);
  },
  toBeChecked(el: Locator, options?: Options & { checked?: boolean }) {
    const expected = options?.checked ?? true;
    return matching(this.isNot, () => readElement(el, (element) =>
      element instanceof HTMLInputElement ? element.checked : element.getAttribute('aria-checked') === 'true'),
      (actual) => actual === expected, expected, el.description, options);
  },
  toBeInViewport(el: Locator, options?: Options & { ratio?: number }) {
    return matching(this.isNot, () => el.withElementOrNull((handle) =>
      handle.isIntersectingViewport({ threshold: options?.ratio ?? 0 })), Boolean, 'in viewport', el.description, options);
  },
  toHaveCount(el: Locator, count: number, options?: Options) {
    return matching(this.isNot, () => el.count(), (value) => value === count, count, el.description, options);
  },
  toHaveText(el: Locator, expected: Text, options?: Options & { useInnerText?: boolean }) {
    return matching(this.isNot, () => elementText(el, options?.useInnerText ?? false),
      (actual) => matches(actual, expected), expected, el.description, options);
  },
  toContainText(el: Locator, expected: Text, options?: Options & { useInnerText?: boolean }) {
    return matching(this.isNot, () => elementText(el, options?.useInnerText ?? false),
      (actual) => matches(actual, expected, true), expected, el.description, options);
  },
  toHaveAttribute(el: Locator, key: string, expected?: Text | Options, options?: Options) {
    const value = typeof expected === 'string' || expected instanceof RegExp ? expected : undefined;
    const config = value === undefined ? expected as Options | undefined : options;
    return matching(this.isNot, () => el.withElementOrNull((handle) =>
      handle.evaluate((element, name) => element.getAttribute(name), key)),
      (actual) => value === undefined ? actual !== null : matches(actual, value),
      `${key} ${String(value ?? 'present')}`, el.description, config);
  },
  toHaveClass(el: Locator, expected: Text, options?: Options) {
    return matching(this.isNot, () => readElement(el, (element) => element.getAttribute('class')),
      (actual) => matches(actual, expected), expected, el.description, options);
  },
  toHaveCSS(el: Locator, key: string, expected: Text, options?: Options) {
    return matching(this.isNot, () => el.withElementOrNull((handle) =>
      handle.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), key)),
      (actual) => matches(actual, expected), `${key}: ${String(expected)}`, el.description, options);
  },
  toHaveValue(el: Locator, expected: Text, options?: Options) {
    return matching(this.isNot, () => readElement(el, (element) => (element as HTMLInputElement).value),
      (actual) => matches(actual, expected), expected, el.description, options);
  },
  toHaveURL(page: Page, expected: Text, options?: Options) {
    return matching(this.isNot, () => page.url(), (actual) => matches(actual, expected), expected, 'page URL', options);
  },
  toHaveAccessibleName(el: Locator, expected: Text, options?: Options) {
    return matching(this.isNot, () => el.withElementOrNull(async (handle) =>
      (await el.chrome.accessibility.snapshot({ root: handle, interestingOnly: false }))?.name),
      (actual) => matches(actual, expected), expected, el.description, options);
  },
});

export const expect = vitestExpect;
