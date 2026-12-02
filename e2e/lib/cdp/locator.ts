import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ElementHandle, Frame, KeyInput, Page as ChromePage } from 'puppeteer-core';

type Text = string | RegExp;
type Match = string | { source: string; flags: string };
type State = 'attached' | 'detached' | 'visible' | 'hidden';
type At = { timeout?: number };
type Action = At & { force?: boolean };
type Query = {
  kind: 'css' | 'text' | 'label' | 'placeholder' | 'role' | 'attribute' | 'filter' | 'index' | 'union';
  value?: string;
  match?: Match | undefined;
  exact?: boolean | undefined;
  hidden?: boolean | undefined;
  level?: number | undefined;
  selected?: boolean | undefined;
  has?: Query[] | undefined;
  at?: number;
};
type Filter = { has?: Locator; hasText?: Text };
type RoleOptions = { name?: Text; exact?: boolean; includeHidden?: boolean; level?: number; selected?: boolean };

function matcher(value: Text): Match {
  return typeof value === 'string' ? value : { source: value.source, flags: value.flags };
}

export async function poll<T>(
  read: () => Promise<T>, accept: (value: T) => unknown, timeout = 10_000, description = 'condition',
): Promise<T> {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (accept(value)) return value;
    await delay(50);
  } while (Date.now() < end);
  throw new Error(`Timed out after ${timeout} ms waiting for ${description}`);
}

