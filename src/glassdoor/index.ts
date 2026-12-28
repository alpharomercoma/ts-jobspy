/**
 * Glassdoor Scraper
 *
 * This is a TypeScript port of python-jobspy
 * Original: https://github.com/speedyapply/JobSpy
 */

import type { AxiosInstance } from 'axios';
import {
  type JobPost,
  type JobResponse,
  type ScraperInput,
  Site,
  Country,
  DescriptionFormat,
  type Scraper,
  getGlassdoorUrl,
} from '../model';
import { GlassdoorException, RateLimitException } from '../exception';
import {
  createSession,
  createLogger,
  markdownConverter,
  plainConverter,
  extractEmailsFromText,
  sleep,
} from '../util';
import { HEADERS, JOB_DETAIL_QUERY } from './constant';
import { parseCompensation, parseLocation, getCursorForPage, radiusFor } from './util';

const log = createLogger('Glassdoor');

interface GlassdoorJobView {
  header: {
    employerNameFromSearch: string;
    jobTitleText: string;
    locationName: string;
    locationType: string;
    ageInDays?: number;
    payPeriod?: string;
    payPeriodAdjustedPay?: {
      p10?: number;
      p50?: number;
      p90?: number;
    };
    payCurrency?: string;
    employer: {
      id: number;
      name: string;
    };
    adOrderSponsorshipLevel?: string;
  };
  job: {
    listingId: number;
    jobTitleText: string;
    description?: string;
  };
  overview?: {
    squareLogoUrl?: string;
  };
}

interface GlassdoorJobListing {
  jobview: GlassdoorJobView;
}

interface GlassdoorApiResponse {
  data: {
    jobListings: {
      jobListings: GlassdoorJobListing[];
      paginationCursors: Array<{ pageNumber: number; cursor: string }>;
    };
  };
  errors?: unknown[];
}

/** The JobDetailQuery body; fields are optional so a changed shape is detected. */
interface GlassdoorDetailResponse {
  data?: { jobview?: { job?: { description?: string | null } } };
}

interface LocationResult {
  locationId: number;
  locationType: 'CITY' | 'STATE' | 'COUNTRY';
}

/** The location lookup's one-letter types, as the search endpoint spells them. */
const LOCATION_TYPES: Record<string, LocationResult['locationType'] | undefined> = {
  C: 'CITY',
  S: 'STATE',
  N: 'COUNTRY',
};

/** A listing that survived dedupe, with its index on the page for error labels. */
interface PageListing {
  jobData: GlassdoorJobListing;
  index: number;
}

/** One search page after windowing: what was enriched, passed over, and seen. */
interface PageResult {
  jobs: JobPost[];
  /** Leading unique listings passed over (never enriched) to honor the offset. */
  skipped: number;
  /** Raw listings the board returned on this page, before windowing. */
  listingCount: number;
  nextCursor: string | null;
  errors: string[];
}

export class Glassdoor implements Scraper {
  site = Site.GLASSDOOR;
  proxies?: string[];
  caCert?: string;
  userAgent?: string;

  private readonly jobsPerPage = 30;
  private readonly maxPages = 30;

  // Descriptions come from a second endpoint that allows about 27 requests a
  // minute but answers up to 10 listings in each (15 is refused with 413).
  private readonly descriptionsPerRequest = 10;
  // Longest Retry-After worth waiting out; its window is one minute.
  private readonly maxRetryAfterSeconds = 90;

  private session: AxiosInstance | null = null;
  private scraperInput: ScraperInput | null = null;
  private baseUrl = '';
  private seenUrls = new Set<string>();

  constructor(options: { proxies?: string[]; caCert?: string; userAgent?: string } = {}) {
    this.proxies = options.proxies;
    this.caCert = options.caCert;
    this.userAgent = options.userAgent;
  }

