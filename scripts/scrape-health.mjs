/**
 * Daily scrape-health probe.
 *
 * Runs a small live scrape against each target site and compares the outcome
 * with scrape-health.expected.json. The goal is drift detection: we want to
 * know *when* a job board changes its API/markup or starts blocking us, and
 * conversely when a previously blocked site becomes reachable.
 *
 * Exit code is non-zero only when a site we expect to work regresses.
 * Improvements (a blocked site coming back) are reported but do not fail.
 * A site that refuses the runner is tried again through a residential proxy
 * when SCRAPE_HEALTH_PROXY_URL is set, a few times (proxyTries), each from another
 * address: several boards refuse CI runners. Without a proxy, HTTP 429
 * (RateLimitException) is retried once after a delay. If it is still rate limited the verdict is
 * "rate limited (inconclusive)": a warning, not a regression, because shared
 * CI runner IPs get throttled regardless of scraper health. Any other error
 * (wall, parser drift, unexpected status) still fails the run, and so does a
 * 'partial' result unless its only interruptions were 429s on later pages.
 *
 * Usage: node scripts/scrape-health.mjs [--site name] [--json out.json]
 * SCRAPE_HEALTH_PROXY_URL: http://user:pass@host:port; `{session}` in it becomes a random number.
 * CHROME_PATH: the Chrome that BROWSER_SITES are read through (default google-chrome).
 * CHROME_PROFILE: a profile folder to keep between runs (default: a new, empty one each time).
 * Requires a prior `npm run build` (imports from dist/).
 */
import { randomInt } from 'node:crypto';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startForwarder, withChrome } from './scrape-health-access.mjs';
import { isDeadAddress, isRateLimited, isRefused, verdictFor } from './scrape-health-verdict.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { scrapeJobs } = await import(join(root, 'dist/index.mjs'));

const expected = JSON.parse(readFileSync(join(root, 'scripts/scrape-health.expected.json'), 'utf8'));

// Wait before the single retry of a rate-limited site (override for local runs).
const RATE_LIMIT_RETRY_DELAY_MS = Number(process.env.SCRAPE_HEALTH_RETRY_DELAY_MS ?? 60_000);

const PROBE = {
  searchTerm: 'software engineer',
  location: 'San Francisco, CA',
  resultsWanted: 5,
  country: 'usa',
  timeoutMs: 60_000, // times 11 tries, still inside the job's 15 minutes
};

// Naukri covers India: a US location could rightly find nothing.
const PROBE_BY_SITE = { naukri: { location: 'Bengaluru' } };

// Google and ZipRecruiter only answer a real browser, and Bayt nothing else when it refuses a
// CI runner. A CAPTCHA or challenge is never answered, only reported.
const BROWSER_SITES = new Set(['google', 'ziprecruiter', 'bayt']);

const PROXY_URL = process.env.SCRAPE_HEALTH_PROXY_URL;
// A refusal costs a plain board about 10 KB. A page in Chrome can take 5 MB of a data plan shared
// with another project: no further try once PROXY_ENOUGH_BYTES are used, and a try that runs wild
// (a new profile once downloaded 40 MB of Chrome's own files) is cut off at PROXY_MAX_BYTES.
const proxyTries = (site) => (BROWSER_SITES.has(site) ? 3 : 10);
const PROXY_ENOUGH_BYTES = 2_000_000;
const PROXY_MAX_BYTES = 8_000_000;

async function probe(site, proxyUrl) {
  const t0 = Date.now();
  const options = { ...PROBE, ...PROBE_BY_SITE[site], sites: site };
  try {
    const { jobs, meta } = BROWSER_SITES.has(site)
      ? await withChrome(proxyUrl, (browserUrl) => scrapeJobs({ ...options, browserUrl }))
      : await scrapeJobs({ ...options, ...(proxyUrl && { proxies: proxyUrl }) });
    const siteMeta = meta.sites[0];
    const fieldCoverage = {
      title: jobs.filter((j) => j.title).length,
      company: jobs.filter((j) => j.company).length,
      datePosted: jobs.filter((j) => j.datePosted).length,
      description: jobs.filter((j) => j.description).length,
    };
    return {
      site,
      status: siteMeta.status,
      received: jobs.length,
      seconds: (Date.now() - t0) / 1000,
      fieldCoverage,
      ...(siteMeta.error && {
        errorName: siteMeta.error.name,
        errorMessage: siteMeta.error.message,
        error: `${siteMeta.error.name}: ${siteMeta.error.message}`.slice(0, 300),
      }),
    };
  } catch (err) {
    return {
      site,
      status: 'error',
      received: 0,
      seconds: (Date.now() - t0) / 1000,
      error: String(err?.message ?? err).slice(0, 300),
    };
  }
}

