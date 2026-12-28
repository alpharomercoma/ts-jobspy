/**
 * Enrichment must stay inside the requested window, a detail link must stay on
 * the board's own host, and Glassdoor must paginate from page 1 with the
 * board's cursors and report a failed description fetch instead of swallowing
 * it. Every scenario drives the public scrape() through a mocked session.
 */

import { Glassdoor } from '../src/glassdoor';
import type { ScraperInput } from '../src/model';
import { createSession } from '../src/util';
import { ZipRecruiter } from '../src/ziprecruiter';

jest.mock('../src/util', () => {
  const actual = jest.requireActual('../src/util');
  return { ...actual, createSession: jest.fn() };
});

type Session = { defaults: { headers: Record<string, string> }; get: jest.Mock; post: jest.Mock };

function fakeSession(): Session {
  const session: Session = { defaults: { headers: {} }, get: jest.fn(), post: jest.fn() };
  (createSession as jest.Mock).mockReturnValue(session);
  return session;
}

function input(overrides: Partial<ScraperInput>): ScraperInput {
  return { searchTerm: 'engineer', location: 'Austin, TX', ...overrides } as ScraperInput;
}

afterEach(() => {
  jest.useRealTimers();
});

// ---------------------------------------------------------------------------
// ZipRecruiter
// ---------------------------------------------------------------------------

const ZIP_API = 'https://api.ziprecruiter.com/jobs-app/jobs';
const ZIP_DETAIL_HTML =
  '<html><body><div class="job_description"><p>Full text</p></div></body></html>';

function zipJob(n: number) {
  return {
    listing_key: `k${n}`,
    name: `Job ${n}`,
    job_description: `<p>Summary ${n}</p>`,
    hiring_company: { name: 'Acme' },
    job_country: 'US',
    job_city: 'Austin',
    job_state: 'TX',
    employment_type: 'full_time',
    posted_time: '2026-09-15T00:00:00Z',
  };
}

function zipPage(from: number, count: number, next?: string) {
  return {
    jobs: Array.from({ length: count }, (_, i) => zipJob(from + i)),
    ...(next && { continue: next }),
  };
}

/** Mock a ZipRecruiter session serving the given API pages in order. */
function zipSession(pages: unknown[], detail?: (url: string) => Promise<unknown>) {
  const session = fakeSession();
  let pageIndex = 0;
  session.post.mockResolvedValue({ status: 200, data: '' });
  session.get.mockImplementation(async (url: string) => {
    if (url === ZIP_API) return { status: 200, data: pages[pageIndex++] };
    if (url.includes('/jobs//j?lvk=')) {
      return detail ? detail(url) : { status: 200, data: ZIP_DETAIL_HTML };
    }
    throw new Error(`unexpected GET ${url}`);
  });
  return session;
}

const zipDetailKeys = (session: Session): string[] =>
  session.get.mock.calls
    .map(([url]: [string]) => url)
    .filter((url) => url.includes('/jobs//j?lvk='))
    .map((url) => url.split('lvk=')[1]);

const zipSearchCalls = (session: Session) =>
  session.get.mock.calls.filter(([url]: [string]) => url === ZIP_API);

describe('ZipRecruiter: detail enrichment stays inside the requested window', () => {
  it('fetches exactly one detail page for resultsWanted 1 on a page of 20 listings', async () => {
    const session = zipSession([zipPage(0, 20)]);
    const result = await new ZipRecruiter({}).scrape(input({ resultsWanted: 1, offset: 0 }));

    expect(zipDetailKeys(session)).toEqual(['k0']);
    expect(result.jobs.map((j) => j.id)).toEqual(['zr-k0']);
    expect(result.jobs[0].description).toContain('Full text');
    expect(result.errors).toBeUndefined();
  });

  it('skips listings before the offset without enriching them and stops when the window is full', async () => {
    const session = zipSession([zipPage(0, 20)]);
    const result = await new ZipRecruiter({}).scrape(input({ resultsWanted: 3, offset: 5 }));

    expect(zipDetailKeys(session)).toEqual(['k5', 'k6', 'k7']);
    expect(result.jobs.map((j) => j.id)).toEqual(['zr-k5', 'zr-k6', 'zr-k7']);
  });

  it('walks the continue token across pages and enriches only the window listings', async () => {
    jest.useFakeTimers();
    const session = zipSession([zipPage(0, 20, 'tok-2'), zipPage(20, 20)]);

    const pending = new ZipRecruiter({}).scrape(input({ resultsWanted: 2, offset: 25 }));
    // The second page is paced by the scraper's own delay; advance past it.
    await jest.advanceTimersByTimeAsync(5000);
    const result = await pending;

    const searches = zipSearchCalls(session);
    expect(searches).toHaveLength(2);
    expect(searches[1][1].params.continue_from).toBe('tok-2');
    expect(zipDetailKeys(session)).toEqual(['k25', 'k26']);
    expect(result.jobs.map((j) => j.id)).toEqual(['zr-k25', 'zr-k26']);
  });

  it('slides to the next listing on the same page when a windowed listing fails to process', async () => {
    const pages = [zipPage(0, 20)];
    // A non-string employment_type makes processJob throw for that listing only.
    (pages[0].jobs[1] as { employment_type: unknown }).employment_type = 42;
    const session = zipSession(pages);
    const result = await new ZipRecruiter({}).scrape(input({ resultsWanted: 2, offset: 0 }));

    expect(result.jobs.map((j) => j.id)).toEqual(['zr-k0', 'zr-k2']);
    expect(zipDetailKeys(session)).toEqual(['k0', 'k2']);
    expect(result.errors).toHaveLength(1);
    expect(result.errors?.[0]).toMatch(/^job k1: /);
  });
});