// Runs in the current frame. Keep the query plan serializable so that chained
// selectors and filters resolve together in one DOM snapshot.
function queryDom(plan: Query[], isVisible: (element: Element) => boolean): Element[] {
  const dom = (globalThis as unknown as { TestingLibraryDom: typeof import('@testing-library/dom') }).TestingLibraryDom;
  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
  const matches = (actual: string, expected: Match, exact = false) => {
    if (typeof expected !== 'string') return new RegExp(expected.source, expected.flags).test(normalize(actual));
    return exact ? normalize(actual) === normalize(expected)
      : normalize(actual).toLowerCase().includes(normalize(expected).toLowerCase());
  };
  const domMatch = (value: Match | undefined, exact?: boolean) =>
    value === undefined ? undefined : (actual: string) => matches(actual, value, exact);
  function search(steps: Query[], root: Document | Element): Element[] {
    let nodes: (Document | Element)[] = [root];
    for (const query of steps) {
      if (query.kind === 'union') {
        nodes = [...new Set([...nodes, ...search(query.has!, root)])];
        continue;
      }
      if (query.kind === 'index') {
        const node = nodes.at(query.at!);
        nodes = node ? [node] : [];
        continue;
      }
      if (query.kind === 'filter') {
        nodes = nodes.filter((node) =>
          (query.match === undefined || matches(node.textContent ?? '', query.match)) &&
          (query.has === undefined || search(query.has, node).length > 0));
        continue;
      }
      nodes = [...new Set(nodes.flatMap((node) => {
        const container = node as HTMLElement;
        const match = domMatch(query.match, query.exact);
        switch (query.kind) {
          case 'css': {
            const selector = query.value!;
            if (selector.includes(':visible')) {
              return selector.split(',').flatMap((part) => {
                const matches = Array.from(node.querySelectorAll(part.replace(':visible', '')));
                return part.includes(':visible') ? matches.filter(isVisible) : matches;
              });
            }
            const text = selector.match(/^(.*):text-is\((["'])(.*?)\2\)$/);
            if (text) {
              return Array.from(node.querySelectorAll(text[1]!)).filter((el) =>
                normalize(el.textContent ?? '') === text[3]);
            }
            return Array.from(node.querySelectorAll(selector));
          }
          case 'role':
            return dom.queryAllByRole(container, query.value!, {
              name: match, hidden: query.hidden, level: query.level, selected: query.selected,
            } as import('@testing-library/dom').ByRoleOptions);
          case 'text': {
            const descendants = Array.from(node.querySelectorAll('*'));
            if (node instanceof Element) descendants.unshift(node);
            const matching = descendants.filter((el) =>
              !el.matches('script, style, noscript') && match!(el.textContent ?? ''));
            const matchingSet = new Set(matching);
            return matching.filter((el) => !Array.from(el.children).some((child) => matchingSet.has(child)));
          }
          case 'label': return dom.queryAllByLabelText(container, match!);
          case 'placeholder': return dom.queryAllByPlaceholderText(container, match!);
          case 'attribute': {
            return Array.from(node.querySelectorAll(`[${query.value}]`))
              .filter((el) => match!(el.getAttribute(query.value!)!));
          }
          default: throw new Error(`Unknown locator step: ${query.kind}`);
        }
      }))];
    }
    return nodes as Element[];
  }
  return search(plan, document);
}

function visible(element: Element): boolean {
  const style = getComputedStyle(element);
  if (style.display === 'contents') {
    return Array.from(element.childNodes).some((node) => {
      if (node instanceof Element) return visible(node);
      if (node.nodeType !== Node.TEXT_NODE || style.visibility !== 'visible') return false;
      const range = document.createRange();
      range.selectNode(node);
      const rect = range.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
  }
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 && style.visibility === 'visible';
}

function queryExpression(plan: Query[]) {
  return `(${queryDom})(${JSON.stringify(plan)}, (${visible}))`;
}

function isStaleTarget(error: unknown) {
  return error instanceof Error && /Node is detached|detached Frame|Execution context was destroyed|Cannot find context with specified id/.test(error.message);
}

export class LocatorScope {
  constructor(
    readonly chrome: ChromePage,
    readonly targetFrame: () => Promise<Frame | null>,
    readonly plan: Query[] = [],
  ) {}

  protected query(query: Query) {
    return new Locator(this.chrome, this.targetFrame, [...this.plan, query]);
  }

  locator(css: string, options?: Filter) {
    const result = this.query({ kind: 'css', value: css });
    return options ? result.filter(options) : result;
  }
  getByRole(role: string, options: RoleOptions = {}) {
    return this.query({
      kind: 'role', value: role,
      match: options.name === undefined ? undefined : matcher(options.name),
      exact: options.exact, hidden: options.includeHidden, level: options.level, selected: options.selected,
    });
  }
  getByText(text: Text, options: { exact?: boolean } = {}) {
    return this.query({ kind: 'text', match: matcher(text), exact: options.exact });
  }
  getByLabel(text: Text, options: { exact?: boolean } = {}) {
    return this.query({ kind: 'label', match: matcher(text), exact: options.exact });
  }
  getByPlaceholder(text: Text, options: { exact?: boolean } = {}) {
    return this.query({ kind: 'placeholder', match: matcher(text), exact: options.exact });
  }
  getByTestId(id: Text) {
    return this.query({ kind: 'attribute', value: 'data-testid', match: matcher(id), exact: true });
  }
  getByTitle(title: Text, options: { exact?: boolean } = {}) {
    return this.query({ kind: 'attribute', value: 'title', match: matcher(title), exact: options.exact });
  }
  frameLocator(selector: string) {
    return this.locator(selector).contentFrame();
  }
}

export class Locator extends LocatorScope {
  get description() { return JSON.stringify(this.plan); }
  filter({ has, hasText }: Filter) {
    return this.query({ kind: 'filter', has: has?.plan, match: hasText === undefined ? undefined : matcher(hasText) });
  }
  first() { return this.nth(0); }
  last() { return this.nth(-1); }
  nth(at: number) { return this.query({ kind: 'index', at }); }
  or(other: Locator) { return this.query({ kind: 'union', has: other.plan }); }
  contentFrame() {
    return new LocatorScope(this.chrome, async () => this.withElementOrNull((el) => el.contentFrame()));
  }
  async count(): Promise<number> {
    const frame = await this.targetFrame();
    if (!frame) return 0;
    return frame.evaluate(`${queryExpression(this.plan)}.length`) as Promise<number>;
  }

  async withElementOrNull<T>(read: (el: ElementHandle<Element>) => Promise<T>): Promise<T | null> {
    try {
      const frame = await this.targetFrame();
      if (!frame) return null;
      const handle = await frame.evaluateHandle(`(() => {
        const results = ${queryExpression(this.plan)};
        if (results.length > 1) throw new Error("Locator matched " + results.length + " elements");
        return results[0] ?? null;
      })()`);
      const el = handle.asElement();
      try {
        return el ? await read(el as ElementHandle<Element>) : null;
      } finally {
        await handle.dispose();
      }
    } catch (error) {
      if (isStaleTarget(error)) return null;
      throw error;
    }
  }
  async isVisible(_options?: At) { return (await this.withElementOrNull((el) => el.evaluate(visible))) ?? false; }
  async isHidden() { return !(await this.isVisible()); }
  async waitFor({ state = 'visible', timeout }: At & { state?: State } = {}) {
    await poll(async () => {
      if (state === 'attached') return (await this.count()) === 1;
      if (state === 'detached') return (await this.count()) === 0;
      return state === 'visible' ? this.isVisible() : this.isHidden();
    }, Boolean, timeout, `${state}: ${this.description}`);
  }
  private async act<T>(action: (el: ElementHandle<Element>) => Promise<T>, timeout?: number): Promise<T> {
    const result = await poll(() => this.withElementOrNull(async (el) => ({ value: await action(el) })),
      Boolean, timeout, this.description);
    return result!.value;
  }
  evaluate<T, E extends Element = HTMLElement>(fn: (el: E) => T | Promise<T>): Promise<T>;
  evaluate<T, A, E extends Element = HTMLElement>(fn: (el: E, arg: A) => T | Promise<T>, arg: A): Promise<T>;
  evaluate<T, A, E extends Element>(fn: (el: E, arg: A) => T | Promise<T>, arg?: A): Promise<T> {
    return this.act((el) => el.evaluate(fn as (target: Element, value: unknown) => T | Promise<T>, arg as unknown)) as Promise<T>;
  }
  async click({ force, timeout }: Action = {}, clickCount = 1) {
    await poll(() => this.withElementOrNull(async (el) => {
      if (!await el.evaluate(visible)) return false;
      if (!force) {
        await el.evaluate((target) => target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' }));
        const receivesClick = await el.evaluate((target) => {
          const rect = target.getBoundingClientRect();
          const left = Math.max(0, rect.left);
          const right = Math.min(innerWidth, rect.right);
          const top = Math.max(0, rect.top);
          const bottom = Math.min(innerHeight, rect.bottom);
          return left < right && top < bottom && !target.closest('[inert], [aria-disabled=true]') &&
            !target.matches(':disabled') && target.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
        });
        if (!receivesClick) return false;
      }
      try {
        await el.click({ count: clickCount });
      } catch (error) {
        // A layout change can remove the clickable box between hit-testing
        // and Puppeteer obtaining its click point. No input was sent.
        if (error instanceof Error && error.message === 'Node is either not clickable or not an Element') return false;
        throw error;
      }
      return true;
    }), Boolean, timeout, `clickable: ${this.description}`);
  }
  dblclick(options?: Action) { return this.click(options, 2); }
  async hover() {
    await this.waitFor();
    await this.act((el) => el.hover());
  }
  async fill(value: string, { timeout }: At = {}) {
    await this.act(async (el) => {
      await el.evaluate((target) => {
        const input = target as HTMLInputElement;
        input.focus();
        if (input.isContentEditable) {
          const selection = window.getSelection()!;
          selection.selectAllChildren(target);
        } else if (typeof input.select === 'function' && !['number', 'range', 'color'].includes(input.type)) {
          input.select();
        }
      });
      const usedSetter = await el.evaluate((target, text) => {
        const input = target as HTMLInputElement;
        if (!['number', 'range', 'color', 'date', 'time', 'datetime-local'].includes(input.type)) return false;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }, value);
      if (!usedSetter) {
        if (value === '') await this.chrome.keyboard.press('Backspace');
        else await this.chrome.keyboard.sendCharacter(value);
      }
    }, timeout);
  }
  async press(key: string) {
    await this.act((el) => el.focus());
    await pressKey(this.chrome, key);
  }
  async pressSequentially(text: string, options: { delay?: number } = {}) {
    await this.act((el) => el.type(text, options));
  }
  type(text: string, options?: { delay?: number }) { return this.pressSequentially(text, options); }
  async evaluateAll<T>(fn: (elements: HTMLElement[]) => T): Promise<T> {
    const frame = await this.targetFrame();
    if (!frame) return fn([]);
    return frame.evaluate(`(${fn})(${queryExpression(this.plan)})`) as Promise<T>;
  }
  async dispatchEvent(type: string, props: MouseEventInit = {}) {
    await this.evaluate((el, { type, props }) => {
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...props }));
    }, { type, props });
  }
  async uncheck() {
    if (await this.evaluate((el: HTMLInputElement) => el.checked)) await this.click();
    if (await this.evaluate((el: HTMLInputElement) => el.checked)) throw new Error('Input is still checked');
  }
  async focus() { await this.act((el) => el.focus()); }
  async blur() { await this.evaluate((el) => el.blur()); }
  async scrollIntoViewIfNeeded() { await this.act((el) => el.scrollIntoView()); }
  async boundingBox() { return this.withElementOrNull((el) => el.boundingBox()); }
  async textContent() { return this.evaluate((el) => el.textContent); }
  async innerText() { return this.evaluate((el) => el.innerText); }
  async inputValue() { return this.evaluate((el: HTMLInputElement) => el.value); }
  async getAttribute(name: string) { return this.evaluate((el, attribute) => el.getAttribute(attribute), name); }
  async selectOption(value: string) { return this.act((el) => el.select(value)); }
  async setInputFiles(input: string | { name: string; mimeType: string; buffer: Buffer }) {
    if (typeof input === 'string') {
      await this.act((el) => (el as ElementHandle<HTMLInputElement>).uploadFile(resolve(input)));
      return;
    }
    const { name, mimeType, buffer } = input;
    await this.evaluate((element: HTMLInputElement, file) => {
      const bytes = Uint8Array.from(atob(file.base64), (character) => character.charCodeAt(0));
      const files = new DataTransfer();
      files.items.add(new File([bytes], file.name, { type: file.mimeType }));
      element.files = files.files;
      element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
    }, { name, mimeType, base64: buffer.toString('base64') });
  }
}

export async function pressKey(page: ChromePage, chord: string) {
  const keys = chord.split('+');
  const last = keys.pop() as KeyInput;
  const selectionModifier = process.platform === 'darwin' ? 'Meta' : 'Control';
  const selectAll = last.toLowerCase() === 'a' && keys.length === 1 && keys[0] === selectionModifier;
  for (const key of keys) await page.keyboard.down(key as KeyInput);
  try {
    await page.keyboard.press(last, selectAll ? { commands: ['selectAll'] } : {});
  } finally {
    for (const key of keys.reverse()) await page.keyboard.up(key as KeyInput);
  }
}
