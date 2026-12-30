/**
 * browserUrl: Google and ZipRecruiter read through a Chrome the caller started.
 * The tab driver runs against a scripted DevTools socket; the scrapers run
 * against a scripted tab, with card markup recorded live 2026-12-29.
 */
import { BrowserTab, type PageState } from '../src/browser';
import { Google } from '../src/google';
import { splitCards } from '../src/google/util';
import { DescriptionFormat, type ScraperInput } from '../src/model';
import { boardUrl, parsePay, parseRelativeDate } from '../src/util';
import { ZipRecruiter } from '../src/ziprecruiter';
import { readJobCards } from '../src/ziprecruiter/util';

type Command = { id: number; method: string; params: Record<string, unknown>; sessionId?: string };

/** A DevTools endpoint whose page walks through `states`, one per look. */
function fakeBrowser(states: unknown[], noise?: string, answerMs = 0) {
  const sent: Command[] = [];
  let closed = false;
  class FakeSocket extends EventTarget {
    constructor(readonly url: string) {
      super();
      setTimeout(() => this.dispatchEvent(new Event('open')), 0);
    }
    send(raw: string) {
      const command = JSON.parse(raw) as Command;
      sent.push(command);
      const answers: Record<string, () => object> = {
        'Target.createTarget': () => ({ targetId: 'T1' }),
        'Target.attachToTarget': () => ({ sessionId: 'S1' }),
        'Page.navigate': () => ({ frameId: 'F1' }),
        'Runtime.evaluate': () => ({
          result: { value: states.length > 1 ? states.shift() : states[0] },
        }),
      };
      const result = answers[command.method]?.() ?? {};
      const data = noise ?? JSON.stringify({ id: command.id, result });
      setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data })), answerMs);
    }
    close() {
      closed = true;
    }
  }
  const real = globalThis.WebSocket;
  Object.assign(globalThis, { WebSocket: FakeSocket });
  return {
    methods: () => sent.map((c) => c.method),
    closed: () => closed,
    restore: () => Object.assign(globalThis, { WebSocket: real }),
  };
}

const look = (url: string, html: string, origin = 2) => ({ url, html, origin });
const openTab = (timeoutMs = 3000, signal?: AbortSignal) =>
  BrowserTab.open('ws://127.0.0.1:1/devtools', { siteDomain: /^site\.test$/, timeoutMs, signal });

