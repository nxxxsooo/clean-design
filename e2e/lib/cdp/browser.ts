import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  Browser, BrowserContext, CDPSession, EvaluateFunc, HTTPRequest, HTTPResponse, Page as ChromePage, ScreenshotOptions,
} from 'puppeteer-core';
import { LocatorScope, pressKey } from './locator.ts';

export type { Browser, Dialog } from 'puppeteer-core';
export { Locator } from './locator.ts';
export { expect } from './expect.ts';

const require = createRequire(import.meta.url);
let domQueries: Promise<string> | undefined;
const desktop = { width: 1280, height: 720 };
type Viewport = typeof desktop;
type RequestMatcher = string | RegExp | ((url: URL) => boolean);
type WaitOptions = { timeout?: number };
type Navigation = WaitOptions & { waitUntil?: 'load' | 'domcontentloaded' };
type Capture = ScreenshotOptions & {
  animations?: 'disabled';
  caret?: 'hide';
  clip?: ScreenshotOptions['clip'] & { scale?: number };
};

export class Request {
  constructor(readonly chrome: HTTPRequest, private readonly body = chrome.postData()) {}
  url() { return this.chrome.url(); }
  method() { return this.chrome.method(); }
  postData() { return this.body ?? null; }
  postDataJSON() { return JSON.parse(this.postData() ?? 'null'); }
  headers() { return this.chrome.headers(); }
}

async function readRequest(request: HTTPRequest) {
  const body = request.postData();
  // Chrome omits some multipart bodies from the request event payload.
  const data = body || (request.hasPostData() ? await request.fetchPostData() : undefined);
  return new Request(request, data);
}

export class Response {
  constructor(readonly chrome: HTTPResponse) {}
  url() { return this.chrome.url(); }
  status() { return this.chrome.status(); }
  ok() { return this.chrome.ok(); }
  headers() { return this.chrome.headers(); }
  request() { return new Request(this.chrome.request()); }
  text() { return this.chrome.text(); }
  json(): Promise<any> { return this.chrome.json(); }
  body() { return this.chrome.buffer(); }
}

class HttpResult {
  private bytes?: Promise<Buffer>;

  constructor(readonly raw: globalThis.Response) {}
  status() { return this.raw.status; }
  ok() { return this.raw.ok; }
  headers() { return Object.fromEntries(this.raw.headers); }
  async text() { return (await this.body()).toString('utf8'); }
  async json(): Promise<any> { return JSON.parse(await this.text()); }
  body() { return this.bytes ??= this.raw.arrayBuffer().then((bytes) => Buffer.from(bytes)); }
}

type HttpOptions = WaitOptions & {
  data?: unknown;
  headers?: Record<string, string>;
  multipart?: Record<string, string | number | boolean | {
    name: string; mimeType: string; buffer: Buffer;
  }>;
};

class HttpClient {
  constructor(readonly baseURL: string) {}
  get(path: string, options?: HttpOptions) { return this.send('GET', path, options); }
  post(path: string, options?: HttpOptions) { return this.send('POST', path, options); }
  put(path: string, options?: HttpOptions) { return this.send('PUT', path, options); }
  patch(path: string, options?: HttpOptions) { return this.send('PATCH', path, options); }
  delete(path: string, options?: HttpOptions) { return this.send('DELETE', path, options); }

  async send(method: string, path: string, { data, headers, multipart, timeout = 30_000 }: HttpOptions = {}) {
    const requestHeaders = new Headers(headers);
    let body: BodyInit | null = null;
    if (multipart) {
      const form = new FormData();
      for (const [key, value] of Object.entries(multipart)) {
        if (typeof value === 'object') form.append(key, new Blob([Uint8Array.from(value.buffer)], { type: value.mimeType }), value.name);
        else form.append(key, String(value));
      }
      body = form;
    } else if (typeof data === 'string' || Buffer.isBuffer(data)) {
      body = typeof data === 'string' ? data : Uint8Array.from(data);
    } else if (data !== undefined) {
      body = JSON.stringify(data);
      if (!requestHeaders.has('content-type')) requestHeaders.set('content-type', 'application/json');
    }
    return new HttpResult(await fetch(new URL(path, this.baseURL), {
      method, headers: requestHeaders, body, signal: AbortSignal.timeout(timeout),
    }));
  }
}