const siteArg = process.argv.indexOf('--site');
const sites = siteArg === -1 ? Object.keys(expected.sites) : [process.argv[siteArg + 1]];
if (!sites.every((site) => site in expected.sites)) {
  throw new Error(`--site must be one of: ${Object.keys(expected.sites).join(', ')}`);
}

const results = [];
for (const site of sites) {
  let result = await probe(site);
  const direct = { status: result.status, error: result.error };
  let proxyBytes = 0;
  for (let i = 1; PROXY_URL && i <= proxyTries(site); i += 1) {
    // Any other error is the finding: a later refusal must not hide it.
    if (!isRefused(result) && !(result.proxyTries && isDeadAddress(result))) break;
    if (proxyBytes > PROXY_ENOUGH_BYTES) break;
    console.error(`${site}: ${result.error}; trying through the proxy (${i} of ${proxyTries(site)})`);
    const exit = PROXY_URL.replace('{session}', String(randomInt(1, 1_000_000)));
    const proxy = await startForwarder(exit, PROXY_MAX_BYTES);
    result = { ...(await probe(site, proxy.url)), proxyTries: i, direct };
    result.proxyBytes = proxyBytes += proxy.bytes();
    proxy.close();
  }
  if (!PROXY_URL && expected.sites[site].working && isRateLimited(result)) {
    console.error(
      `${site}: rate limited (${result.error}); retrying once in ${RATE_LIMIT_RETRY_DELAY_MS / 1000}s`
    );
    await sleep(RATE_LIMIT_RETRY_DELAY_MS);
    const first = result;
    result = { ...(await probe(site)), retried: true, firstAttempt: { status: first.status, error: first.error } };
  }
  result.rateLimited = isRateLimited(result);
  results.push(result);
}

const report = {
  date: new Date().toISOString(),
  results,
};

const jsonOutIdx = process.argv.indexOf('--json');
if (jsonOutIdx !== -1 && process.argv[jsonOutIdx + 1]) {
  writeFileSync(process.argv[jsonOutIdx + 1], JSON.stringify(report, null, 2));
}

let regressions = 0;
let improvements = 0;
const rateLimited = [];
const lines = [
  '| Site | Expected | Actual | Jobs | Seconds | Verdict |',
  '|------|----------|--------|------|---------|---------|',
];
for (const r of results) {
  const exp = expected.sites[r.site];
  const { kind, label } = verdictFor(r, exp);
  if (kind === 'regression') regressions += 1;
  else if (kind === 'improvement') improvements += 1;
  else if (kind === 'rate-limited') rateLimited.push(r.site);
  const how = r.retried ? ' (after 1 retry)' : r.proxyTries ? ` (proxy, try ${r.proxyTries})` : '';
  const verdict = `${label}${how}`;
  lines.push(
    `| ${r.site} | ${exp.working ? 'working' : 'not working'} | ${r.status}${r.error ? ` (${r.error.slice(0, 80)})` : ''} | ${r.received} | ${r.seconds.toFixed(1)} | ${verdict} |`
  );
}

if (rateLimited.length > 0) {
  lines.push(
    '',
    `> ⚠️ Rate limited (HTTP 429) even after a retry: ${rateLimited.join(', ')}. ` +
      'The board throttled this runner IP, so these scrapers were not exercised today. ' +
      'This does not fail the run; if it persists for days, verify from a residential IP.'
  );
}

const summary = lines.join('\n');
console.log(summary);
console.log(JSON.stringify(report, null, 2));

if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `## Scrape health - ${report.date}\n\n${summary}\n`
  );
}

for (const site of rateLimited) {
  // GitHub Actions annotation: visible on the run page without failing it.
  console.log(
    `::warning title=Scrape health: ${site} rate limited::${site} kept answering HTTP 429; scraper health could not be verified from this runner.`
  );
}

if (regressions > 0) {
  console.error(`\n${regressions} site(s) regressed.`);
  process.exit(1);
}
if (improvements > 0) {
  console.error(
    `\n${improvements} previously blocked site(s) now respond - consider re-enabling and updating scripts/scrape-health.expected.json.`
  );
}
