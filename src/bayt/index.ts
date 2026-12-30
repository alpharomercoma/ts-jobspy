/**
 * Bayt Job Scraper
 *
 * This is a TypeScript port of python-jobspy
 * Original: https://github.com/speedyapply/JobSpy
 */

import type { AxiosInstance } from 'axios';
import * as cheerio from 'cheerio';
import type { AnyNode } from 'domhandler';
import { BrowserTab } from '../browser';
import { type JobPost, type JobResponse, type ScraperInput, Site, type Scraper } from '../model';
import { boardUrl, createSession, createLogger, randomDelay, loadHtml } from '../util';
import { BaytException, JobSpyException, RateLimitException } from '../exception';
import { parseLocation, parseSalary } from './util';

const log = createLogger('Bayt');

/**
 * A single job-listing DOM node as returned by cheerio's `toArray()`. Bayt
 * loads each node individually to scope the per-listing selectors below.
 */
type BaytJobElement = AnyNode;

const NO_MATCHES = /no jobs matching/i;

export class BaytScraper implements Scraper {
  site = Site.BAYT;
  proxies?: string[];
  caCert?: string;
  userAgent?: string;

  private readonly baseUrl = 'https://www.bayt.com';
  private readonly delay = 2;
  private readonly bandDelay = 3;

  constructor(options: { proxies?: string[]; caCert?: string; userAgent?: string } = {}) {
    this.proxies = options.proxies;
    this.caCert = options.caCert;
    this.userAgent = options.userAgent;
  }

  async scrape(input: ScraperInput): Promise<JobResponse> {
    const session = createSession({
      siteDomain: 'bayt.com',
      proxies: this.proxies,
      caCert: this.caCert,
      userAgent: this.userAgent,
      hasRetry: true,
      // Cloudflare answers Node's default handshake with 403 whatever we send.
      browserTls: true,
    });
    let tab: BrowserTab | undefined;
    const getHtml = async (url: string): Promise<string> => {
      if (!tab) {
        const html = await this.requestPage(session, url, input);
        if (html !== null) return html;
        // Refused: read this page and the ones after it in the caller's Chrome.
        tab = await BrowserTab.open(input.browserUrl as string, {
          siteDomain: /(^|\.)bayt\.com$/,
          timeoutMs: 30_000,
          signal: input.signal,
        });
      }
      return this.readPage(tab, url);
    };
    try {
      return await this.collect(input, getHtml);
    } finally {
      tab?.close();
    }
  }

  private async collect(
    input: ScraperInput,
    getHtml: (url: string) => Promise<string>
  ): Promise<JobResponse> {
    // Bayt's search only accepts a keyword query and page number, so these
    // filters are structurally unsupported. Declare them unconditionally; the
    // orchestrator intersects this list with the options the caller actually
    // set before surfacing them in meta.sites[].unsupportedOptions.
    const unsupportedOptions: string[] = [
      'location',
      'distance',
      'jobType',
      'isRemote',
      'easyApply',
      'hoursOld',
    ];

    const jobList: JobPost[] = [];
    const errors: string[] = [];
    const seenIds = new Set<string>();
    const resultsWanted = input.resultsWanted ?? 10;
    const offset = input.offset ?? 0;
    // Bayt paginates page-by-page with no guaranteed fixed page size, so rather
    // than jump to a computed start page (which could misalign) collect from
    // page 1 up to offset + resultsWanted and slice the window off at the end.
    const target = offset + resultsWanted;
    let page = 1;
    // Safety cap: stop even if pages keep returning non-empty DOM that yields no
    // parseable jobs, so a selector/layout change can never loop indefinitely.
    const maxPages = 50;

    const finish = (): JobResponse => ({
      jobs: jobList.slice(offset, offset + resultsWanted),
      ...(errors.length > 0 && { errors }),
      ...(unsupportedOptions.length > 0 && { unsupportedOptions }),
    });

    while (jobList.length < target && page <= maxPages) {
      log.info(`Fetching Bayt jobs page ${page}`);

      let jobElements: BaytJobElement[];
      try {
        // Pace requests between pages. Kept inside this try so that an abort
        // fired during the delay is handled by the same partial-vs-throw logic
        // below instead of propagating out and discarding jobs already collected.
        if (page > 1) {
          await randomDelay(this.delay, this.delay + this.bandDelay, input.signal);
        }
        jobElements = await this.fetchJobs(input.searchTerm ?? '', page, getHtml);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        log.error(`Bayt: Error fetching jobs - ${message}`);
        // Nothing collected yet: the whole scrape failed, so throw. Preserve a
        // typed JobSpy/RateLimit exception; wrap anything else as BaytException.
        if (jobList.length === 0) {
          if (e instanceof JobSpyException) throw e;
          throw new BaytException(message);
        }
        // Partially collected: report what we have, recording the interruption.
        errors.push(`page ${page}: ${message}`);
        return finish();
      }

      if (jobElements.length === 0) {
        break;
      }

      const initialCount = jobList.length;

      for (const job of jobElements) {
        try {
          const jobPost = this.extractJobInfo(job);
          if (jobPost.id && !seenIds.has(jobPost.id)) {
            seenIds.add(jobPost.id);
            jobList.push(jobPost);
            if (jobList.length >= target) {
              break;
            }
          }
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          log.error(`Bayt: Error extracting job info: ${message}`);
          // Surface the drop so a systematically failing parser shows up as a
          // partial result instead of looking like a clean, smaller one.
          errors.push(`page ${page}: extract failed - ${message}`);
        }
      }

      if (jobList.length === initialCount) {
        log.info(`No new jobs found on page ${page}. Ending pagination.`);
        break;
      }

      page += 1;
    }

    // Collected nothing, but the parser errored on every listing it saw: that
    // is a parser break, not an honestly empty search - throw rather than
    // returning a silent empty result.
    if (jobList.length === 0 && errors.length > 0) {
      throw new BaytException(`Bayt: failed to extract any jobs - ${errors[0]}`);
    }

    return finish();
  }

