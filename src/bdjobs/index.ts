/**
 * BDJobs Scraper
 *
 * Reads the JSON API behind bdjobs.com/h/jobs, which needs no credentials. The
 * HTML search page this scraper was originally ported against is gone.
 */

import type { AxiosInstance } from 'axios';
import { BDJobsException, RateLimitException } from '../exception';
import {
  DescriptionFormat,
  type JobPost,
  type JobResponse,
  type Scraper,
  type ScraperInput,
  Site,
} from '../model';
import {
  createLogger,
  createSession,
  extractEmailsFromText,
  markdownConverter,
  plainConverter,
  randomDelay,
  removeAttributes,
} from '../util';
import { API_URL, JOB_NATURES } from './constant';
import { parseJobTypes, parseLocation, parseSalary } from './util';

const log = createLogger('BDJobs');

const HOUR_MS = 3_600_000;

interface BDJobsListing {
  Jobid: string;
  jobTitle: string;
  companyName?: string | null;
  location?: string | null;
  /** UTC. The listing also carries a deadline, which is not a posting date. */
  publishDate?: string | null;
  JobType?: string | null;
  WorkPlace?: string | null;
  Salary?: string | null;
  logoUrl?: string | null;
}

/** Each field is an HTML fragment, empty when the employer left it out. */
interface BDJobsDetail {
  JobDescription?: string | null;
  EducationRequirements?: string | null;
  experience?: string | null;
  AdditionJobRequirements?: string | null;
}

export class BDJobs implements Scraper {
  site = Site.BDJOBS;
  proxies?: string[];
  caCert?: string;
  userAgent?: string;

  private readonly jobsPerPage = 50;
  private readonly maxPages = 100;
  private readonly delay = 1;
  private readonly bandDelay = 1;

  private session: AxiosInstance | null = null;

  constructor(options: { proxies?: string[]; caCert?: string; userAgent?: string } = {}) {
    this.proxies = options.proxies;
    this.caCert = options.caCert;
    this.userAgent = options.userAgent;
  }

  async scrape(input: ScraperInput): Promise<JobResponse> {
    this.session = createSession({
      siteDomain: 'bdjobs.com',
      proxies: this.proxies,
      caCert: this.caCert,
      userAgent: this.userAgent,
      hasRetry: true,
      retryDelay: 5,
    });

    const offset = input.offset ?? 0;
    const target = offset + (input.resultsWanted ?? 15);
    const oldest = input.hoursOld ? Date.now() - input.hoursOld * HOUR_MS : null;
    const jobNature = input.jobType && JOB_NATURES[input.jobType];

    const posts: JobPost[] = [];
    const errors: string[] = [];
    const seenIds = new Set<string>();

    // Always walk from page 1: hoursOld drops listings after the fact, so an
    // offset cannot be turned into a page number.
    for (let page = 1; posts.length < target && page <= this.maxPages; page++) {
      try {
        if (page > 1) await randomDelay(this.delay, this.delay + this.bandDelay, input.signal);
        const listings = await this.fetchPage(page, jobNature, input);

        const seenBefore = seenIds.size;
        for (const [index, listing] of listings.entries()) {
          const id = String(listing?.Jobid ?? '');
          if (!/^\d+$/.test(id)) {
            // Surface a malformed entry so a changed feed reads as 'partial'.
            errors.push(`page ${page} job ${index}: missing id`);
            continue;
          }
          if (seenIds.has(id)) continue;
          seenIds.add(id);
          const post = this.toPost(id, listing);
          if (oldest && post.datePosted && post.datePosted.getTime() < oldest) continue;
          posts.push(post);
        }

        // Short, or only repeats: the board has nothing more to give.
        if (listings.length < this.jobsPerPage || seenIds.size === seenBefore) break;
      } catch (e) {
        if (posts.length === 0) throw e;
        errors.push(`page ${page}: ${e instanceof Error ? e.message : String(e)}`);
        break;
      }
    }

    if (posts.length === 0 && errors.length > 0) {
      throw new BDJobsException(`BDJobs: no listing could be read - ${errors[0]}`);
    }

    const jobs = posts.slice(offset, target);
    for (const job of jobs) {
      if (input.signal?.aborted) {
        errors.push('interrupted before every description was fetched');
        break;
      }
      const id = String(job.id).replace('bdjobs-', '');
      try {
        await this.addDescription(id, job, input);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        log.warning(`job ${id}: ${message}`);
        errors.push(`job ${id}: details ${message}`);
      }
    }

    return {
      jobs,
      ...(errors.length > 0 && { errors }),
      unsupportedOptions: [
        'location',
        'distance',
        'easyApply',
        ...(input.jobType && !jobNature ? ['jobType'] : []),
      ],
    };
  }

