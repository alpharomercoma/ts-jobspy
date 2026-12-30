/**
 * The Bayt, BDJobs and Naukri scrapers against the responses the boards send
 * today (shapes recorded live 2026-12-29).
 *
 * Shared rules: a page that adds no new jobs ends paging instead of running to
 * the page cap, a payload without its expected data is an error and never
 * "empty", and only a genuine zero-match answer is empty.
 *
 * The session is mocked like test/wall-detection.test.ts; page delays are
 * real production code, so the paging tests run under jest fake timers.
 */

import { BrowserTab } from '../src/browser';
import type { ScraperInput } from '../src/model';
import { createSession } from '../src/util';

jest.mock('../src/util', () => {
  const actual = jest.requireActual('../src/util');
  return { ...actual, createSession: jest.fn() };
});

type FakeResponse = { status: number; data: unknown };
type Params = Record<string, string | number | undefined>;

/** Install a session whose get() answers per request; returns the get mock for call inspection. */
function fakeSession(answer: (url: string, params: Params) => FakeResponse) {
  const get = jest
    .fn()
    .mockImplementation(async (url: string, config?: { params?: Params }) =>
      answer(url, config?.params ?? {})
    );
  (createSession as jest.Mock).mockReturnValue({ defaults: { headers: {} }, get });
  return get;
}

const paramsOf = (get: jest.Mock, call = 0): Params => get.mock.calls[call][1].params;

function input(overrides: Partial<ScraperInput>): ScraperInput {
  return { searchTerm: 'engineer', offset: 0, resultsWanted: 5, ...overrides } as ScraperInput;
}

afterEach(() => {
  jest.useRealTimers();
});

// ---------------------------------------------------------------------------
// BDJobs
// ---------------------------------------------------------------------------

const BD_API = 'https://api.bdjobs.com/jobs/api/v1';
const BD_SEARCH = `${BD_API}/JobSearch/GetJobSearch`;
const BD_DETAIL = `${BD_API}/JobSubsystem/jobDetails`;

function bdJob(id: number, overrides: object = {}) {
  return {
    Jobid: String(id),
    jobTitle: `Engineer ${id}`,
    companyName: 'Acme Ltd.',
    location: 'Dhaka',
    publishDate: '2026-12-28T09:00:00Z',
    deadline: 'Jan 05, 2027',
    JobType: 'FullTime',
    WorkPlace: 'Office',
    Salary: 'Tk. 25000 - 40000 (Monthly)',
    logoUrl: '',
    ...overrides,
  };
}

const bdPage = (jobs: object[], total = jobs.length) => ({
  status: 200,
  data: {
    statuscode: '1',
    data: jobs,
    premiumData: [bdJob(999)],
    common: { total_records_found: total },
  },
});

const bdDetail = (id: unknown) => ({
  status: 200,
  data: {
    statuscode: '0',
    data: [
      {
        JobId: String(id),
        JobDescription: `<ul><li>Build thing ${id}</li></ul>`,
        EducationRequirements: '<p>BSc</p>',
        experience: '',
        AdditionJobRequirements: '<p>Curiosity</p>',
      },
    ],
  },
});

const bdSession = (pages: Record<number, FakeResponse>) =>
  fakeSession((url, params) => {
    if (url === BD_SEARCH) return pages[Number(params.pg)] ?? bdPage([]);
    if (url === BD_DETAIL) return bdDetail(params.jobId);
    throw new Error(`unexpected GET ${url}`);
  });

const bdDetailIds = (get: jest.Mock) =>
  get.mock.calls.filter(([url]) => url === BD_DETAIL).map(([, config]) => config.params.jobId);

const manyBd = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => bdJob(from + i));

