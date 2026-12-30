/**
 * v3 public options: the schema for scrapeJobs().
 *
 * Every option is validated eagerly with descriptive errors - invalid input
 * throws InvalidInputError instead of silently falling back to a default.
 */

import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { InvalidInputError } from './exception';
import {
  type Country,
  DescriptionFormat,
  getCountryFromString,
  type JobType,
  type Site,
} from './model';
import { getEnumFromValue, mapStrToSite } from './util';

/** All site names accepted by scrapeJobs. */
export type SiteName =
  | 'linkedin'
  | 'indeed'
  | 'ziprecruiter'
  | 'glassdoor'
  | 'google'
  | 'bayt'
  | 'naukri'
  | 'bdjobs';

/**
 * Sites that currently work without proxies or a browser. Glassdoor needs a
 * Node.js built with OpenSSL 3.5 or newer (a current 22, 24 or 26).
 */
export const WORKING_SITES: readonly SiteName[] = [
  'indeed',
  'linkedin',
  'glassdoor',
  'naukri',
  'bdjobs',
] as const;

/**
 * What an omitted `sites` means. Narrower than WORKING_SITES: Naukri and
 * BDJobs each cover one region, and Glassdoor does not run on every Node.js.
 */
const DEFAULT_SITES: readonly SiteName[] = ['indeed', 'linkedin'];

/**
 * Sites that may refuse a request. ZipRecruiter and Google only answer a real
 * browser: set `browserUrl` to use them. Bayt answers plain requests some of the
 * time, and turns to that browser when it refuses one. All are allowed, and the per-site result meta reports a block.
 */
export const UNDER_MAINTENANCE_SITES: readonly SiteName[] = [
  'ziprecruiter',
  'google',
  'bayt',
] as const;

export type DedupeMode = 'none' | 'url' | 'content';

/** Canonical job-type values accepted by `jobType` and reported in Job.jobTypes. */
export type JobTypeName =
  | 'fulltime'
  | 'parttime'
  | 'contract'
  | 'temporary'
  | 'internship'
  | 'perdiem'
  | 'nights'
  | 'other'
  | 'summer'
  | 'volunteer';

/**
 * Country names accepted by the `country` option (for Indeed/Glassdoor domain
 * selection). Common aliases ('uk', 'usa', 'uae', 'czechia', ...) are also
 * accepted at runtime; this union lists the canonical forms for autocomplete.
 */
export type CountryName =
  | 'argentina'
  | 'australia'
  | 'austria'
  | 'bahrain'
  | 'bangladesh'
  | 'belgium'
  | 'brazil'
  | 'bulgaria'
  | 'canada'
  | 'chile'
  | 'china'
  | 'colombia'
  | 'costa rica'
  | 'croatia'
  | 'cyprus'
  | 'czech republic'
  | 'denmark'
  | 'ecuador'
  | 'egypt'
  | 'estonia'
  | 'finland'
  | 'france'
  | 'germany'
  | 'greece'
  | 'hong kong'
  | 'hungary'
  | 'india'
  | 'indonesia'
  | 'ireland'
  | 'israel'
  | 'italy'
  | 'japan'
  | 'kuwait'
  | 'latvia'
  | 'lithuania'
  | 'luxembourg'
  | 'malaysia'
  | 'malta'
  | 'mexico'
  | 'morocco'
  | 'netherlands'
  | 'new zealand'
  | 'nigeria'
  | 'norway'
  | 'oman'
  | 'pakistan'
  | 'panama'
  | 'peru'
  | 'philippines'
  | 'poland'
  | 'portugal'
  | 'qatar'
  | 'romania'
  | 'saudi arabia'
  | 'singapore'
  | 'slovakia'
  | 'slovenia'
  | 'south africa'
  | 'south korea'
  | 'spain'
  | 'sweden'
  | 'switzerland'
  | 'taiwan'
  | 'thailand'
  | 'turkey'
  | 'ukraine'
  | 'united arab emirates'
  | 'united kingdom'
  | 'united states'
  | 'uruguay'
  | 'venezuela'
  | 'vietnam';