  async scrape(input: ScraperInput): Promise<JobResponse> {
    // Do NOT silently cap resultsWanted here: the site's hard cap
    // (maxPages * jobsPerPage) is enforced naturally by the page loop below,
    // which never collects more than the requested window.
    this.scraperInput = input;
    this.seenUrls.clear();

    try {
      this.baseUrl = getGlassdoorUrl(input.country ?? Country.USA);
    } catch {
      // Do not silently fall back to the US site: returning US jobs for, say, a
      // Bangladesh request is dishonest. Fail clearly so meta reports an error.
      throw new GlassdoorException(
        `Glassdoor is not available for country '${input.country ?? Country.USA}'`
      );
    }

    this.session = createSession({
      siteDomain: new URL(this.baseUrl).hostname.replace(/^www\./, ''),
      proxies: this.proxies,
      caCert: this.caCert,
      hasRetry: true,
      userAgent: this.userAgent,
      // Cloudflare answers Node's default handshake with 403 whatever we send.
      browserTls: true,
    });

    const origin = this.baseUrl.replace(/\/$/, '');
    const headers: Record<string, string> = {
      ...HEADERS,
      origin,
      referer: `${origin}/Job/index.htm`,
    };

    if (this.userAgent) {
      headers['user-agent'] = this.userAgent;
    }

    if (this.session.defaults.headers) {
      Object.assign(this.session.defaults.headers, headers);
    }

    // Get location. A failure here happens before any jobs are collected, so
    // getLocation throws (RateLimit/Glassdoor) rather than returning empty.
    const location = await this.getLocation(input.location ?? '');

    const jobList: JobPost[] = [];
    const errors: string[] = [];
    const resultsWanted = input.resultsWanted ?? 15;
    const offset = input.offset ?? 0;

    // Glassdoor pages are addressed by opaque cursors that each page hands out
    // for the next one, so an offset cannot jump straight to its page. Walk
    // from page 1 (null cursor), pass over the first `offset` listings without
    // enriching them, and enrich only until the window is full. jobList then
    // holds exactly [offset, offset + resultsWanted) of the board's order;
    // maxPages is the site's hard cap on how deep the walk may go.
    let cursor: string | null = null;
    let skipped = 0;

    for (let page = 1; page <= this.maxPages; page++) {
      if (jobList.length >= resultsWanted) break;

      log.info(`search page: ${page} (collected ${jobList.length} / ${resultsWanted})`);

      let result: PageResult;
      try {
        result = await this.fetchJobsPage(
          location,
          page,
          cursor,
          offset - skipped,
          resultsWanted - jobList.length
        );
      } catch (e) {
        // Nothing collected yet: the whole scrape failed. Partially collected:
        // report what we have, but record the interruption honestly.
        if (jobList.length === 0) throw e;
        errors.push(`page ${page}: ${e instanceof Error ? e.message : String(e)}`);
        break;
      }

      skipped += result.skipped;
      jobList.push(...result.jobs);
      errors.push(...result.errors);

      // An empty page means the board has nothing more, whatever the window.
      if (result.listingCount === 0) break;

      // No further cursor (or the API returned the same one): stop paginating.
      // maxPages remains a backstop via the loop bound.
      if (!result.nextCursor || result.nextCursor === cursor) break;
      cursor = result.nextCursor;
    }

    return {
      jobs: jobList,
      ...(errors.length > 0 && { errors }),
      // A radius only means something around a city.
      ...(location?.locationType !== 'CITY' && { unsupportedOptions: ['distance'] }),
    };
  }

