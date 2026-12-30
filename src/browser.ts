/**
 * Reads pages through a Chrome the caller started (the `browserUrl` option).
 *
 * Google and ZipRecruiter only answer a real browser, and at times Bayt. This is the few DevTools
 * commands needed to open a tab, load a page and read it: no dependency, and no
 * attempt to get past a CAPTCHA or challenge. The scraper reports those as
 * errors and leaves them to the person who owns the browser.
 */

import { sleep } from './util';

const MAX_HTML_CHARS = 16 * 1024 * 1024;
const POLL_MS = 400;

export interface PageState {
  url: string;
  html: string;
}

interface TabOptions {
  /** Hosts the tab may end up on; a page anywhere else is refused. */
  siteDomain: RegExp;
  /** Bounds each DevTools command, and each wait for a page. */
  timeoutMs: number;
  signal?: AbortSignal;
}

interface Pending {
  resolve: (result: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

/** The WebSocket address behind `browserUrl`. Errors name only the host: hosted browsers put a token in the URL. */
async function devToolsAddress(browserUrl: string, signal: AbortSignal): Promise<string> {
  const url = new URL(browserUrl);
  if (/^wss?:$/.test(url.protocol)) return browserUrl;
  try {
    const response = await fetch(new URL('/json/version', url), { signal });
    const { webSocketDebuggerUrl } = (await response.json()) as { webSocketDebuggerUrl?: string };
    if (webSocketDebuggerUrl) return webSocketDebuggerUrl;
  } catch {
    // Reported below: every way this can fail means the same to the caller.
  }
  throw new Error(
    `no browser answered at ${url.host} (browserUrl): start Chrome with --remote-debugging-port and --user-data-dir first`
  );
}

export class BrowserTab {
  private readonly pending = new Map<number, Pending>();
  private commands = 0;
  private targetId?: string;
  private sessionId?: string;
  /** performance.timeOrigin of the page being navigated away from. */
  private leaving: unknown;

  private constructor(
    private readonly socket: WebSocket,
    private readonly options: TabOptions
  ) {
    socket.addEventListener('message', ({ data }) => {
      // Whatever arrives, nothing may throw out of here: it would end the caller's process.
      try {
        this.receive(String(data));
      } catch {
        this.failAll(new Error('browserUrl did not speak the DevTools protocol'));
        socket.close();
      }
    });
    const fail = () => this.failAll(new Error('the browser closed the connection'));
    socket.addEventListener('close', fail);
    socket.addEventListener('error', fail);
  }

  static async open(browserUrl: string, options: TabOptions): Promise<BrowserTab> {
    if (typeof WebSocket === 'undefined') {
      throw new Error(`browserUrl needs Node.js 22 or newer (this is ${process.version})`);
    }
    const timeout = AbortSignal.timeout(options.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const address = await devToolsAddress(browserUrl, signal);
    signal.throwIfAborted();
    const socket = new WebSocket(address);
    await new Promise<void>((resolve, reject) => {
      // Aborted at the first outcome, which removes every listener below. The
      // timeout covers connecting only; the scrape may take longer.
      const settled = new AbortController();
      const once = { once: true, signal: settled.signal };
      const fail = () => {
        settled.abort();
        socket.close();
        reject(new Error('could not connect to the browser at browserUrl'));
      };
      socket.addEventListener('error', fail, once);
      socket.addEventListener('close', fail, once);
      signal.addEventListener('abort', fail, once);
      socket.addEventListener(
        'open',
        () => {
          settled.abort();
          resolve();
        },
        once
      );
    });
    const tab = new BrowserTab(socket, options);
    const created = tab
      .sendForId('Target.createTarget', 'targetId', { url: 'about:blank' })
      .then((id) => {
        tab.targetId = id;
      });
    const waiting = new AbortController();
    try {
      await Promise.race([
        created,
        new Promise((_, reject) =>
          options.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true, signal: waiting.signal }
          )
        ),
      ]);
      options.signal?.addEventListener('abort', tab.onAbort, { once: true });
      tab.sessionId = await tab.sendForId('Target.attachToTarget', 'sessionId', {
        targetId: tab.targetId,
        flatten: true,
      });
      return tab;
    } catch (e) {
      // Cancelled while Chrome still creates the tab: only its answer names the tab to close.
      void created.catch(() => {}).then(() => tab.close());
      throw e;
    } finally {
      waiting.abort();
    }
  }

  /**
   * Go to a page and wait until `ready` accepts it. When that never happens the
   * page is returned as it stands, for the caller to tell a wall from a change.
   */
  async load(url: string, ready: (page: PageState) => boolean): Promise<PageState> {
    this.leaving = await this.evaluate('performance.timeOrigin');
    const { errorText } = await this.send('Page.navigate', { url });
    if (errorText) throw new Error(`the browser could not open the page: ${errorText}`);
    return this.waitFor(ready, this.options.timeoutMs);
  }

  /** Scroll to the end and give the page up to `ms` to become `ready`. */
  async scroll(ready: (page: PageState) => boolean, ms: number): Promise<PageState> {
    await this.evaluate('window.scrollTo(0, document.body.scrollHeight)');
    return this.waitFor(ready, ms);
  }

  /** Close the tab, and only the tab: the browser belongs to the caller. */
  close(): void {
    this.options.signal?.removeEventListener('abort', this.onAbort);
    if (this.targetId && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(
        JSON.stringify({
          id: ++this.commands,
          method: 'Target.closeTarget',
          params: { targetId: this.targetId },
        })
      );
    }
    this.socket.close();
  }

  private receive(data: string): void {
    const { id, result, error } = JSON.parse(data) as {
      id?: number;
      result?: Record<string, unknown>;
      error?: { message: string };
    };
    const command = id === undefined ? undefined : this.pending.get(id);
    if (error) command?.reject(new Error(`browser: ${error.message}`));
    else command?.resolve(result ?? {});
  }

  private readonly onAbort = () => this.failAll(new DOMException('Aborted', 'AbortError'));

  private failAll(error: Error): void {
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
  }

  private async waitFor(ready: (page: PageState) => boolean, ms: number): Promise<PageState> {
    const deadline = Date.now() + ms;
    let page: PageState | null = null;
    while (true) {
      page = (await this.look()) ?? page;
      if (page && ready(page)) return page;
      if (Date.now() >= deadline) break;
      await sleep(POLL_MS, this.options.signal);
    }
    if (!page) throw new Error('the browser did not load the page in time');
    return page;
  }

  /** The page as it is now, or null while there is none to read yet. */
  private async look(): Promise<PageState | null> {
    let state: { url: string; origin: number; html?: string; size?: number } | null;
    try {
      state = (await this.evaluate(
        `(() => {
        if (document.readyState === 'loading') return null;
        const html = document.documentElement.outerHTML;
        const page = { url: location.href, origin: performance.timeOrigin };
        return html.length > ${MAX_HTML_CHARS} ? { ...page, size: html.length } : { ...page, html };
      })()`
      )) as typeof state;
    } catch (e) {
      // A navigation in progress destroys the context being read.
      if (e instanceof Error && /context|navigat/i.test(e.message)) return null;
      throw e;
    }
    if (!state || state.origin === this.leaving) return null;
    const host = new URL(state.url).hostname;
    if (!this.options.siteDomain.test(host)) {
      throw new Error(`the browser left the site for ${host || state.url.split(':')[0]}`);
    }
    if (state.html === undefined)
      throw new Error(`the page is too large (${state.size} characters)`);
    return { url: state.url, html: state.html };
  }

  private async evaluate(expression: string): Promise<unknown> {
    const { result } = await this.send('Runtime.evaluate', { expression, returnByValue: true });
    return (result as { value?: unknown } | undefined)?.value ?? null;
  }

  /** Send a command whose answer must carry an id. */
  private async sendForId(
    method: string,
    field: 'targetId' | 'sessionId',
    params: Record<string, unknown>
  ): Promise<string> {
    const id = (await this.send(method, params))[field];
    if (typeof id !== 'string') throw new Error(`the browser answered ${method} without an id`);
    return id;
  }

  private async send(
    method: string,
    params: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    this.options.signal?.throwIfAborted();
    // A closed socket drops what it is sent without a word.
    if (this.socket.readyState !== WebSocket.OPEN)
      throw new Error('the browser closed the connection');
    const id = ++this.commands;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        timer = setTimeout(
          () => reject(new Error(`the browser did not answer ${method} in time`)),
          this.options.timeoutMs
        );
        this.socket.send(JSON.stringify({ id, method, params, sessionId: this.sessionId }));
      });
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }
}