  private async fetchPage(
    page: number,
    jobNature: string | undefined,
    input: ScraperInput
  ): Promise<BDJobsListing[]> {
    const data = await this.get(
      'JobSearch/GetJobSearch',
      {
        keyword: input.searchTerm ?? '',
        pg: page,
        rpp: this.jobsPerPage,
        ToggleJobs: 'true',
        jobNature,
        workplace: input.isRemote ? 1 : undefined,
        // Calendar days in Dhaka with today as 1, so N x 24 hours touch N + 1 days.
        postedWithin: input.hoursOld ? Math.ceil(input.hoursOld / 24) + 1 : undefined,
      },
      input
    );
    // The answer also has a premiumData list: paid placements that ignore the
    // search terms, so they are left out.
    if (!Array.isArray(data)) {
      throw new BDJobsException(
        'BDJobs response shape is unrecognized: the data list is missing (schema changed or request blocked)'
      );
    }
    log.info(`Found ${data.length} jobs on page ${page}`);
    return data as BDJobsListing[];
  }

  private async addDescription(id: string, job: JobPost, input: ScraperInput): Promise<void> {
    const data = await this.get(
      'JobSubsystem/jobDetails',
      { jobId: id, ln: 0, IsCorporate: 'false' },
      input
    );
    const detail = Array.isArray(data) ? (data[0] as BDJobsDetail | undefined) : undefined;
    if (!detail) throw new BDJobsException('are missing from the response');

    const sections: Array<[string, string | null | undefined]> = [
      ['Responsibilities', detail.JobDescription],
      ['Education', detail.EducationRequirements],
      ['Experience', detail.experience],
      ['Additional requirements', detail.AdditionJobRequirements],
    ];
    const html = sections
      .filter(([, body]) => body?.trim())
      .map(([title, body]) => `<h3>${title}</h3>${body}`)
      .join('');
    if (!html) return;

    const clean = removeAttributes(html);
    if (input.descriptionFormat === DescriptionFormat.MARKDOWN) {
      job.description = markdownConverter(clean);
    } else if (input.descriptionFormat === DescriptionFormat.PLAIN) {
      job.description = plainConverter(clean);
    } else {
      job.description = clean;
    }
    job.emails = extractEmailsFromText(job.description ?? null);
  }

  /** GET an API path and return its `data` member, whatever that holds. */
  private async get(
    path: string,
    params: Record<string, string | number | undefined>,
    input: ScraperInput
  ): Promise<unknown> {
    if (!this.session) throw new BDJobsException('BDJobs session was not initialized');
    const response = await this.session.get<{ data?: unknown } | null>(`${API_URL}/${path}`, {
      params,
      timeout: input.requestTimeout ?? 60000,
      signal: input.signal,
    });
    if (response.status === 429) {
      throw new RateLimitException(
        'BDJobs',
        'BDJobs responded with HTTP 429 (blocked for too many requests)'
      );
    }
    if (response.status < 200 || response.status >= 400) {
      throw new BDJobsException(`BDJobs responded with status code ${response.status}`);
    }
    return response.data?.data;
  }

  private toPost(id: string, listing: BDJobsListing): JobPost {
    const published = listing.publishDate ? new Date(listing.publishDate) : null;
    return {
      id: `bdjobs-${id}`,
      title: listing.jobTitle,
      companyName: listing.companyName ?? null,
      jobUrl: `https://bdjobs.com/h/details/${id}`,
      location: parseLocation(listing.location),
      datePosted: published && !Number.isNaN(published.getTime()) ? published : null,
      jobType: parseJobTypes(listing.JobType),
      isRemote: /home/i.test(listing.WorkPlace ?? ''),
      compensation: parseSalary(listing.Salary),
      companyLogo: listing.logoUrl || null,
    };
  }
}