  /**
   * Fetch one search page and enrich only the part of it that falls inside the
   * requested window: pass over the first `skip` unique listings, then collect
   * up to `want` jobs. The defaults enrich the whole page.
   */
  private async fetchJobsPage(
    location: LocationResult | null,
    pageNum: number,
    cursor: string | null,
    skip = 0,
    want = this.jobsPerPage
  ): Promise<PageResult> {
    if (!this.session || !this.scraperInput) {
      return { jobs: [], skipped: 0, listingCount: 0, nextCursor: null, errors: [] };
    }

    const payload = this.searchPayload(this.scraperInput, location, pageNum, cursor);

    // Do NOT swallow transport/HTTP errors here: the caller (scrape) decides
    // whether an interruption fails the whole scrape (nothing collected) or is
    // reported via errors[] (partial). Let exceptions propagate.
    const response = await this.session.post<GlassdoorApiResponse>(
      `${this.baseUrl}job-search-next/bff/jobSearchResultsQuery`,
      payload,
      { timeout: 15000, signal: this.scraperInput.signal }
    );

    if (response.status < 200 || response.status >= 400) {
      if (response.status === 429) {
        throw new RateLimitException(
          'Glassdoor',
          'Glassdoor responded with HTTP 429 (blocked for too many requests)'
        );
      }
      throw new GlassdoorException(`Glassdoor responded with status code ${response.status}`);
    }

    // The description endpoint answers 403 to a client without this visitor id,
    // which the board sets on the first search response.
    const visitor = response.headers?.['set-cookie']?.find((c) => c.startsWith('gdId='));
    if (visitor && this.session.defaults.headers) {
      Object.assign(this.session.defaults.headers, { cookie: visitor.split(';')[0] });
    }

    // A bot-block often returns HTTP 200 with an HTML body instead of JSON.
    // That is a block, not an empty result, so fail rather than let it
    // masquerade as a clean 'empty' page.
    const resJson: GlassdoorApiResponse | null = response.data;
    if (typeof resJson !== 'object' || resJson === null) {
      throw new GlassdoorException(
        'Glassdoor returned a non-JSON payload (likely a bot-block interstitial)'
      );
    }

    // Only a non-empty GraphQL errors array is a real failure; `errors: []` is a
    // successful response and must not throw.
    if (resJson.errors && resJson.errors.length > 0) {
      throw new GlassdoorException('Error encountered in Glassdoor API response');
    }

    // The listings path must exist: a 200 whose JSON lacks it is an API/schema
    // change (or a stub returned to a blocked client), not an empty page. Only
    // an explicit empty jobListings array is a genuinely empty result.
    const listings: unknown = resJson.data?.jobListings?.jobListings;
    if (!Array.isArray(listings)) {
      throw new GlassdoorException(
        'Glassdoor response shape is unrecognized: data.jobListings.jobListings is missing (schema changed or request blocked)'
      );
    }
    const jobsData = listings;

    // Dedupe before any network work so window positions count unique listings
    // in board order, then pass over the offset without enriching it. A listing
    // without an id stays in so processJob records it as malformed rather than
    // letting such rows collapse into one dedupe key.
    const fresh: PageListing[] = [];
    (jobsData as GlassdoorJobListing[]).forEach((jobData, index) => {
      const id = jobData?.jobview?.job?.listingId;
      if (id !== undefined) {
        const jobUrl = this.jobUrlFor(id);
        if (this.seenUrls.has(jobUrl)) return;
        this.seenUrls.add(jobUrl);
      }
      fresh.push({ jobData, index });
    });
    const skipped = Math.min(skip, fresh.length);
    const { jobs, errors } = await this.enrichWindow(fresh.slice(skipped), want);

    const nextCursor = getCursorForPage(
      resJson.data.jobListings.paginationCursors ?? [],
      pageNum + 1
    );

    return { jobs, skipped, listingCount: jobsData.length, nextCursor, errors };
  }

  /**
   * Turn listings into jobs, in board order, until `want` are collected or the
   * listings run out. Each batch is sized to the remaining deficit, so a
   * listing that fails to process is replaced by the next one on the page and
   * no description outside the window is ever fetched.
   */
  private async enrichWindow(
    listings: PageListing[],
    want: number
  ): Promise<{ jobs: JobPost[]; errors: string[] }> {
    const jobs: JobPost[] = [];
    const errors: string[] = [];
    let index = 0;

    while (jobs.length < want && index < listings.length) {
      const size = Math.min(want - jobs.length, this.descriptionsPerRequest);
      const batch: Array<{ id: number; job: JobPost }> = [];
      for (const { jobData, index: pageIndex } of listings.slice(index, index + size)) {
        const id = jobData?.jobview?.job?.listingId;
        try {
          batch.push({ id, job: this.processJob(jobData) });
        } catch (e) {
          // A single malformed listing (unexpected nested shape) must not kill
          // the page or the scrape - record and continue.
          errors.push(
            `job ${id ?? `#${pageIndex}`}: ${e instanceof Error ? e.message : String(e)}`
          );
        }
      }
      index += size;
      if (batch.length > 0) await this.addDescriptions(batch, errors);
      jobs.push(...batch.map(({ job }) => job));
    }

    return { jobs, errors };
  }