/** Pay interval reported in Job.interval. */
export type CompensationIntervalName = 'yearly' | 'monthly' | 'weekly' | 'daily' | 'hourly';

/** Where a job's salary came from, reported in Job.salarySource. */
export type SalarySourceName = 'direct_data' | 'description';

export interface LinkedInOptions {
  /** Fetch the full description (and richer fields) with one extra request per job. */
  fetchDescription?: boolean;
  /** Restrict results to these LinkedIn company ids. */
  companyIds?: number[];
}

export interface GoogleOptions {
  /** Verbatim Google Jobs search query; overrides the query assembled from searchTerm/location. */
  searchTerm?: string;
}

export interface ScrapeOptions {
  /** Sites to scrape. Defaults to Indeed and LinkedIn. */
  sites?: SiteName | SiteName[];
  searchTerm?: string;
  location?: string;
  /** Search radius in miles (site permitting). Default 50. */
  distance?: number;
  isRemote?: boolean;
  /**
   * Job type filter. Common values: 'fulltime', 'parttime', 'internship',
   * 'contract', 'temporary'. Hyphenated/spaced forms (e.g. 'full-time') are
   * also accepted and normalized.
   */
  jobType?: JobTypeName | (string & {});
  easyApply?: boolean;
  /** Jobs to return per site. Default 15. */
  resultsWanted?: number;
  /** Skip this many results per site before collecting. Default 0. */
  offset?: number;
  /** Only jobs posted within the last N hours. */
  hoursOld?: number;
  /** Country for Indeed/Glassdoor domain selection, e.g. 'usa', 'uk'. Default 'usa'. */
  country?: CountryName | (string & {});
  /** 'markdown' | 'html' | 'plain'. Default 'markdown'. */
  descriptionFormat?: 'markdown' | 'html' | 'plain';
  /** Convert hourly/monthly salaries to annual. Default false. */
  enforceAnnualSalary?: boolean;
  /** Cross-site duplicate removal. Default 'none'. */
  dedupe?: DedupeMode | boolean;
  /** Reject the whole scrape if any requested site fails or is interrupted. Default false: failures are reported per-site in meta. */
  strict?: boolean;
  /** Abort a site's scrape after this many milliseconds and report it as an error. Default: no timeout. */
  timeoutMs?: number;
  /**
   * Scraping strategy: how many sites are scraped in flight at once.
   * Node runs a single thread with async I/O - there is no multithreading;
   * concurrency here means overlapping network requests. Default: all
   * requested sites concurrently. Set 1 for sequential (gentler on your IP).
   */
  siteConcurrency?: number;
  /** Proxy URL(s); rotated per request when more than one is given. */
  proxies?: string[] | string;
  /** Path to a PEM CA-certificate file, trusted for all requests (e.g. behind a TLS-inspecting proxy). */
  caCert?: string;
  /**
   * Custom User-Agent for requests. NOT applied to Indeed and Naukri, whose APIs
   * only answer their own app's user-agent (a custom one is refused).
   */
  userAgent?: string;
  /**
   * DevTools address (http, https, ws or wss) of a Chrome you started, for the
   * boards that only answer a real browser: Google and ZipRecruiter, and Bayt
   * when it refuses a plain request (not with `proxies` set). The other
   * boards ignore it. The scrape opens its own tab there and closes it again;
   * `proxies`, `caCert` and `userAgent` do not apply to it. Whoever can reach
   * this address controls that browser, so start it with a profile of its own.
   */
  browserUrl?: string;
  /**
   * 0 = errors only (default), 1 = +warnings, 2 = +info.
   * Note: the log level is process-global; concurrent scrapeJobs() calls with
   * different verbose values share the last-set level.
   */
  verbose?: 0 | 1 | 2;
  linkedin?: LinkedInOptions;
  google?: GoogleOptions;
}