type Mock = {
  json?: unknown;
  status?: number;
  body?: string | Buffer;
  headers?: Record<string, string>;
  contentType?: string;
  response?: HttpResult;
  path?: string;
};
export class Route {
  constructor(readonly intercepted: HTTPRequest, readonly mockRequest: Request, readonly next: () => Promise<void>) {}
  request() { return this.mockRequest; }
  continue() { return this.intercepted.continue(); }
  fallback() { return this.next(); }
  abort(reason?: Parameters<HTTPRequest['abort']>[0]) { return this.intercepted.abort(reason); }
  async fetch() {
    const request = this.intercepted;
    const headers = { ...request.headers() };
    delete headers['content-length'];
    const result = await fetch(request.url(), {
      method: request.method(), headers, body: this.mockRequest.postData(),
      signal: AbortSignal.timeout(30_000),
    });
    return new HttpResult(result);
  }
  async fulfill(mock: Mock) {
    const responseHeaders = mock.response?.headers();
    if (responseHeaders) {
      delete responseHeaders['content-encoding'];
      delete responseHeaders['content-length'];
      delete responseHeaders['transfer-encoding'];
    }
    const headers = { ...responseHeaders, ...mock.headers };
    const body = mock.json !== undefined ? JSON.stringify(mock.json) :
      mock.body ?? (mock.path ? await readFile(mock.path) : await mock.response?.body());
    const contentType = mock.contentType ?? (mock.json !== undefined ? 'application/json' : undefined);
    await this.intercepted.respond({
      status: mock.status ?? mock.response?.status() ?? 200,
      ...(contentType === undefined ? {} : { contentType }),
      headers,
      ...(body === undefined ? {} : { body }),
    });
  }
}