  /** Canonical listing URL: the dedupe key and the job's public link. */
  private jobUrlFor(jobId: number): string {
    return `${this.baseUrl}job-listing/j?jl=${jobId}`;
  }

  /** Build a JobPost from one search listing, which carries no description. */
  private processJob(jobData: GlassdoorJobListing): JobPost {
    const jobId = jobData.jobview.job.listingId;
    const jobUrl = this.jobUrlFor(jobId);

    const job = jobData.jobview;
    const title = job.job.jobTitleText;
    const companyName = job.header.employerNameFromSearch;
    const companyId = job.header.employer.id;
    const locationName = job.header.locationName ?? '';
    const locationTypeVal = job.header.locationType ?? '';
    const ageInDays = job.header.ageInDays;

    // A remote search returns only remote jobs, but most still name the
    // employer's city, so the listing alone cannot tell.
    let isRemote = this.scraperInput?.isRemote ?? false;
    let location = null;

    let datePosted: Date | null = null;
    if (typeof ageInDays === 'number') {
      datePosted = new Date();
      datePosted.setDate(datePosted.getDate() - ageInDays);
    }

    // "Remote" is itself a state-level place on Glassdoor, next to real ones
    // such as "Texas".
    if (locationName === 'Remote') {
      isRemote = true;
    } else {
      location = locationTypeVal === 'S' ? { state: locationName } : parseLocation(locationName);
    }

    const compensation = parseCompensation(job.header);

    const companyUrl = `${this.baseUrl}Overview/W-EI_IE${companyId}.htm`;
    const companyLogo = job.overview?.squareLogoUrl ?? null;
    const listingType = (job.header.adOrderSponsorshipLevel ?? '').toLowerCase();

    return {
      id: `gd-${jobId}`,
      title,
      companyUrl: companyId ? companyUrl : null,
      companyName,
      datePosted,
      jobUrl,
      location,
      compensation,
      isRemote,
      description: null,
      companyLogo,
      listingType,
    };
  }

  /**
   * Fetch the batch's descriptions in one request. A failure keeps the jobs
   * (description null) and is recorded per job, never swallowed, so the site
   * cannot report 'ok' while enrichment silently failed. That includes a
   * cancellation: later requests on the aborted signal fail at once, so the
   * scrape still ends promptly, with the jobs it already had.
   */
  private async addDescriptions(
    batch: Array<{ id: number; job: JobPost }>,
    errors: string[]
  ): Promise<void> {
    const record = (id: number, reason: string) =>
      errors.push(`job ${id}: description fetch failed: ${reason}`);

    let answers: GlassdoorDetailResponse[];
    try {
      answers = await this.fetchDescriptions(batch.map(({ id }) => id));
    } catch (e) {
      for (const { id } of batch) record(id, e instanceof Error ? e.message : String(e));
      return;
    }

    batch.forEach(({ id, job }, i) => {
      const detail = answers[i]?.data?.jobview?.job;
      if (!detail) {
        record(id, 'JobDetailQuery response shape is unrecognized (schema changed)');
      } else if (typeof detail.description === 'string') {
        job.description = this.formatDescription(detail.description);
        job.emails = extractEmailsFromText(job.description);
      }
    });
  }

