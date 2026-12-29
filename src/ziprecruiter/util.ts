/**
 * ZipRecruiter scraper utilities
 */

import { Country, type JobPost, JobType, type ScraperInput } from '../model';
import { boardUrl, getEnumFromJobType, parsePay, parseRelativeDate } from '../util';

/**
 * Build query parameters for ZipRecruiter API
 */
export function addParams(scraperInput: ScraperInput): Record<string, string | number> {
  const params: Record<string, string | number> = {
    search: scraperInput.searchTerm ?? '',
    location: scraperInput.location ?? '',
  };

  if (scraperInput.hoursOld) {
    params.days = Math.max(Math.floor(scraperInput.hoursOld / 24), 1);
  }

  const jobTypeMap: Record<JobType, string> = {
    [JobType.FULL_TIME]: 'full_time',
    [JobType.PART_TIME]: 'part_time',
    [JobType.CONTRACT]: 'contract',
    [JobType.TEMPORARY]: 'temporary',
    [JobType.INTERNSHIP]: 'internship',
    [JobType.PER_DIEM]: 'per_diem',
    [JobType.NIGHTS]: 'nights',
    [JobType.OTHER]: 'other',
    [JobType.SUMMER]: 'summer',
    [JobType.VOLUNTEER]: 'volunteer',
  };

  if (scraperInput.jobType) {
    params.employment_type = jobTypeMap[scraperInput.jobType] ?? scraperInput.jobType;
  }

  if (scraperInput.easyApply) {
    params.zipapply = 1;
  }

  if (scraperInput.isRemote) {
    params.remote = 1;
  }

  if (scraperInput.distance !== undefined) {
    params.radius = scraperInput.distance;
  }

  // Filter out empty/null values
  return Object.fromEntries(
    Object.entries(params).filter(([_, v]) => v !== null && v !== undefined && v !== '')
  );
}

/**
 * Get JobType enum from string
 */
export function getJobTypeEnum(jobTypeStr: string): JobType[] | null {
  const jobType = getEnumFromJobType(jobTypeStr);
  return jobType ? [jobType] : null;
}

/** A search result as the site's own page carries it, reduced to what is read here. */
interface JobCard {
  listingKey: string;
  title: string;
  company?: { name?: string };
  companyLogo?: { logoUrl?: string };
  shortDescription?: string;
  location?: { city?: string; stateCode?: string; displayName?: string };
  rawCanonicalZipJobPageUrl?: string;
  display?: {
    rollingPostedAt?: string;
    pay?: { text?: string };
    employmentTypes?: { fullDisplay?: string };
    locationTypesV2?: { fullDisplay?: string };
  };
}

/**
 * The results a page embeds for its own scripts, or null when it has none (a
 * challenge page, or a new layout). Next.js streams them as string chunks that
 * split anywhere, so they are joined before the list is cut out.
 */
export function readJobCards(html: string): { cards: JobCard[]; total: number } | null {
  const data = [...html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)]
    .map(([, chunk]) => JSON.parse(chunk) as string)
    .join('');
  const total = data.match(/"totalListings":(\d+)/);
  const key = '"jobCards":';
  const start = data.indexOf(key) + key.length;
  if (!total || start < key.length) return null;

  let depth = 0;
  // Strings are matched whole, so a bracket inside one does not count.
  for (const { 0: token, index } of data.slice(start).matchAll(/"(?:[^"\\]|\\.)*"|[[\]]/g)) {
    if (token === '[') depth += 1;
    else if (token === ']' && --depth === 0) {
      const cards = JSON.parse(data.slice(start, start + index + 1)) as JobCard[];
      return { cards, total: Number(total[1]) };
    }
  }
  return null;
}

/** The description is the search summary: the page loads the full text one job at a time. */
export function cardToJob(card: JobCard, baseUrl: string): JobPost {
  if (!card.listingKey || !card.title) throw new Error('card has no listing key or title');
  const { display = {}, location } = card;
  const isUs = /\bUS\b/.test(location?.displayName ?? '');
  // The stream escapes a leading "$" as "$$".
  const pay = parsePay(display.pay?.text?.replace(/^\$\$/, '$'));
  const types = (display.employmentTypes?.fullDisplay ?? '')
    .split(',')
    .map((type) => getEnumFromJobType(type.trim()))
    .filter((type): type is JobType => type !== null);
  return {
    id: `zr-${card.listingKey}`,
    title: card.title,
    companyName: card.company?.name || null,
    companyLogo: card.companyLogo?.logoUrl || null,
    jobUrl: boardUrl(
      card.rawCanonicalZipJobPageUrl || `/jobs//j?lvk=${card.listingKey}`,
      baseUrl,
      'ziprecruiter.com'
    ),
    location: {
      city: location?.city || undefined,
      state: location?.stateCode || undefined,
      ...(isUs && { country: Country.USA }),
    },
    jobType: types.length > 0 ? types : null,
    isRemote: /remote/i.test(display.locationTypesV2?.fullDisplay ?? ''),
    compensation: pay && { ...pay, ...(isUs && { currency: 'USD' }) },
    datePosted: parseRelativeDate(display.rollingPostedAt),
    description: card.shortDescription || null,
  };
}