/** Options after validation/normalization, ready for the orchestrator. */
export interface ResolvedOptions {
  sites: Site[];
  searchTerm?: string;
  location?: string;
  distance: number;
  isRemote: boolean;
  jobType?: JobType;
  easyApply?: boolean;
  resultsWanted: number;
  offset: number;
  hoursOld?: number;
  country: Country;
  descriptionFormat: DescriptionFormat;
  enforceAnnualSalary: boolean;
  dedupe: DedupeMode;
  strict: boolean;
  timeoutMs?: number;
  siteConcurrency: number;
  proxies?: string[];
  caCert?: string;
  userAgent?: string;
  browserUrl?: string;
  verbose: 0 | 1 | 2;
  linkedin: LinkedInOptions;
  google: GoogleOptions;
}

const SITE_NAMES: readonly SiteName[] = [...WORKING_SITES, ...UNDER_MAINTENANCE_SITES];

// Generous ceilings that still stop a pathological integer from driving an
// unbounded pagination attempt (boards themselves stop near 1000 results).
const MAX_RESULTS_WANTED = 10_000;
const MAX_OFFSET = 100_000;
/** Node timers take a 32-bit signed delay; anything larger fires after 1ms. */
const MAX_TIMEOUT_MS = 2_147_483_647;
/** Request-line and header budgets: past these a board resets the connection. */
const MAX_SEARCH_TERM_LENGTH = 1000;
const MAX_LOCATION_LENGTH = 500;
const MAX_USER_AGENT_LENGTH = 1024;
const MAX_COMPANY_IDS = 100;
const MAX_PROXIES = 1000;
const MAX_PROXY_LENGTH = 2048;
const MAX_BROWSER_URL_LENGTH = 2048;
const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
const PROXY_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:', 'socks4:', 'socks5:']);

/** A value rendered for an error message; never throws (null-prototype objects have no toString). */
function describe(value: unknown): string {
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
    case 'boolean':
    case 'undefined':
      return String(value);
    case 'bigint':
      return `${value}n`;
    case 'symbol':
      return value.toString();
    case 'function':
      return 'function';
    default:
      if (value === null) return 'null';
      return Array.isArray(value) ? `array(${value.length})` : 'object';
  }
}

function assertInt(
  value: unknown,
  name: string,
  min: number,
  max = Number.MAX_SAFE_INTEGER
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    const range = max === Number.MAX_SAFE_INTEGER ? `>= ${min}` : `between ${min} and ${max}`;
    throw new InvalidInputError(`${name} must be an integer ${range}, got: ${describe(value)}`);
  }
  return value;
}

function assertBoolean(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') {
    throw new InvalidInputError(`${name} must be a boolean, got: ${describe(value)}`);
  }
  return value;
}

function assertString(value: unknown, name: string): string {
  if (typeof value !== 'string') {
    throw new InvalidInputError(`${name} must be a string, got: ${describe(value)}`);
  }
  return value;
}

function assertBoundedString(value: unknown, name: string, max: number): string {
  const text = assertString(value, name);
  if (text.length > max) {
    throw new InvalidInputError(`${name} must be at most ${max} characters, got ${text.length}`);
  }
  return text;
}

function assertUserAgent(value: unknown, name: string): string {
  const text = assertBoundedString(value, name, MAX_USER_AGENT_LENGTH);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: header injection guard
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    throw new InvalidInputError(`${name} must not contain control characters`);
  }
  return text;
}

/** The message leaves the address out: a hosted browser's carries an access token. */
function assertBrowserUrl(value: unknown, name: string): string {
  const text = assertBoundedString(value, name, MAX_BROWSER_URL_LENGTH);
  if (!URL.canParse(text) || !/^(https?|wss?):$/.test(new URL(text).protocol)) {
    throw new InvalidInputError(
      `${name} must be an http, https, ws or wss URL, such as http://127.0.0.1:9222`
    );
  }
  return text;
}