describe('BrowserTab', () => {
  let browser: ReturnType<typeof fakeBrowser>;
  afterEach(() => browser.restore());

  it('waits until the new page is ready, ignoring the page it is leaving', async () => {
    browser = fakeBrowser([
      1, // timeOrigin of the page being left
      look('https://site.test/old', 'ready', 1),
      null,
      look('https://site.test/new', 'loading'),
      look('https://site.test/new', 'ready'),
    ]);
    const tab = await openTab();
    const page = await tab.load('https://site.test/new', (p) => p.html === 'ready');
    expect(page.url).toBe('https://site.test/new');
    tab.close();
    expect(browser.methods()).toContain('Target.closeTarget');
    expect(browser.closed()).toBe(true);
  });

  it('refuses a page that left the site, naming the host', async () => {
    browser = fakeBrowser([1, look('https://evil.test/', 'ready')]);
    const tab = await openTab();
    await expect(tab.load('https://site.test/', () => true)).rejects.toThrow(
      /left the site for evil\.test/
    );
  });

  it('refuses a page over the size cap', async () => {
    browser = fakeBrowser([1, { url: 'https://site.test/', origin: 2, size: 2e7 }]);
    const tab = await openTab();
    await expect(tab.load('https://site.test/', () => true)).rejects.toThrow(/too large/);
  });

  it('stays connected for longer than one wait may take', async () => {
    browser = fakeBrowser([1, look('https://site.test/', 'ready')]);
    const tab = await openTab(200);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(browser.closed()).toBe(false);
    await expect(tab.load('https://site.test/', () => true)).resolves.toBeDefined();
  });

  it('stops at once when cancelled', async () => {
    browser = fakeBrowser([1, null]);
    const c = new AbortController();
    const tab = await openTab(60_000, c.signal);
    const pending = tab.load('https://site.test/', () => true);
    setTimeout(() => c.abort(), 30);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('closes a tab that was still being created when the scrape was cancelled', async () => {
    browser = fakeBrowser([1]);
    const c = new AbortController();
    const pending = openTab(3000, c.signal);
    const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    while (!browser.methods().includes('Target.createTarget')) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    c.abort();
    await cancelled;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(browser.methods()).toContain('Target.closeTarget');
  });

  it('does not wait for a slow browser when cancelled, and still closes the late tab', async () => {
    browser = fakeBrowser([1], undefined, 200);
    const c = new AbortController();
    const pending = openTab(3000, c.signal);
    const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    while (!browser.methods().includes('Target.createTarget')) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const t0 = Date.now();
    c.abort();
    await cancelled;
    expect(Date.now() - t0).toBeLessThan(100);
    expect(browser.closed()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(browser.methods()).toContain('Target.closeTarget');
    expect(browser.closed()).toBe(true);
  });

  it('does not connect at all when already cancelled', async () => {
    browser = fakeBrowser([1]);
    await expect(openTab(3000, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    expect(browser.methods()).toEqual([]);
  });

  // Node turns a throw inside a socket listener into an uncaught exception.
  it.each(['not json', 'null', '{"id":1,"error":{"message":{"toString":null}}}'])(
    'fails the scrape, not the process, on %j',
    async (noise) => {
      browser = fakeBrowser([], noise);
      await expect(openTab()).rejects.toThrow(/did not speak the DevTools protocol/);
      expect(browser.closed()).toBe(true);
    }
  );

  it.each(['{"id":1}', '{"id":1,"result":{"targetId":false}}'])(
    'refuses an answer without a tab id: %s',
    async (noise) => {
      browser = fakeBrowser([], noise);
      await expect(openTab()).rejects.toThrow(/answered Target\.createTarget without an id/);
      expect(browser.closed()).toBe(true);
    }
  );

  it.each(['close', 'error'])('fails at once on %s, connecting or connected', async (event) => {
    browser = fakeBrowser([1, null]);
    const sockets: EventTarget[] = [];
    const Fake = globalThis.WebSocket;
    Object.assign(globalThis, {
      WebSocket: class extends Fake {
        constructor(url: string) {
          super(url);
          sockets.push(this);
        }
      },
    });
    const connecting = openTab(60_000);
    while (sockets.length === 0) await new Promise((resolve) => setImmediate(resolve));
    sockets[0].dispatchEvent(new Event(event));
    await expect(connecting).rejects.toThrow(/could not connect/);

    const tab = await openTab(60_000);
    const loading = tab.load('https://site.test/', () => true);
    sockets[1].dispatchEvent(new Event(event));
    await expect(loading).rejects.toThrow(/closed the connection/);
  });

  it('says which runtime is needed when there is no WebSocket', async () => {
    browser = fakeBrowser([]);
    Object.assign(globalThis, { WebSocket: undefined });
    await expect(openTab()).rejects.toThrow(/Node\.js 22/);
  });
});

const input = (overrides: Partial<ScraperInput> = {}) =>
  ({
    searchTerm: 'engineer',
    location: 'Austin, TX',
    resultsWanted: 5,
    offset: 0,
    browserUrl: 'http://127.0.0.1:9222',
    ...overrides,
  }) as ScraperInput;

/** Make BrowserTab.open hand out a tab that serves these pages in order. */
function scriptedTab(pages: PageState[]) {
  const urls: string[] = [];
  const next = async () => pages.shift() ?? { url: 'https://www.google.com/', html: '' };
  const tab = {
    load: jest.fn(async (url: string) => {
      urls.push(url);
      return next();
    }),
    scroll: jest.fn(next),
    close: jest.fn(),
  };
  jest.spyOn(BrowserTab, 'open').mockResolvedValue(tab as unknown as BrowserTab);
  return { tab, urls };
}
afterEach(() => jest.restoreAllMocks());

// The details sit in a <template>, and the description is split around a "...".
const googleCard = (id: string, facts = ['25 days ago', '174K\u2013212K a year', 'Full-time']) => `
  <div data-share-url="https://www.google.com/search?ibp=htl;jobs&q=x&htidocid=${id}%3D%3D&shem=a">
    <div>Engineer ${id}</div><div>Uber</div><div>San Francisco, CA (+1 other) • via Jobs.uber.com</div>
    <template><div role="group">
      <div><div role="heading">Engineer ${id}</div>
        <div><span>Uber</span>&nbsp;·&nbsp;<span>San Francisco, CA</span>&nbsp;·&nbsp;via Jobs.uber.com</div>
        <div>${facts.map((f) => `<div><span aria-hidden="true"></span><span>${f}</span></div>`).join('')}</div></div>
      <a title="Apply on Indeed" href="/goto?url=abc"><span>Apply on Indeed</span></a>
      <div><h2>Job description</h2><span>Build ma</span><span>...</span><span>ps.<br><br>Ship them.</span></div>
      <div role="button">Show full description</div>
    </div></template>
  </div>`;
const google = (html: string, path = 'search?q=x') => ({
  url: `https://www.google.com/${path}`,
  html,
});

describe('Google through browserUrl', () => {
  it('reads a card without relying on class names', async () => {
    const { tab, urls } = scriptedTab([google(googleCard('A'))]);
    const result = await new Google({}).scrape(
      input({ resultsWanted: 1, descriptionFormat: DescriptionFormat.MARKDOWN })
    );
    expect(new URL(urls[0]).searchParams.get('udm')).toBe('8');
    expect(new URL(urls[0]).searchParams.get('q')).toBe('engineer jobs near Austin, TX');
    expect(result.jobs[0]).toMatchObject({
      id: 'go-A==',
      title: 'Engineer A',
      companyName: 'Uber',
      location: { city: 'San Francisco', state: 'CA' },
      jobType: ['fulltime'],
      compensation: { interval: 'yearly', minAmount: 174000, maxAmount: 212000 },
      description: 'Build maps.  \n  \nShip them.',
    });
    expect(result.jobs[0].jobUrl).toContain('htidocid=A%3D%3D');
    expect(tab.close).toHaveBeenCalled();
  });

  it('scrolls for more until it has enough, or the page stops growing', async () => {
    const two = googleCard('A') + googleCard('B');
    const three = two + googleCard('C');
    const { tab } = scriptedTab([google(two), google(three), google(three)]);
    const result = await new Google({}).scrape(input({ offset: 1, resultsWanted: 9 }));
    expect(result.jobs.map((j) => j.title)).toEqual(['Engineer B', 'Engineer C']);
    expect(tab.scroll).toHaveBeenCalledTimes(2);
  });

  it('counts jobs, not cards, when it decides whether to scroll', async () => {
    const { tab } = scriptedTab([
      google(googleCard('A') + googleCard('A')),
      google(googleCard('A') + googleCard('A') + googleCard('B')),
    ]);
    const result = await new Google({}).scrape(input({ resultsWanted: 2 }));
    expect(result.jobs.map((j) => j.id)).toEqual(['go-A==', 'go-B==']);
    expect(tab.scroll).toHaveBeenCalledTimes(1);
  });

  it('keeps the jobs it has when a CAPTCHA interrupts the scrolling', async () => {
    scriptedTab([google(googleCard('A')), google('', 'sorry/index?continue=x')]);
    const result = await new Google({}).scrape(input());
    expect(result.jobs).toHaveLength(1);
    expect(result.errors?.join()).toMatch(/CAPTCHA/);
  });

  it('says that a verbatim query replaces the location too', async () => {
    scriptedTab([google(googleCard('A'))]);
    const result = await new Google({}).scrape(
      input({ googleSearchTerm: 'nurse jobs', resultsWanted: 1 })
    );
    expect(result.unsupportedOptions).toContain('location');
  });

  it('reports a CAPTCHA as an error that says what to do, and never tries to pass it', async () => {
    const { tab } = scriptedTab([google('<form id="captcha-form">', 'sorry/index?continue=x')]);
    await expect(new Google({}).scrape(input())).rejects.toThrow(/CAPTCHA.*browserUrl/s);
    expect(tab.load).toHaveBeenCalledTimes(1);
    expect(tab.close).toHaveBeenCalled();
  });

  it('reports a page without cards as an error, unless Google says nothing matched', async () => {
    scriptedTab([google('<p>something else</p>')]);
    await expect(new Google({}).scrape(input())).rejects.toThrow(/no job cards/);
    for (const other of ['aren\u2019t any \u2018Images\u2019', 'arenXt any XJobsX']) {
      scriptedTab([google(`<div>It looks like there ${other} matches on this topic</div>`)]);
      await expect(new Google({}).scrape(input())).rejects.toThrow(/no job cards/);
    }
    // Both wordings came from live pages for the same search (2026-12-29).
    for (const amount of ['any', 'many']) {
      const none = `<div>It looks like there aren\u2019t ${amount} \u2018Jobs\u2019 matches on this topic</div>`;
      scriptedTab([google(none)]);
      await expect(new Google({}).scrape(input())).resolves.toMatchObject({ jobs: [] });
      const few = google(none + googleCard('A'));
      scriptedTab([few, few]);
      expect((await new Google({}).scrape(input())).jobs).toHaveLength(1);
    }
  });
});

const zipCard = (key: string, display: object = {}) => ({
  listingKey: key,
  title: `Engineer ${key}`,
  company: { name: 'Akamai' },
  companyLogo: { logoUrl: 'https://img.test/l.png' },
  shortDescription: 'Keep "sites" up',
  htmlFullDescription: '',
  location: { city: 'Austin', stateCode: 'TX', countryCode: '' },
  rawCanonicalZipJobPageUrl: `/c/Akamai/Job/Engineer/-in-Austin,TX?jid=${key}`,
  display: {
    rollingPostedAt: '23 days ago',
    pay: { text: '$$95K - $171K/yr' },
    employmentTypes: { fullDisplay: 'Full-time' },
    locationTypesV2: { fullDisplay: 'On-site, Remote' },
    ...display,
  },
});
/** Next.js streams its data as string chunks that split anywhere. */
const zipPage = (cards: object[], total = cards.length) => {
  const data = `42:{"jobCards":${JSON.stringify(cards)},"totalListings":${total}}`;
  const cut = Math.floor(data.length / 2);
  const chunk = (s: string) => `<script>self.__next_f.push([1,${JSON.stringify(s)}])</script>`;
  return {
    url: 'https://www.ziprecruiter.com/jobs-search',
    html: chunk(data.slice(0, cut)) + chunk(data.slice(cut)),
  };
};

describe('hostile page sizes', () => {
  it('splits a page of unclosed tags in linear time', () => {
    const start = Date.now();
    splitCards('<div '.repeat(200_000));
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it('reads a multi-megabyte data chunk', () => {
    const card = { ...zipCard('k1'), shortDescription: 'a "q" \\ [ '.repeat(500_000) };
    expect(readJobCards(zipPage([card]).html)?.cards).toHaveLength(1);
  });
});

describe('ZipRecruiter through browserUrl', () => {
  it('reads the cards embedded in the page', async () => {
    scriptedTab([zipPage([zipCard('k1')])]);
    const result = await new ZipRecruiter({}).scrape(input({ resultsWanted: 1 }));
    expect(result.jobs[0]).toMatchObject({
      id: 'zr-k1',
      title: 'Engineer k1',
      companyName: 'Akamai',
      jobUrl: 'https://www.ziprecruiter.com/c/Akamai/Job/Engineer/-in-Austin,TX?jid=k1',
      location: { city: 'Austin', state: 'TX' },
      jobType: ['fulltime'],
      isRemote: true,
      compensation: { interval: 'yearly', minAmount: 95000, maxAmount: 171000 },
      description: 'Keep "sites" up',
    });
  });

  it('starts at the page that holds the offset and stops after the last listing', async () => {
    jest.useFakeTimers();
    const cards = (from: number, n: number) =>
      Array.from({ length: n }, (_, i) => zipCard(`k${from + i}`));
    const { urls } = scriptedTab([zipPage(cards(21, 20), 43), zipPage(cards(41, 3), 43)]);
    const pending = new ZipRecruiter({}).scrape(input({ offset: 38, resultsWanted: 9 }));
    await jest.runAllTimersAsync();
    const result = await pending;
    jest.useRealTimers();
    expect(urls.map((u) => new URL(u).pathname)).toEqual(['/jobs-search/2', '/jobs-search/3']);
    expect(result.jobs.map((j) => j.id)).toEqual([
      'zr-k39',
      'zr-k40',
      'zr-k41',
      'zr-k42',
      'zr-k43',
    ]);
    expect(result.errors).toBeUndefined();
  });

  it('escapes the plain-text summary when html is asked for', async () => {
    const card = { ...zipCard('k1'), shortDescription: 'C <img src=x onerror=alert(1)>' };
    scriptedTab([zipPage([card])]);
    const result = await new ZipRecruiter({}).scrape(
      input({ resultsWanted: 1, descriptionFormat: DescriptionFormat.HTML })
    );
    expect(result.jobs[0].description).toBe('C &lt;img src=x onerror=alert(1)&gt;');
  });

  it('stops when the site keeps repeating a page', async () => {
    jest.useFakeTimers();
    const same = () => zipPage([zipCard('k1')], 5000);
    const { urls } = scriptedTab([same(), same(), same(), same()]);
    const pending = new ZipRecruiter({}).scrape(input({ resultsWanted: 50 }));
    await jest.runAllTimersAsync();
    const result = await pending;
    jest.useRealTimers();
    expect(result.jobs).toHaveLength(1);
    expect(urls).toHaveLength(2);
  });

  it('is empty only when the page counts zero listings; a challenge page is an error', async () => {
    scriptedTab([zipPage([], 0)]);
    await expect(new ZipRecruiter({}).scrape(input())).resolves.toMatchObject({ jobs: [] });
    scriptedTab([
      { url: 'https://www.ziprecruiter.com/', html: '<title>Just a moment...</title>' },
    ]);
    await expect(new ZipRecruiter({}).scrape(input())).rejects.toThrow(/challenge/i);
  });
});

describe('boardUrl', () => {
  const resolve = (href: string) => boardUrl(href, 'https://www.site.test', 'site.test');
  it('resolves links that stay on the board', () => {
    expect(resolve('/job/1?a=b')).toBe('https://www.site.test/job/1?a=b');
    expect(resolve('https://jobs.site.test/1')).toBe('https://jobs.site.test/1');
  });
  it.each([
    'javascript:alert(1)',
    'data:text/html,x',
    'http://www.site.test/1',
    '//evil.test/1',
    'https://site.test.evil.test/1',
    'https://www.site.test@evil.test/1',
    'https://evil.test@www.site.test/1',
    'https://www.site.test:444/1',
  ])('refuses %s', (href) => {
    expect(() => resolve(href)).toThrow(/links off the board/);
  });
  it('guards the job links of both browser boards', async () => {
    const card = { ...zipCard('k1'), rawCanonicalZipJobPageUrl: 'javascript:alert(1)' };
    scriptedTab([zipPage([card])]);
    await expect(new ZipRecruiter({}).scrape(input())).rejects.toThrow(/links off the board/);
    const html = googleCard('A').replace(
      'https://www.google.com/search',
      'https://evil.test/search'
    );
    scriptedTab([google(html), google(html)]);
    await expect(new Google({}).scrape(input())).rejects.toThrow(/links off the board/);
  });
});

describe('text the boards show instead of data', () => {
  it.each([
    ['23 hours ago', 23 / 24],
    ['4 days ago', 4],
    ['30+ days ago', 30],
    ['2 weeks ago', 14],
    ['Just posted', 0],
    ['just now', 0],
    ['yesterday', 1],
  ])('dates "%s" by its unit', (text, days) => {
    const age = (Date.now() - (parseRelativeDate(text)?.getTime() ?? 0)) / 86_400_000;
    expect(age).toBeCloseTo(days, 2);
  });
  it('gives no date for text that is not an age', () => {
    expect(parseRelativeDate('Full-time')).toBeNull();
    expect(parseRelativeDate(undefined)).toBeNull();
  });
  it.each([
    ['$50.50 - $65.50/hr', 'hourly', 50.5, 65.5],
    ['174K\u2013212K a year', 'yearly', 174000, 212000],
    ['$200K/yr', 'yearly', 200000, 200000],
    ['20,000 - 30,000 a month', 'monthly', 20000, 30000],
  ])('reads pay "%s"', (text, interval, minAmount, maxAmount) => {
    expect(parsePay(text)).toEqual({ interval, minAmount, maxAmount });
  });
  it('names the currency only when the symbol does', () => {
    expect(parsePay('£30K\u2013£40K a year')).toMatchObject({ currency: 'GBP', minAmount: 30000 });
    expect(parsePay('$30K a year')).not.toHaveProperty('currency');
  });
  it('reads no pay from other text', () => {
    expect(parsePay('Full-time')).toBeNull();
    expect(parsePay('')).toBeNull();
  });
});