describe('ZipRecruiter: a detail link must stay on ziprecruiter.com', () => {
  type WithUrlBuilder = { jobUrlFor: (listingKey: string) => string };

  function scraperLinkingTo(host: string): ZipRecruiter {
    const scraper = new ZipRecruiter({});
    (scraper as unknown as WithUrlBuilder).jobUrlFor = (key) =>
      `https://${host}/jobs//j?lvk=${key}`;
    return scraper;
  }

  it('does not fetch an off-site link, keeps the job, and records the host only', async () => {
    const session = zipSession([zipPage(0, 1)]);
    const result = await scraperLinkingTo('evil.example').scrape(
      input({ resultsWanted: 1, offset: 0 })
    );

    const fetched = session.get.mock.calls.map(([url]: [string]) => url);
    expect(fetched.some((url) => url.includes('evil.example'))).toBe(false);
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0].description).toBe('<p>Summary 0</p>');
    expect(result.errors).toEqual(['job k0: detail link points off-site (evil.example)']);
    expect(result.errors?.join('\n')).not.toContain('/jobs//j?lvk=');
  });

  it('treats a look-alike host (ziprecruiter.com.evil.example) as off-site', async () => {
    const session = zipSession([zipPage(0, 1)]);
    const result = await scraperLinkingTo('ziprecruiter.com.evil.example').scrape(
      input({ resultsWanted: 1, offset: 0 })
    );

    expect(zipDetailKeys(session)).toEqual([]);
    expect(result.errors).toEqual([
      'job k0: detail link points off-site (ziprecruiter.com.evil.example)',
    ]);
  });

  it('records a failed detail fetch per job and keeps the job', async () => {
    const session = zipSession([zipPage(0, 1)], async () => {
      throw new Error('socket hang up');
    });
    const result = await new ZipRecruiter({}).scrape(input({ resultsWanted: 1, offset: 0 }));

    expect(zipDetailKeys(session)).toEqual(['k0']);
    expect(result.jobs.map((j) => j.id)).toEqual(['zr-k0']);
    expect(result.errors).toEqual(['job k0: description fetch failed: socket hang up']);
  });
});

// ---------------------------------------------------------------------------
// Glassdoor
// ---------------------------------------------------------------------------

function gdListing(id: number) {
  return {
    jobview: {
      header: {
        employerNameFromSearch: 'Acme',
        jobTitleText: `Job ${id}`,
        locationName: 'Austin, TX',
        locationType: 'C',
        ageInDays: 1,
        employer: { id: 7, name: 'Acme' },
      },
      job: { listingId: id, jobTitleText: `Job ${id}` },
    },
  };
}

function gdPage(from: number, count: number, nextPage?: number) {
  return {
    data: {
      jobListings: {
        jobListings: Array.from({ length: count }, (_, i) => gdListing(from + i)),
        paginationCursors: nextPage ? [{ pageNumber: nextPage, cursor: `cursor-${nextPage}` }] : [],
      },
    },
  };
}

/** One answer of a batched description query. */
function gdDetail(id: number): unknown {
  return { data: { jobview: { job: { description: `<p>Detail ${id}</p>` } } } };
}
const gdDetails = (ids: number[]): unknown => ({ status: 200, data: ids.map(gdDetail) });