/**
 * Mirrors util's formatProxy: a bare host[:port] or user:pass@host[:port] is http.
 * Errors name the entry by position: its text can hold a password in any shape.
 */
function assertProxyUrl(proxy: string, index: number): void {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(proxy) ? proxy : `http://${proxy}`;
  let url: URL | undefined;
  try {
    url = new URL(withScheme);
  } catch {
    url = undefined;
  }
  if (!url || !PROXY_PROTOCOLS.has(url.protocol) || url.hostname === '') {
    throw new InvalidInputError(
      `proxies[${index}] is not a usable proxy URL (http, https, socks4 or socks5 with a host)`
    );
  }
  try {
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
  } catch {
    throw new InvalidInputError(
      `proxies[${index}] has credentials that are not valid percent-encoding`
    );
  }
}

function assertCaCert(value: unknown, name: string): string {
  const file = assertString(value, name);
  let content: string;
  try {
    content = readFileSync(file, 'utf8');
  } catch {
    throw new InvalidInputError(`${name} must be a readable file, got: ${file}`);
  }
  const blocks = content.match(PEM_CERTIFICATE) ?? [];
  if (blocks.length === 0) {
    throw new InvalidInputError(
      `${name} must be a PEM certificate bundle, no BEGIN CERTIFICATE block in: ${file}`
    );
  }
  for (const block of blocks) {
    try {
      new X509Certificate(block);
    } catch {
      throw new InvalidInputError(
        `${name} must be a PEM certificate bundle, a certificate block in ${file} does not parse`
      );
    }
  }
  return file;
}

function optional<T>(
  value: unknown,
  name: string,
  check: (value: unknown, name: string) => T
): T | undefined {
  return value === undefined ? undefined : check(value, name);
}

/** An explicit null is neither a value nor an omission; refuse it rather than default silently. */
function rejectNulls(obj: Record<string, unknown>, prefix: string): void {
  for (const [key, value] of Object.entries(obj)) {
    if (value === null) {
      throw new InvalidInputError(
        `${prefix}${key} must not be null; omit the option or pass undefined`
      );
    }
  }
}

function isPlainObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Every top-level key resolveOptions understands. Anything else is rejected. */
const KNOWN_OPTION_KEYS: ReadonlySet<string> = new Set<keyof ScrapeOptions>([
  'sites',
  'searchTerm',
  'location',
  'distance',
  'isRemote',
  'jobType',
  'easyApply',
  'resultsWanted',
  'offset',
  'hoursOld',
  'country',
  'descriptionFormat',
  'enforceAnnualSalary',
  'dedupe',
  'strict',
  'timeoutMs',
  'siteConcurrency',
  'proxies',
  'caCert',
  'userAgent',
  'browserUrl',
  'verbose',
  'linkedin',
  'google',
]);

const KNOWN_LINKEDIN_KEYS: ReadonlySet<string> = new Set<keyof LinkedInOptions>([
  'fetchDescription',
  'companyIds',
]);
const KNOWN_GOOGLE_KEYS: ReadonlySet<string> = new Set<keyof GoogleOptions>(['searchTerm']);

function rejectUnknownKeys(
  obj: Record<string, unknown>,
  known: ReadonlySet<string>,
  where: string
) {
  for (const key of Object.keys(obj)) {
    if (!known.has(key)) {
      throw new InvalidInputError(
        `Unknown option '${where}${key}'; valid keys: ${[...known].join(', ')}`
      );
    }
  }
}