function matchesUrl(pattern: RequestMatcher, url: string): boolean {
  if (typeof pattern === 'function') return pattern(new URL(url));
  if (pattern instanceof RegExp) return pattern.test(url);
  // URL globs include slashes in `**` and literal `?` in query strings.
  const expression = pattern.split(/(\*\*|\*|\{[^{}]+\})/g).map((piece) => {
    if (piece === '**') return '.*';
    if (piece === '*') return '[^/]*';
    if (piece.startsWith('{') && piece.endsWith('}')) {
      return `(?:${piece.slice(1, -1).split(',').map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`;
    }
    return piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('');
  return new RegExp(`^${expression}$`).test(url);
}

type RouteHandler = (route: Route) => void | Promise<void>;
type Download = { suggestedFilename(): string };

function armed<T>(promise: Promise<T>): Promise<T> {
  // Tests typically start a waiter before the triggering action. If the
  // action fails, fixture teardown must not report a second, unhandled error.
  void promise.catch(() => {});
  return promise;
}

function waitForBrowserEvent<T>(
  register: (listener: (value: T) => void) => void,
  unregister: (listener: (value: T) => void) => void,
  timeout: number,
  name: string,
) {
  return new Promise<T>((resolve, reject) => {
    const listener = (value: T) => {
      clearTimeout(timer);
      unregister(listener);
      resolve(value);
    };
    const timer = setTimeout(() => {
      unregister(listener);
      reject(new Error(`Timed out waiting for ${name}`));
    }, timeout).unref();
    register(listener);
  });
}

export class Page extends LocatorScope {
  readonly request: HttpClient;
  private readonly routes: { pattern: RequestMatcher; handler: RouteHandler }[] = [];
  private readonly requests = new Map<(request: Request) => void, (request: HTTPRequest) => void>();
  private interception?: Promise<void>;
  private routeError: unknown;

  constructor(
    chrome: ChromePage,
    readonly baseURL: string,
    readonly browserContext: BrowserContext,
    readonly client: CDPSession,
    private readonly downloadDir: string,
    private viewport: Viewport,
  ) {
    super(chrome, async () => chrome.mainFrame());
    this.request = new HttpClient(baseURL);
    chrome.on('request', (request) => {
      if (!this.interception || request.isInterceptResolutionHandled()) return;
      const routes = this.routes.filter(({ pattern }) => matchesUrl(pattern, request.url())).reverse();
      const run = async (index: number, mockRequest?: Request): Promise<void> => {
        const route = routes[index];
        if (route) {
          const payload = mockRequest ?? await readRequest(request);
          await route.handler(new Route(request, payload, () => run(index + 1, payload)));
        }
        else await request.continue();
      };
      void run(0).catch(async (error) => {
        if (this.chrome.isClosed()) return;
        this.routeError ??= error;
        if (!request.isInterceptResolutionHandled()) await request.abort().catch(() => {});
      });
    });
    chrome.on('dialog', (dialog) => {
      if (chrome.listenerCount('dialog') === 1) void dialog.dismiss().catch(() => {});
    });
  }

  assertNoRouteErrors() {
    if (this.routeError) throw new Error('Browser route handler failed', { cause: this.routeError });
  }
  url() { return this.chrome.url(); }
  goto(url: string, options: Navigation = {}) { return this.chrome.goto(new URL(url, this.baseURL).href, options); }
  reload(options: Navigation = {}) { return this.chrome.reload(options); }
  frames() { return this.chrome.frames(); }
  addInitScript<T extends unknown[]>(fn: (...args: T) => void, ...args: T) {
    return this.chrome.evaluateOnNewDocument(fn, ...args);
  }
  evaluate<T>(fn: () => T | Promise<T>): Promise<Awaited<T>>;
  evaluate<T, A>(fn: (arg: A) => T | Promise<T>, arg: A): Promise<Awaited<T>>;
  evaluate<T, A>(fn: (arg: A) => T | Promise<T>, arg?: A) {
    return this.chrome.evaluate(fn as EvaluateFunc<[A]>, arg as A);
  }
  async waitForFunction<T>(fn: () => T, arg?: undefined, options?: WaitOptions): Promise<void>;
  async waitForFunction<T, A>(fn: (arg: A) => T, arg: A, options?: WaitOptions): Promise<void>;
  async waitForFunction<T, A>(fn: (arg: A) => T, arg?: A, options: WaitOptions = {}) {
    const handle = await this.chrome.waitForFunction(fn as EvaluateFunc<[A]>, options, arg as A);
    await handle.dispose();
  }
  waitForSelector(selector: string, options?: WaitOptions) { return this.locator(selector).first().waitFor(options); }
  waitForTimeout(timeout: number) { return delay(timeout); }
  setDefaultNavigationTimeout(timeout: number) { this.chrome.setDefaultNavigationTimeout(timeout); }
  viewportSize() { return this.viewport; }
  async setViewportSize(viewport: Viewport) {
    await this.chrome.setViewport({ ...viewport, deviceScaleFactor: 1 });
    this.viewport = viewport;
  }
  emulateMedia({ colorScheme, reducedMotion }: { colorScheme?: string; reducedMotion?: string }) {
    return this.chrome.emulateMediaFeatures([
      ...(colorScheme ? [{ name: 'prefers-color-scheme', value: colorScheme }] : []),
      ...(reducedMotion ? [{ name: 'prefers-reduced-motion', value: reducedMotion }] : []),
    ]);
  }
  async screenshot({ animations, caret, ...options }: Capture = {}) {
    const style = (animations || caret) ? await this.chrome.addStyleTag({
      content: `${animations ? '*, *::before, *::after { animation: none !important; transition: none !important; }' : ''}
        ${caret ? '* { caret-color: transparent !important; }' : ''}`,
    }) : undefined;
    try {
      return Buffer.from(await this.chrome.screenshot(options));
    } finally {
      if (style) {
        await style.evaluate((el) => el.remove());
        await style.dispose();
      }
    }
  }
  get keyboard() {
    return {
      press: (key: string) => pressKey(this.chrome, key),
      type: (text: string) => this.chrome.keyboard.type(text),
      insertText: (text: string) => this.chrome.keyboard.sendCharacter(text),
    };
  }
  get mouse() {
    const mouse = this.chrome.mouse;
    return {
      move: mouse.move.bind(mouse), down: mouse.down.bind(mouse), up: mouse.up.bind(mouse),
      click: mouse.click.bind(mouse), wheel: (deltaX: number, deltaY: number) => mouse.wheel({ deltaX, deltaY }),
    };
  }
  context() {
    return {
      newCDPSession: (page: Page) => page.chrome.createCDPSession(),
      pages: () => this.browserContext.targets().filter((target) => target.type() === 'page'),
    };
  }
  async route(pattern: RequestMatcher, handler: RouteHandler) {
    this.routes.push({ pattern, handler });
    await (this.interception ??= Promise.all([
      this.chrome.setCacheEnabled(false),
      this.chrome.setRequestInterception(true),
    ]).then(() => undefined));
  }
  async unroute(pattern: RequestMatcher) {
    for (let index = this.routes.length - 1; index >= 0; index -= 1) {
      if (String(this.routes[index]!.pattern) === String(pattern)) this.routes.splice(index, 1);
    }
  }
  async unrouteAll(_options?: { behavior: 'ignoreErrors' }) { this.routes.length = 0; }
  waitForRequest(predicate: string | RegExp | ((request: Request) => boolean), options?: WaitOptions) {
    return armed(this.chrome.waitForRequest((request) =>
      typeof predicate === 'function' ? predicate(new Request(request)) : matchesUrl(predicate, request.url()), options)
      .then(readRequest));
  }
  waitForResponse(predicate: string | RegExp | ((response: Response) => boolean), options?: WaitOptions) {
    return armed(this.chrome.waitForResponse((response) =>
      typeof predicate === 'function' ? predicate(new Response(response)) : matchesUrl(predicate, response.url()), options)
      .then((response) => new Response(response)));
  }
  on(event: 'request', handler: (request: Request) => void): void;
  on(event: 'dialog', handler: (dialog: import('puppeteer-core').Dialog) => void): void;
  on(event: 'request' | 'dialog', handler: ((request: Request) => void) | ((dialog: import('puppeteer-core').Dialog) => void)) {
    if (event === 'dialog') {
      this.chrome.on(event, handler as (dialog: import('puppeteer-core').Dialog) => void);
    } else {
      const callback = handler as (request: Request) => void;
      const wrap = (request: HTTPRequest) => callback(new Request(request));
      this.requests.set(callback, wrap);
      this.chrome.on(event, wrap);
    }
  }
  off(event: 'request', handler: (request: Request) => void) {
    const wrapped = this.requests.get(handler);
    if (wrapped) this.chrome.off(event, wrapped);
    this.requests.delete(handler);
  }
  once(event: 'dialog', handler: (dialog: import('puppeteer-core').Dialog) => void) { this.chrome.once(event, handler); }
  waitForEvent(event: 'download', options?: WaitOptions): Promise<Download>;
  waitForEvent(event: 'popup', options?: WaitOptions): Promise<ChromePage | null>;
  waitForEvent(event: 'download' | 'popup', { timeout = 30_000 }: WaitOptions = {}) {
    if (event === 'popup') return armed(waitForBrowserEvent<ChromePage | null>(
      (listener) => this.chrome.on('popup', listener), (listener) => this.chrome.off('popup', listener), timeout, event,
    ));
    return armed(waitForBrowserEvent<{ suggestedFilename: string }>(
      (listener) => this.client.on('Page.downloadWillBegin', listener),
      (listener) => this.client.off('Page.downloadWillBegin', listener), timeout, event,
    ).then((download) => ({ suggestedFilename: () => download.suggestedFilename })));
  }
  async close() {
    try {
      await this.browserContext.close();
    } finally {
      // Chrome can finish renaming a download as its context closes.
      await rm(this.downloadDir, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}

export async function newTestPage(browser: Browser, baseURL: string, viewport = desktop): Promise<Page> {
  domQueries ??= readFile(require.resolve('@testing-library/dom/dist/@testing-library/dom.umd.js'), 'utf8');
  const scratch = await mkdtemp(join(tmpdir(), 'clean-design-ui-'));
  let context: BrowserContext | undefined;
  try {
    context = await browser.createBrowserContext({ downloadBehavior: { policy: 'allow', downloadPath: scratch } });
    const chrome = await context.newPage();
    await chrome.setViewport({ ...viewport, deviceScaleFactor: 1 });
    await chrome.evaluateOnNewDocument(await domQueries);
    await chrome.evaluate(await domQueries);
    const client = await chrome.createCDPSession();
    await client.send('Page.enable');
    return new Page(chrome, baseURL, context, client, scratch, viewport);
  } catch (error) {
    await context?.close();
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
    throw error;
  }
}