  /** One answer per id, in the same order. Throws when the request as a whole failed. */
  private async fetchDescriptions(
    ids: number[],
    retried = false
  ): Promise<GlassdoorDetailResponse[]> {
    if (!this.session) {
      throw new GlassdoorException('Glassdoor session not initialized');
    }
    const signal = this.scraperInput?.signal;
    const response = await this.session.post<GlassdoorDetailResponse[]>(
      `${this.baseUrl}graph`,
      ids.map((jl) => ({
        operationName: 'JobDetailQuery',
        variables: { jl, queryString: 'q', pageTypeEnum: 'SERP' },
        query: JOB_DETAIL_QUERY,
      })),
      { signal }
    );

    if (response.status === 429) {
      const wait = Number(response.headers?.['retry-after']);
      if (!retried && wait > 0 && wait <= this.maxRetryAfterSeconds) {
        log.info(`Glassdoor asked for a ${wait}s pause`);
        await sleep(wait * 1000, signal);
        return this.fetchDescriptions(ids, true);
      }
      throw new GlassdoorException('HTTP 429 (blocked for too many requests)');
    }
    if (response.status < 200 || response.status >= 400) {
      throw new GlassdoorException(`HTTP ${response.status}`);
    }
    if (!Array.isArray(response.data)) {
      throw new GlassdoorException(
        'JobDetailQuery response shape is unrecognized (schema changed or request blocked)'
      );
    }
    return response.data;
  }

  /** Convert to the requested format; HTML is left as it came. */
  private formatDescription(html: string): string {
    const format = this.scraperInput?.descriptionFormat;
    if (format === DescriptionFormat.MARKDOWN) return markdownConverter(html) ?? html;
    if (format === DescriptionFormat.PLAIN) return plainConverter(html) ?? html;
    return html;
  }

  /** Resolves null for a search with no location: the whole country. */
  private async getLocation(location: string): Promise<LocationResult | null> {
    if (!location) return null;

    if (!this.session) {
      throw new GlassdoorException('Glassdoor session not initialized');
    }

    // This runs before any jobs are collected, so failures throw (honesty):
    // an unrecoverable error must fail the scrape, not return empty.
    const response = await this.session.get(`${this.baseUrl}autocomplete/location`, {
      params: { locationTypeFilters: 'CITY,STATE,COUNTRY', caller: 'jobs', term: location },
      signal: this.scraperInput?.signal,
    });

    if (response.status < 200 || response.status >= 400) {
      if (response.status === 429) {
        throw new RateLimitException(
          'Glassdoor',
          'Glassdoor responded with HTTP 429 (blocked for too many requests)'
        );
      }
      throw new GlassdoorException(`Glassdoor responded with status code ${response.status}`);
    }

    const matches: unknown = response.data;
    if (!Array.isArray(matches)) {
      throw new GlassdoorException(
        'Glassdoor location lookup returned an unrecognized payload (schema changed or request blocked)'
      );
    }
    const match = matches[0] as { locationId: number; locationType: string } | undefined;
    if (!match) {
      throw new GlassdoorException(`Location '${location}' not found on Glassdoor`);
    }

    const locationType = LOCATION_TYPES[match.locationType];
    if (!locationType) {
      throw new GlassdoorException(
        `Glassdoor location lookup returned an unknown location type '${match.locationType}'`
      );
    }
    return { locationId: match.locationId, locationType };
  }

  private searchPayload(
    input: ScraperInput,
    location: LocationResult | null,
    pageNum: number,
    cursor: string | null
  ): Record<string, unknown> {
    const filterParams: Array<{ filterKey: string; values: string }> = [];
    const filter = (filterKey: string, values: string) => filterParams.push({ filterKey, values });

    if (input.easyApply) filter('applicationType', '1');
    if (input.isRemote) filter('remoteWorkType', '1');
    if (input.hoursOld) {
      filter('fromAge', String(Math.max(Math.floor(input.hoursOld / 24), 1)));
    }
    if (input.jobType) filter('jobType', input.jobType);
    if (input.distance !== undefined && location?.locationType === 'CITY') {
      filter('radius', radiusFor(input.distance));
    }

    return {
      excludeJobListingIds: [],
      filterParams,
      keyword: input.searchTerm ?? '',
      numJobsToShow: this.jobsPerPage,
      ...location,
      originalPageUrl: `${this.baseUrl}Job/index.htm`,
      pageCursor: cursor,
      pageNumber: pageNum,
      pageType: 'SERP',
      parameterUrlInput: '',
      seoUrl: false,
    };
  }
}