export function resolveOptions(options: ScrapeOptions): ResolvedOptions {
  if (!isPlainObject(options)) {
    throw new InvalidInputError(`options must be a plain object, got: ${describe(options)}`);
  }
  rejectUnknownKeys(options as Record<string, unknown>, KNOWN_OPTION_KEYS, '');
  rejectNulls(options as Record<string, unknown>, '');
  if (options.linkedin !== undefined) {
    if (!isPlainObject(options.linkedin)) {
      throw new InvalidInputError('linkedin must be a plain object');
    }
    rejectUnknownKeys(
      options.linkedin as Record<string, unknown>,
      KNOWN_LINKEDIN_KEYS,
      'linkedin.'
    );
    rejectNulls(options.linkedin as Record<string, unknown>, 'linkedin.');
  }
  if (options.google !== undefined) {
    if (!isPlainObject(options.google)) {
      throw new InvalidInputError('google must be a plain object');
    }
    rejectUnknownKeys(options.google as Record<string, unknown>, KNOWN_GOOGLE_KEYS, 'google.');
    rejectNulls(options.google as Record<string, unknown>, 'google.');
  }

  const raw = options.sites ?? [...DEFAULT_SITES];
  const siteNames = Array.isArray(raw) ? raw : [raw];
  if (siteNames.length === 0) {
    throw new InvalidInputError(`sites must not be empty; valid sites: ${SITE_NAMES.join(', ')}`);
  }
  const sites: Site[] = [];
  for (const rawName of siteNames) {
    // Site.ZIP_RECRUITER's enum value is 'zip_recruiter'; accept it as an alias.
    const name =
      typeof rawName === 'string' && rawName.toLowerCase() === 'zip_recruiter'
        ? 'ziprecruiter'
        : rawName;
    if (typeof name !== 'string' || !SITE_NAMES.includes(name.toLowerCase() as SiteName)) {
      throw new InvalidInputError(
        `Unknown site '${describe(name)}'; valid sites: ${SITE_NAMES.join(', ')}`
      );
    }
    const site = mapStrToSite(name);
    if (!sites.includes(site)) sites.push(site);
  }

  let jobType: JobType | undefined;
  if (options.jobType !== undefined) {
    assertString(options.jobType, 'jobType');
    try {
      jobType = getEnumFromValue(options.jobType);
    } catch {
      throw new InvalidInputError(
        `Unknown jobType '${describe(options.jobType)}'; examples: fulltime, parttime, internship, contract, temporary`
      );
    }
  }

  let country: Country;
  try {
    country = getCountryFromString(options.country ?? 'usa');
  } catch {
    throw new InvalidInputError(`Unknown country '${describe(options.country)}'`);
  }

  if (options.descriptionFormat !== undefined) {
    assertString(options.descriptionFormat, 'descriptionFormat');
  }
  let descriptionFormat: DescriptionFormat;
  switch ((options.descriptionFormat ?? 'markdown').toLowerCase()) {
    case 'markdown':
      descriptionFormat = DescriptionFormat.MARKDOWN;
      break;
    case 'html':
      descriptionFormat = DescriptionFormat.HTML;
      break;
    case 'plain':
      descriptionFormat = DescriptionFormat.PLAIN;
      break;
    default:
      throw new InvalidInputError(
        `Unknown descriptionFormat '${describe(options.descriptionFormat)}'; valid: markdown, html, plain`
      );
  }

  let dedupe: DedupeMode;
  if (options.dedupe === undefined || options.dedupe === false) {
    dedupe = 'none';
  } else if (options.dedupe === true) {
    dedupe = 'content';
  } else if (
    options.dedupe === 'none' ||
    options.dedupe === 'url' ||
    options.dedupe === 'content'
  ) {
    dedupe = options.dedupe;
  } else {
    throw new InvalidInputError(
      `Unknown dedupe mode '${describe(options.dedupe)}'; valid: none, url, content (or a boolean)`
    );
  }

  const verbose = options.verbose ?? 0;
  if (verbose !== 0 && verbose !== 1 && verbose !== 2) {
    throw new InvalidInputError(`verbose must be 0, 1, or 2, got: ${describe(verbose)}`);
  }

  let proxies: string[] | undefined;
  if (options.proxies !== undefined) {
    proxies = typeof options.proxies === 'string' ? [options.proxies] : options.proxies;
    if (
      !Array.isArray(proxies) ||
      proxies.length === 0 ||
      proxies.some((p) => typeof p !== 'string' || p.length === 0)
    ) {
      throw new InvalidInputError(
        'proxies must be a non-empty string or a non-empty array of non-empty strings'
      );
    }
    if (proxies.length > MAX_PROXIES) {
      throw new InvalidInputError(
        `proxies must have at most ${MAX_PROXIES} entries, got ${proxies.length}`
      );
    }
    for (const [index, proxy] of proxies.entries()) {
      if (proxy.length > MAX_PROXY_LENGTH) {
        throw new InvalidInputError(
          `proxies[${index}] must be at most ${MAX_PROXY_LENGTH} characters, got ${proxy.length}`
        );
      }
      assertProxyUrl(proxy, index);
    }
  }

  const linkedin = options.linkedin ?? {};
  optional(linkedin.fetchDescription, 'linkedin.fetchDescription', assertBoolean);
  if (linkedin.companyIds !== undefined) {
    if (
      !Array.isArray(linkedin.companyIds) ||
      linkedin.companyIds.some((id) => !Number.isSafeInteger(id) || id < 0)
    ) {
      throw new InvalidInputError('linkedin.companyIds must be an array of non-negative integers');
    }
    if (linkedin.companyIds.length > MAX_COMPANY_IDS) {
      throw new InvalidInputError(
        `linkedin.companyIds must have at most ${MAX_COMPANY_IDS} entries, got ${linkedin.companyIds.length}`
      );
    }
  }
  const google = options.google ?? {};
  optional(google.searchTerm, 'google.searchTerm', (v, n) =>
    assertBoundedString(v, n, MAX_SEARCH_TERM_LENGTH)
  );

  return {
    sites,
    searchTerm: optional(options.searchTerm, 'searchTerm', (v, n) =>
      assertBoundedString(v, n, MAX_SEARCH_TERM_LENGTH)
    ),
    location: optional(options.location, 'location', (v, n) =>
      assertBoundedString(v, n, MAX_LOCATION_LENGTH)
    ),
    distance: options.distance === undefined ? 50 : assertInt(options.distance, 'distance', 0),
    isRemote: optional(options.isRemote, 'isRemote', assertBoolean) ?? false,
    jobType,
    easyApply: optional(options.easyApply, 'easyApply', assertBoolean),
    resultsWanted:
      options.resultsWanted === undefined
        ? 15
        : assertInt(options.resultsWanted, 'resultsWanted', 0, MAX_RESULTS_WANTED),
    offset: options.offset === undefined ? 0 : assertInt(options.offset, 'offset', 0, MAX_OFFSET),
    // hoursOld: 0 would silently disable the filter downstream, so require >= 1.
    hoursOld:
      options.hoursOld === undefined ? undefined : assertInt(options.hoursOld, 'hoursOld', 1),
    country,
    descriptionFormat,
    enforceAnnualSalary:
      optional(options.enforceAnnualSalary, 'enforceAnnualSalary', assertBoolean) ?? false,
    dedupe,
    strict: optional(options.strict, 'strict', assertBoolean) ?? false,
    timeoutMs:
      options.timeoutMs === undefined
        ? undefined
        : assertInt(options.timeoutMs, 'timeoutMs', 1, MAX_TIMEOUT_MS),
    siteConcurrency:
      options.siteConcurrency === undefined
        ? sites.length
        : Math.min(assertInt(options.siteConcurrency, 'siteConcurrency', 1), sites.length),
    proxies,
    caCert: optional(options.caCert, 'caCert', assertCaCert),
    userAgent: optional(options.userAgent, 'userAgent', assertUserAgent),
    browserUrl: optional(options.browserUrl, 'browserUrl', assertBrowserUrl),
    verbose,
    linkedin,
    google,
  };
}