describe('BDJobs: JSON API', () => {
  it('maps a listing and its details, and leaves out the unrelated promoted jobs', async () => {
    const { BDJobs } = await import('../src/bdjobs');
    bdSession({ 1: bdPage([bdJob(1)]) });
    const result = await new BDJobs({}).scrape(input({}));

    expect(result.errors).toBeUndefined();
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0]).toMatchObject({
      id: 'bdjobs-1',
      title: 'Engineer 1',
      companyName: 'Acme Ltd.',
      jobUrl: 'https://bdjobs.com/h/details/1',
      location: { city: 'Dhaka', country: 'bangladesh' },
      // The publication date, never the application deadline.
      datePosted: new Date('2026-12-28T09:00:00Z'),
      jobType: ['fulltime'],
      isRemote: false,
      compensation: { interval: 'monthly', minAmount: 25000, maxAmount: 40000, currency: 'BDT' },
    });
    const description = result.jobs[0].description ?? '';
    expect(description).toContain('Build thing 1');
    expect(description).toContain('BSc');
    expect(description).toContain('Curiosity');
  });

  it('reads several job types, a home workplace, one-figure and undisclosed salaries', async () => {
    const { BDJobs } = await import('../src/bdjobs');
    bdSession({
      1: bdPage([
        bdJob(1, { JobType: 'FullTime,PartTime', WorkPlace: 'Office,Home', Salary: '--' }),
        bdJob(2, {
          JobType: 'Intern',
          Salary: 'Tk. 10000 (Monthly)',
          location: 'Anywhere in Bangladesh',
        }),
      ]),
    });
    const [a, b] = (await new BDJobs({}).scrape(input({}))).jobs;
    expect(a).toMatchObject({
      jobType: ['fulltime', 'parttime'],
      isRemote: true,
      compensation: null,
    });
    expect(b).toMatchObject({
      jobType: ['internship'],
      compensation: { minAmount: 10000, maxAmount: 10000 },
      location: { city: undefined, country: 'bangladesh' },
    });
  });

  it('sends the filters the API has and reports only the others', async () => {
    const { BDJobs } = await import('../src/bdjobs');
    const get = bdSession({ 1: bdPage([]) });
    const result = await new BDJobs({}).scrape(
      input({ jobType: 'internship' as ScraperInput['jobType'], isRemote: true, hoursOld: 24 })
    );
    expect(paramsOf(get)).toMatchObject({
      keyword: 'engineer',
      jobNature: 'Intern',
      workplace: 1,
      // The board counts calendar days with today as 1, so 24 hours reach into 2.
      postedWithin: 2,
    });
    expect(result.unsupportedOptions).toEqual(['location', 'distance', 'easyApply']);

    bdSession({ 1: bdPage([]) });
    const odd = await new BDJobs({}).scrape(
      input({ jobType: 'volunteer' as ScraperInput['jobType'] })
    );
    expect(odd.unsupportedOptions).toContain('jobType');
  });

  it('drops jobs older than hoursOld that the day filter lets through', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-29T08:00:00Z') });
    const { BDJobs } = await import('../src/bdjobs');
    bdSession({ 1: bdPage([bdJob(1), bdJob(2, { publishDate: '2026-12-28T07:00:00Z' })]) });
    const result = await new BDJobs({}).scrape(input({ hoursOld: 24 }));
    expect(result.jobs.map((j) => j.id)).toEqual(['bdjobs-1']);
  });

  it('fetches details only for the requested window, across pages', async () => {
    jest.useFakeTimers();
    const { BDJobs } = await import('../src/bdjobs');
    const get = bdSession({ 1: bdPage(manyBd(1, 50), 60), 2: bdPage(manyBd(51, 10), 60) });
    const pending = new BDJobs({}).scrape(input({ offset: 49, resultsWanted: 3 }));
    await jest.runAllTimersAsync();
    const result = await pending;
    expect(result.jobs.map((j) => j.id)).toEqual(['bdjobs-50', 'bdjobs-51', 'bdjobs-52']);
    expect(bdDetailIds(get)).toEqual(['50', '51', '52']);
  });

  it('ends paging on a page that adds nothing', async () => {
    jest.useFakeTimers();
    const { BDJobs } = await import('../src/bdjobs');
    const page = bdPage(manyBd(1, 50), 500);
    const get = bdSession({ 1: page, 2: page, 3: page });
    const pending = new BDJobs({}).scrape(input({ resultsWanted: 80 }));
    await jest.runAllTimersAsync();
    const result = await pending;
    expect(get.mock.calls.filter(([url]) => url === BD_SEARCH)).toHaveLength(2);
    expect(result.jobs).toHaveLength(50);
    expect(result.errors).toBeUndefined();
  });

  it('keeps a job whose details fail and records why', async () => {
    const { BDJobs } = await import('../src/bdjobs');
    fakeSession((url) =>
      url === BD_SEARCH ? bdPage([bdJob(1)]) : { status: 200, data: { data: null } }
    );
    const result = await new BDJobs({}).scrape(input({}));
    expect(result.jobs[0].description).toBeUndefined();
    expect(result.errors).toEqual([expect.stringMatching(/^job 1: details .*missing/)]);
  });

  it('is an error when the listing array is missing, and empty only for an explicit empty one', async () => {
    const { BDJobs } = await import('../src/bdjobs');
    fakeSession(() => ({ status: 200, data: '<html>moved</html>' }));
    await expect(new BDJobs({}).scrape(input({}))).rejects.toThrow(/shape/);
    fakeSession(() => bdPage([]));
    await expect(new BDJobs({}).scrape(input({}))).resolves.toMatchObject({ jobs: [] });
  });
});