type SearchBody = {
  pageNumber: number;
  pageCursor: string | null;
  locationId?: number;
  locationType?: string;
  filterParams: Array<{ filterKey: string; values: string }>;
};
type DetailBody = Array<{ variables: { jl: number } }>;

const GD_SEARCH = 'https://www.glassdoor.com/job-search-next/bff/jobSearchResultsQuery';
const GD_GRAPH = 'https://www.glassdoor.com/graph';

/** Mock a Glassdoor session: location over GET, search + detail over POST. */
function glassdoorSession(
  pages: Record<number, unknown>,
  details: (ids: number[]) => Promise<unknown> | unknown = gdDetails,
  locations: unknown = [{ locationId: 1139, locationType: 'C' }]
) {
  const session = fakeSession();
  session.get.mockImplementation(async (url: string) => {
    if (url === 'https://www.glassdoor.com/autocomplete/location') {
      return { status: 200, data: locations };
    }
    throw new Error(`unexpected GET ${url}`);
  });
  session.post.mockImplementation(async (url: string, body: unknown) => {
    if (url === GD_SEARCH) {
      const page = pages[(body as SearchBody).pageNumber];
      if (!page) throw new Error(`no fixture for page ${(body as SearchBody).pageNumber}`);
      return { status: 200, data: page };
    }
    if (url === GD_GRAPH) return details((body as DetailBody).map((q) => q.variables.jl));
    throw new Error(`unexpected POST ${url}`);
  });
  return session;
}

const postsTo = <T>(session: Session, url: string): T[] =>
  session.post.mock.calls.filter(([u]: [string]) => u === url).map(([, body]: [string, T]) => body);

const gdSearches = (session: Session): SearchBody[] => postsTo<SearchBody>(session, GD_SEARCH);

/** The listing ids of each description request, one array per request. */
const gdDetailBatches = (session: Session): number[][] =>
  postsTo<DetailBody>(session, GD_GRAPH).map((body) => body.map((q) => q.variables.jl));
const gdDetailIds = (session: Session): number[] => gdDetailBatches(session).flat();

describe('Glassdoor: request shape', () => {
  it('connects with the browser handshake, scoped to the board', async () => {
    glassdoorSession({ 1: gdPage(1, 1) });
    await new Glassdoor({}).scrape(input({ resultsWanted: 1 }));
    expect(createSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ browserTls: true, siteDomain: 'glassdoor.com' })
    );
  });

  it('searches the resolved location with every supported filter', async () => {
    const session = glassdoorSession({ 1: gdPage(1, 1) });
    const result = await new Glassdoor({}).scrape(
      input({
        resultsWanted: 1,
        distance: 30,
        hoursOld: 72,
        easyApply: true,
        jobType: 'fulltime' as ScraperInput['jobType'],
      })
    );
    expect(session.get.mock.calls[0][1].params).toMatchObject({ term: 'Austin, TX' });
    const [search] = gdSearches(session);
    expect(search).toMatchObject({ locationId: 1139, locationType: 'CITY' });
    expect(search.filterParams).toEqual(
      expect.arrayContaining([
        // The board offers fixed radii: round up so nothing in range is lost.
        { filterKey: 'radius', values: '50' },
        { filterKey: 'fromAge', values: '3' },
        { filterKey: 'applicationType', values: '1' },
        { filterKey: 'jobType', values: 'fulltime' },
      ])
    );
    expect(result.unsupportedOptions ?? []).toEqual([]);
  });

  it('searches the whole country when no location is given, not remote jobs only', async () => {
    const session = glassdoorSession({ 1: gdPage(1, 1) });
    const result = await new Glassdoor({}).scrape(
      input({ resultsWanted: 1, location: undefined, distance: 50 })
    );
    expect(session.get).not.toHaveBeenCalled();
    const [search] = gdSearches(session);
    expect(search.locationId).toBeUndefined();
    expect(search.filterParams).toEqual([]);
    expect(result.jobs[0].isRemote).toBe(false);
    // A radius needs a city to be around.
    expect(result.unsupportedOptions).toEqual(['distance']);
  });

  it('filters a remote search within the location, and marks its jobs remote', async () => {
    const session = glassdoorSession({ 1: gdPage(1, 1) });
    const result = await new Glassdoor({}).scrape(input({ resultsWanted: 1, isRemote: true }));
    expect(gdSearches(session)[0]).toMatchObject({
      locationId: 1139,
      filterParams: [{ filterKey: 'remoteWorkType', values: '1' }],
    });
    // Most remote listings still name the employer's city.
    expect(result.jobs[0].isRemote).toBe(true);
  });

  it('does not take a statewide listing for a remote one', async () => {
    const page = gdPage(1, 2) as {
      data: { jobListings: { jobListings: Array<{ jobview: { header: object } }> } };
    };
    const [texas, remote] = page.data.jobListings.jobListings;
    Object.assign(texas.jobview.header, { locationType: 'S', locationName: 'Texas' });
    Object.assign(remote.jobview.header, { locationType: 'S', locationName: 'Remote' });
    glassdoorSession({ 1: page });
    const { jobs } = await new Glassdoor({}).scrape(input({ resultsWanted: 2 }));
    expect(jobs[0]).toMatchObject({ isRemote: false, location: { state: 'Texas' } });
    expect(jobs[1]).toMatchObject({ isRemote: true, location: null });
  });

  it('reports an unknown location as an error', async () => {
    glassdoorSession({}, gdDetails, []);
    await expect(new Glassdoor({}).scrape(input({ location: 'Nowhereville' }))).rejects.toThrow(
      /Location 'Nowhereville' not found/
    );
  });

  it('reports a location lookup that is not a list as an error, not as "not found"', async () => {
    glassdoorSession({}, gdDetails, '<html>Security | Glassdoor</html>');
    await expect(new Glassdoor({}).scrape(input({}))).rejects.toThrow(/location lookup/i);
  });
});