  private async fetchJobs(
    query: string,
    page: number,
    getHtml: (url: string) => Promise<string>
  ): Promise<BaytJobElement[]> {
    // Slug the search term into Bayt's hyphenated path segment and encode it so
    // slashes, '?', '#', '%', or Unicode can't corrupt the URL structure.
    const slug = encodeURIComponent(query.trim().replace(/\s+/g, '-'));
    const url = `${this.baseUrl}/en/international/jobs/${slug}-jobs/?page=${page}`;
    const $ = loadHtml(await getHtml(url));
    const jobListings = $('li[data-js-job]').toArray();
    if (jobListings.length === 0 && !NO_MATCHES.test($.text())) {
      throw new BaytException(
        "Bayt returned a page with no job cards and no 'no jobs matching' notice (layout changed or request blocked)"
      );
    }

    log.debug(`Found ${jobListings.length} job listing elements`);
    return jobListings;
  }

  /** The page, or null when Bayt refuses this client and there is a browser to turn to. */
  private async requestPage(
    session: AxiosInstance,
    url: string,
    { signal, browserUrl }: ScraperInput
  ): Promise<string | null> {
    const { status, data } = await session.get(url, { signal });
    if (status === 429) {
      throw new RateLimitException('Bayt', 'Bayt responded with HTTP 429 (rate limited)');
    }
    if (status === 403) {
      // The browser has a connection of its own: never let it step in for the caller's proxies.
      if (browserUrl && !this.proxies?.length) return null;
      throw new BaytException(
        `Bayt responded with status code 403 (blocked). ${
          browserUrl
            ? 'browserUrl was not used, because the browser would not go through your proxies'
            : 'Set browserUrl to read it through your own Chrome'
        }`
      );
    }
    if (status < 200 || status >= 400) {
      throw new BaytException(`Bayt responded with status code ${status}`);
    }
    return data as string;
  }

  /** A challenge may let a real browser through by itself, so `load` gets its full time to wait. */
  private async readPage(tab: BrowserTab, url: string): Promise<string> {
    const { html } = await tab.load(
      url,
      (p) => p.html.includes('data-js-job') || NO_MATCHES.test(p.html)
    );
    if (/<title>Just a moment/i.test(html)) {
      throw new BaytException(
        'Bayt showed a challenge page instead of results: open bayt.com in the browser at browserUrl, answer it yourself, then run the search again'
      );
    }
    return html;
  }

  /** Throws on a card without its title link or id: that is a layout change, not a skip. */
  private extractJobInfo(jobElement: BaytJobElement): JobPost {
    const $ = cheerio.load(jobElement);

    const link = $('h2 a').first();
    const href = link.attr('href')?.trim();
    if (!href) throw new Error('card has no title link');
    const jobUrl = boardUrl(href, this.baseUrl, 'bayt.com');
    const id = $('li').attr('data-job-id');
    if (!id) throw new Error('card has no job id');

    const label = (name: string) => $(`.jb-label-${name}`).first().text().trim();
    const active = Number(
      $('[data-automation-jobactivedate]').attr('data-automation-jobactivedate')
    );

    return {
      id: `bayt-${id}`,
      title: link.text().trim(),
      companyName: $('div.job-company-location-wrapper').first().text().trim() || null,
      location: parseLocation(label('location')),
      isRemote: label('remote') !== '',
      datePosted: active > 0 ? new Date(active * 1000) : null,
      compensation: parseSalary(label('salary')),
      jobUrl,
    };
  }
}