// ---------------------------------------------------------------------------
// Bayt
// ---------------------------------------------------------------------------

function baytCard(id: number, tags = '', company = '<a href="/en/company/acme-1/">Acme</a>') {
  return `<li data-js-job="" data-job-id="${id}">
    <h2><a href="/en/uae/jobs/engineer-${id}/">Engineer ${id}</a></h2>
    <div class="job-company-location-wrapper"><div>${company}</div></div>
    <div class="jb-descr">Summary</div>
    <div class="jb-tags"><dl>${tags}</dl></div>
    <span data-automation-id="job-active-date" data-automation-jobactivedate="1798116081">4 days ago</span>
  </li>`;
}
const baytPage = (cards: string[]) => ({
  status: 200,
  data: `<html><ul>${cards.join('')}</ul></html>`,
});
const BAYT_TAGS =
  '<dt class="jb-label-location"><span>Ad Difa, Riyadh, Saudi Arabia</span></dt>' +
  '<dt class="jb-label-salary">AED 29,380 - AED 33,053</dt>' +
  '<dt class="jb-label-remote">Remote</dt>';
const BAYT_NONE = '<p>Sorry, we found no jobs matching your search criteria.</p>';

describe('Bayt: cards as the board serves them today', () => {
  it('connects with the browser handshake and reads every field of a card', async () => {
    const { BaytScraper } = await import('../src/bayt');
    fakeSession(() => baytPage([baytCard(7, BAYT_TAGS)]));
    const result = await new BaytScraper({}).scrape(input({ resultsWanted: 1 }));
    expect(createSession).toHaveBeenLastCalledWith(expect.objectContaining({ browserTls: true }));
    expect(result.jobs).toEqual([
      expect.objectContaining({
        id: 'bayt-7',
        title: 'Engineer 7',
        companyName: 'Acme',
        jobUrl: 'https://www.bayt.com/en/uae/jobs/engineer-7/',
        location: { city: 'Ad Difa', state: 'Riyadh', country: 'Saudi Arabia' },
        isRemote: true,
        datePosted: new Date(1798116081 * 1000),
        compensation: { interval: 'monthly', minAmount: 29380, maxAmount: 33053, currency: 'AED' },
      }),
    ]);
  });

  it('reads a country-only location, a confidential company and a dollar salary', async () => {
    const { BaytScraper } = await import('../src/bayt');
    const tags =
      '<dt class="jb-label-location">Kuwait</dt><dt class="jb-label-salary">$1,000 - $1,500</dt>';
    fakeSession(() => baytPage([baytCard(1, tags, 'Confidential Company'), baytCard(2)]));
    const { jobs } = await new BaytScraper({}).scrape(input({ resultsWanted: 2 }));
    expect(jobs[0]).toMatchObject({
      companyName: 'Confidential Company',
      location: { country: 'Kuwait' },
      isRemote: false,
      compensation: { minAmount: 1000, maxAmount: 1500, currency: 'USD' },
    });
    expect(jobs[1]).toMatchObject({ location: null, compensation: null });
  });

  it('turns to the browser at browserUrl once Bayt refuses, and stays there', async () => {
    const { BaytScraper } = await import('../src/bayt');
    const pages = [baytCard(2), '<title>Just a moment...</title>'];
    const tab = { load: jest.fn(async () => ({ url: '', html: pages.shift() })), close: jest.fn() };
    const open = jest.spyOn(BrowserTab, 'open').mockResolvedValue(tab as unknown as BrowserTab);
    const answers = [baytPage([baytCard(1)]), { status: 403, data: '' }];
    const get = fakeSession(() => answers.shift());
    const browserUrl = 'http://127.0.0.1:9222';
    const result = await new BaytScraper({}).scrape(input({ resultsWanted: 9, browserUrl }));
    expect(result.jobs.map((j) => j.id)).toEqual(['bayt-1', 'bayt-2']);
    expect(result.errors).toEqual([expect.stringMatching(/^page 3: .*challenge/)]);
    expect(get).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledTimes(1);
    expect(tab.close).toHaveBeenCalledTimes(1);

    fakeSession(() => ({ status: 403, data: '' }));
    await expect(new BaytScraper({}).scrape(input({}))).rejects.toThrow(/403.*browserUrl/);
    // The browser would not go through the caller's proxies, so it must not step in for them.
    const proxied = new BaytScraper({ proxies: ['http://127.0.0.1:1'] });
    await expect(proxied.scrape(input({ browserUrl }))).rejects.toThrow(/403.*proxies/);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('reports cards it cannot read, as an error when that is all of them', async () => {
    const { BaytScraper } = await import('../src/bayt');
    const broken = '<li data-js-job="" data-job-id="9"><h3>Engineer</h3></li>';
    fakeSession(() => baytPage([broken]));
    await expect(new BaytScraper({}).scrape(input({}))).rejects.toThrow(/no title link/);
    for (const href of ['javascript:alert(1)', 'https://evil.test/job/9']) {
      const planted = `<li data-js-job="" data-job-id="9"><h2><a href="${href}">Engineer</a></h2></li>`;
      fakeSession(() => baytPage([planted]));
      await expect(new BaytScraper({}).scrape(input({}))).rejects.toThrow(/links off the board/);
    }
    fakeSession(() => baytPage([broken, baytCard(1)]));
    const result = await new BaytScraper({}).scrape(input({ resultsWanted: 1 }));
    expect(result.jobs).toHaveLength(1);
    expect(result.errors).toHaveLength(1);
  });

  it('counts a repeated job once and ends paging on a page that adds nothing', async () => {
    jest.useFakeTimers();
    const { BaytScraper } = await import('../src/bayt');
    const get = fakeSession(() => baytPage([baytCard(1), baytCard(2), baytCard(1)]));
    const pending = new BaytScraper({}).scrape(input({ resultsWanted: 9 }));
    await jest.runAllTimersAsync();
    const result = await pending;
    expect(result.jobs.map((j) => j.id)).toEqual(['bayt-1', 'bayt-2']);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('is empty only when the board says so; a page without cards or that notice is an error', async () => {
    const { BaytScraper } = await import('../src/bayt');
    fakeSession(() => baytPage([BAYT_NONE]));
    await expect(new BaytScraper({}).scrape(input({}))).resolves.toMatchObject({ jobs: [] });
    fakeSession(() => baytPage(['<h1>Just a moment...</h1>']));
    await expect(new BaytScraper({}).scrape(input({}))).rejects.toThrow(/no job cards/);
  });
});

// ---------------------------------------------------------------------------
// Naukri fixtures
// ---------------------------------------------------------------------------

function nkJob(id: number) {
  return {
    jobId: String(id),
    title: `Engineer ${id}`,
    companyName: 'Acme',
    jdURL: `/job-listings-${id}`,
    jobDescription: 'Full time role',
    placeholders: [{ type: 'location', label: 'Bengaluru, Karnataka' }],
    footerPlaceholderLabel: '2 days ago',
  };
}

function nkPage(ids: number[]) {
  return { status: 200, data: { jobDetails: ids.map(nkJob) } };
}

const nkIds = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe('Naukri: job links', () => {
  it('falls back to the job id without a link, and refuses one off the board', async () => {
    const { Naukri } = await import('../src/naukri');
    const page = (jdURL: string) => ({
      status: 200,
      data: { jobDetails: [{ ...nkJob(1), jdURL }] },
    });
    fakeSession(() => page(''));
    const { jobs } = await new Naukri({}).scrape(input({ resultsWanted: 1 }));
    expect(jobs[0].jobUrl).toBe('https://www.naukri.com/job/1');
    fakeSession(() => page('https://evil.test/1'));
    const refused = await new Naukri({}).scrape(input({ resultsWanted: 1 }));
    // No jobs plus a recorded error is what scrapeJobs reports as 'error', not 'empty'.
    expect(refused.jobs).toHaveLength(0);
    expect(refused.errors?.join()).toMatch(/links off the board/);
  });
});

describe('Naukri: a page that adds no new jobs ends paging', () => {
  it('stops after the same full page comes back twice', async () => {
    jest.useFakeTimers();
    const { Naukri } = await import('../src/naukri');
    const get = fakeSession(() => nkPage(nkIds(1, 20)));

    const pending = new Naukri({}).scrape(input({ resultsWanted: 40 }));
    await jest.runAllTimersAsync();
    const result = await pending;

    expect(get.mock.calls.length).toBeLessThanOrEqual(2);
    expect(result.jobs).toHaveLength(20);
    expect(new Set(result.jobs.map((j) => j.id)).size).toBe(20);
    // Running out of distinct jobs is normal, not an error.
    expect(result.errors).toBeUndefined();
  });

  it('keeps paging while a full page still contributes something new', async () => {
    jest.useFakeTimers();
    const { Naukri } = await import('../src/naukri');
    const pages = [nkPage(nkIds(1, 20)), nkPage(nkIds(11, 30)), nkPage(nkIds(11, 30))];
    const get = fakeSession(() => pages[Math.min(get.mock.calls.length - 1, pages.length - 1)]);

    const pending = new Naukri({}).scrape(input({ resultsWanted: 40 }));
    await jest.runAllTimersAsync();
    const result = await pending;

    // Page 2 overlaps but adds 21-30; page 3 adds nothing and ends the loop.
    expect(get.mock.calls).toHaveLength(3);
    expect(result.jobs).toHaveLength(30);
    expect(result.errors).toBeUndefined();
  });
});

describe('Naukri: request and honesty', () => {
  it('identifies as the client the API admits, even when a userAgent is set', async () => {
    const { Naukri } = await import('../src/naukri');
    fakeSession(() => nkPage([1]));
    await new Naukri({ userAgent: 'Mozilla/5.0 custom' }).scrape(input({}));
    const session = (createSession as jest.Mock).mock.results.at(-1)?.value;
    expect(session.defaults.headers['user-agent']).toMatch(/^okhttp\//);
  });

  it('uses the filter names the API honors', async () => {
    const { Naukri } = await import('../src/naukri');
    const get = fakeSession(() => nkPage([1]));
    await new Naukri({}).scrape(input({ isRemote: true, hoursOld: 72, location: 'Pune' }));
    expect(paramsOf(get)).toMatchObject({ wfhType: 2, jobAge: 3, location: 'Pune' });
    // Measured: the API ignores these two, returning the unfiltered total.
    expect(paramsOf(get)).not.toHaveProperty('remote');
    expect(paramsOf(get)).not.toHaveProperty('days');
  });

  it('is empty only when the API counts zero jobs; a missing list is an error', async () => {
    const { Naukri } = await import('../src/naukri');
    fakeSession(() => ({ status: 200, data: { noOfJobs: 0 } }));
    await expect(new Naukri({}).scrape(input({}))).resolves.toMatchObject({ jobs: [] });
    fakeSession(() => ({ status: 200, data: { message: 'changed' } }));
    await expect(new Naukri({}).scrape(input({}))).rejects.toThrow(/shape/);
    fakeSession(() => ({ status: 200, data: { noOfJobs: 100, jobDetails: [] } }));
    await expect(new Naukri({}).scrape(input({}))).rejects.toThrow(/counted 100 jobs/);
    await expect(new Naukri({}).scrape(input({ offset: 100 }))).resolves.toMatchObject({
      jobs: [],
    });
  });
});

describe('Naukri: HTTP 500', () => {
  // Recorded live 2026-12-29: its search backend times out on very broad terms.
  const timedOut = {
    status: 500,
    data: { message: 'I/O error on POST request: Read timed out', statusCode: 500, data: null },
  };
  /** Answers in order, repeating the last one. */
  const inTurn = (...answers: FakeResponse[]) => {
    const get = fakeSession(() => answers[Math.min(get.mock.calls.length, answers.length) - 1]);
    return get;
  };
  const run = async (options: Partial<ScraperInput>) => {
    jest.useFakeTimers();
    const { Naukri } = await import('../src/naukri');
    const settled = new Naukri({}).scrape(input(options)).then(
      (result) => ({ result, error: undefined }),
      (error: Error) => ({ result: undefined, error })
    );
    await jest.runAllTimersAsync();
    return settled;
  };

  it('asks once more for the same page, on every page, and records no error', async () => {
    const get = inTurn(timedOut, nkPage(nkIds(1, 20)), timedOut, nkPage(nkIds(21, 40)));
    const { result } = await run({ resultsWanted: 40 });
    expect(result?.jobs).toHaveLength(40);
    expect(result?.errors).toBeUndefined();
    expect(get.mock.calls.map(([, config]) => config.params.pageNo)).toEqual([1, 1, 2, 2]);
    expect(get.mock.calls[1][1].params).toEqual(get.mock.calls[0][1].params);
  });

  it('gives up after the second, keeping the jobs it has', async () => {
    const first = inTurn(timedOut);
    expect((await run({})).error?.message).toMatch(/status code 500/);
    expect(first).toHaveBeenCalledTimes(2);

    const later = inTurn(nkPage(nkIds(1, 20)), timedOut);
    const { result } = await run({ resultsWanted: 40 });
    expect(result?.jobs).toHaveLength(20);
    expect(result?.errors).toEqual(['page 2: Naukri API responded with status code 500']);
    expect(later).toHaveBeenCalledTimes(3);
  });

  it.each([403, 406, 429, 502, 503])('asks only once on HTTP %d', async (status) => {
    const get = inTurn({ status, data: '' });
    expect((await run({})).error).toBeDefined();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('reports a refusal that follows a 500 as what it is', async () => {
    const get = inTurn(timedOut, { status: 429, data: '' });
    expect((await run({})).error?.name).toBe('RateLimitException');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('stops at once when cancelled during the pause, keeping the jobs it has', async () => {
    const cancel = new AbortController();
    const get = fakeSession(() => {
      if (get.mock.calls.length === 1) return nkPage(nkIds(1, 20));
      queueMicrotask(() => cancel.abort());
      return timedOut;
    });
    const { result } = await run({ resultsWanted: 40, signal: cancel.signal });
    expect(result?.jobs).toHaveLength(20);
    expect(result?.errors?.join()).toMatch(/Aborted/);
    expect(get).toHaveBeenCalledTimes(2);
  });
});