describe('Glassdoor: visitor cookie', () => {
  it('sends the gdId cookie the search response set with the description requests', async () => {
    const cookies: unknown[] = [];
    const session: Session = glassdoorSession({}, (ids) => {
      cookies.push(session.defaults.headers.cookie);
      return gdDetails(ids);
    });
    const post = session.post.getMockImplementation() as (u: string, b: unknown) => unknown;
    session.post.mockImplementation(async (url: string, body: unknown) =>
      url === GD_SEARCH
        ? {
            status: 200,
            headers: { 'set-cookie': ['gdId=abc-1; Path=/; Secure', '__cf_bm=zz; Path=/'] },
            data: gdPage(1, 2),
          }
        : post(url, body)
    );
    const result = await new Glassdoor({}).scrape(input({ resultsWanted: 2 }));
    expect(cookies).toEqual(['gdId=abc-1']);
    expect(result.jobs.map((j) => j.description)).toEqual(['<p>Detail 1</p>', '<p>Detail 2</p>']);
  });
});

describe('Glassdoor: offset walks from page 1 with the board cursors', () => {
  it('sends page 1 with a null cursor first, then page 2 with the cursor page 1 returned', async () => {
    const session = glassdoorSession({ 1: gdPage(1, 30, 2), 2: gdPage(31, 30, 3) });
    const result = await new Glassdoor({}).scrape(input({ resultsWanted: 2, offset: 30 }));

    expect(gdSearches(session)).toEqual([
      expect.objectContaining({ pageNumber: 1, pageCursor: null }),
      expect.objectContaining({ pageNumber: 2, pageCursor: 'cursor-2' }),
    ]);
    expect(gdDetailIds(session)).toEqual([31, 32]);
    expect(result.jobs.map((j) => j.id)).toEqual(['gd-31', 'gd-32']);
  });

  it('fetches exactly one description for resultsWanted 1 on a page of 30 listings', async () => {
    const session = glassdoorSession({ 1: gdPage(1, 30, 2) });
    const result = await new Glassdoor({}).scrape(input({ resultsWanted: 1, offset: 0 }));

    expect(gdSearches(session)).toHaveLength(1);
    expect(gdDetailIds(session)).toEqual([1]);
    expect(result.jobs.map((j) => j.id)).toEqual(['gd-1']);
    expect(result.jobs[0].description).toBe('<p>Detail 1</p>');
  });

  it('honors an intra-page offset exactly', async () => {
    const session = glassdoorSession({ 1: gdPage(1, 30, 2) });
    const result = await new Glassdoor({}).scrape(input({ resultsWanted: 3, offset: 7 }));

    expect(gdDetailIds(session)).toEqual([8, 9, 10]);
    expect(result.jobs.map((j) => j.id)).toEqual(['gd-8', 'gd-9', 'gd-10']);
  });
});

describe('Glassdoor: descriptions are fetched in batches', () => {
  it('asks for at most 10 per request, the most the board accepts', async () => {
    const session = glassdoorSession({ 1: gdPage(1, 30, 2) });
    const result = await new Glassdoor({}).scrape(input({ resultsWanted: 25 }));

    expect(gdDetailBatches(session).map((ids) => ids.length)).toEqual([10, 10, 5]);
    expect(result.jobs.map((j) => j.description)).toEqual(
      Array.from({ length: 25 }, (_, i) => `<p>Detail ${i + 1}</p>`)
    );
  });

  it('waits as long as the board asks after a 429, then retries once', async () => {
    jest.useFakeTimers();
    let calls = 0;
    const session = glassdoorSession({ 1: gdPage(1, 1) }, (ids) => {
      calls += 1;
      return calls === 1
        ? { status: 429, headers: { 'retry-after': '36' }, data: {} }
        : gdDetails(ids);
    });
    const pending = new Glassdoor({}).scrape(input({ resultsWanted: 1 }));
    await jest.advanceTimersByTimeAsync(35_000);
    expect(gdDetailBatches(session)).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(2_000);
    const result = await pending;
    expect(gdDetailBatches(session)).toHaveLength(2);
    expect(result.jobs[0].description).toBe('<p>Detail 1</p>');
    expect(result.errors).toBeUndefined();
  });

  it('gives up on a second 429, and on one asking for more than a minute or two', async () => {
    jest.useFakeTimers();
    for (const retryAfter of ['1', '3600']) {
      glassdoorSession({ 1: gdPage(1, 1) }, () => ({
        status: 429,
        headers: { 'retry-after': retryAfter },
        data: {},
      }));
      const pending = new Glassdoor({}).scrape(input({ resultsWanted: 1 }));
      await jest.advanceTimersByTimeAsync(5_000);
      expect((await pending).errors).toEqual([
        'job 1: description fetch failed: HTTP 429 (blocked for too many requests)',
      ]);
    }
  });
});

describe('Glassdoor: a failed description fetch is recorded, never swallowed', () => {
  it('records a listing the batch has no answer for and keeps the others', async () => {
    const session = glassdoorSession({ 1: gdPage(1, 2) }, (ids) => ({
      status: 200,
      data: ids.map((id) => (id === 1 ? { data: { jobview: null } } : gdDetail(id))),
    }));
    const result = await new Glassdoor({}).scrape(input({ resultsWanted: 2, offset: 0 }));

    expect(gdDetailIds(session)).toEqual([1, 2]);
    expect(result.jobs.map((j) => j.id)).toEqual(['gd-1', 'gd-2']);
    expect(result.jobs[0].description).toBeNull();
    expect(result.jobs[1].description).toBe('<p>Detail 2</p>');
    expect(result.errors).toEqual([
      expect.stringMatching(/^job 1: description fetch failed: .*shape/),
    ]);
  });

  it('records every job of a batch whose request failed', async () => {
    glassdoorSession({ 1: gdPage(1, 2) }, async () => {
      throw new Error('socket hang up');
    });
    const result = await new Glassdoor({}).scrape(input({ resultsWanted: 2, offset: 0 }));

    expect(result.jobs.map((j) => [j.id, j.description])).toEqual([
      ['gd-1', null],
      ['gd-2', null],
    ]);
    expect(result.errors).toEqual([
      'job 1: description fetch failed: socket hang up',
      'job 2: description fetch failed: socket hang up',
    ]);
  });

  it('records an HTTP failure on the detail query', async () => {
    glassdoorSession({ 1: gdPage(1, 1) }, async () => ({ status: 500, data: 'oops' }));
    const result = await new Glassdoor({}).scrape(input({ resultsWanted: 1, offset: 0 }));

    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0].description).toBeNull();
    expect(result.errors).toEqual(['job 1: description fetch failed: HTTP 500']);
  });

  it('keeps the page it was on when cancelled between description batches', async () => {
    let calls = 0;
    const session = glassdoorSession({ 1: gdPage(1, 30, 2) }, async (ids) => {
      calls += 1;
      if (calls === 1) return gdDetails(ids);
      throw Object.assign(new Error('canceled'), { name: 'CanceledError', code: 'ERR_CANCELED' });
    });
    const result = await new Glassdoor({}).scrape(input({ resultsWanted: 15 }));
    expect(gdSearches(session)).toHaveLength(1);
    expect(result.jobs).toHaveLength(15);
    expect(result.jobs.filter((j) => j.description)).toHaveLength(10);
    expect(result.errors).toHaveLength(5);
  });
});
